import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, INFO } from './helpers.mjs';
import { __test } from '../../worker.js';

const NEW_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 99 - i)).toString('base64');
const PASS = 'backup-pass-123';

async function exportBackup(h, cookie, passphrase = PASS) {
  return h.fetch('/api/accounts/export', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ passphrase }),
  });
}

async function importBackup(h, cookie, payload, passphrase = PASS) {
  return h.fetch('/api/accounts/import', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ passphrase, payload }),
  });
}

test('导出加密备份，导入到不同 MASTER_KEY 的部署后账号可用', async (t) => {
  const h1 = await createHarness();
  t.after(() => h1.dispose());
  const a = await h1.login();
  await h1.seedAccount('trae', {
    id: 'trae-backup',
    label: '备份 Trae',
    deviceId: '123456789012345',
    accessToken: 'trae-secret-access-token',
    refreshToken: 'trae-secret-refresh-token',
    lastState: 'checked',
  });
  await h1.seedAccount('doubao', {
    id: 'doubao-backup',
    label: '备份豆包',
    kind: 'doubao',
    cookie: 'sessionid=doubao-secret-cookie',
    lastState: 'new',
  });

  const res = await exportBackup(h1, a.cookie);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes('trae-secret-access-token'), false, '备份里不能出现明文令牌');
  assert.equal(text.includes('doubao-secret-cookie'), false, '备份里不能出现明文 Cookie');
  const envelope = JSON.parse(text);
  assert.equal(envelope.format, 'signin-backup-v1');
  assert.deepEqual(envelope.counts, { trae: 1, wb: 0, qoder: 0, doubao: 1 });

  const h2 = await createHarness({ bindings: { MASTER_KEY: NEW_KEY } });
  t.after(() => h2.dispose());
  const b = await h2.login();
  const imported = await importBackup(h2, b.cookie, envelope);
  assert.equal(imported.status, 200);
  const result = await imported.json();
  assert.equal(result.platforms.trae.imported, 1);
  assert.equal(result.platforms.doubao.imported, 1);

  const trae = await (await h2.fetch('/trae/api/list', { headers: cookieHeader(b.cookie) })).json();
  assert.equal(trae.count, 1);
  assert.equal(trae.accounts[0].label, '备份 Trae');
  const raw = await h2.kv.get('trae:acct:trae-backup');
  const opened = await __test._openRecord(NEW_KEY, INFO.trae, raw, 'acct:trae-backup');
  assert.equal(opened.accessToken, 'trae-secret-access-token', '导入后应能用新 MASTER_KEY 解开');
});

test('备份口令错误或过短时拒绝', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const short = await exportBackup(h, cookie, '1234567');
  assert.equal(short.status, 400);

  const res = await exportBackup(h, cookie);
  const envelope = await res.json();
  const wrong = await importBackup(h, cookie, envelope, 'wrong-pass-123');
  assert.equal(wrong.status, 400);
  assert.match((await wrong.json()).error, /解密失败/);
});

test('备份重复导入是幂等的', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', { id: 'wb-backup', label: 'WB 备份', lastState: 'new' });
  const envelope = await (await exportBackup(h, cookie)).json();

  for (let i = 0; i < 2; i++) {
    const res = await importBackup(h, cookie, envelope);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).platforms.wb.imported, 1);
  }
  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 1);
});

test('导出口令要求 12 位且包含两类字符', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  for (const bad of ['1234567', 'abcdefghijk', 'aaaaaaaaaaaa', '12345678901']) {
    const res = await exportBackup(h, cookie, bad);
    assert.equal(res.status, 400, bad);
    assert.match((await res.json()).error, /12 个字符/);
  }
  const ok = await exportBackup(h, cookie, 'backup-pass-123');
  assert.equal(ok.status, 200);
});

test('导入仍接受历史备份的短口令', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', { id: 'wb-old', label: '旧备份', lastState: 'new' });

  // 用旧规则（8 位口令）直接构造一份备份，模拟历史文件
  const envelope = await __test.encryptBackup({
    format: 'signin-accounts',
    createdAt: new Date().toISOString(),
    accounts: { wb: [{ id: 'wb-old', label: '旧备份', lastState: 'new' }] },
  }, 'short123');

  const res = await importBackup(h, cookie, envelope, 'short123');
  assert.equal(res.status, 200, '历史短口令备份仍应能导入');
});

test('导入拒绝被篡改的 KDF 迭代次数', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const envelope = await (await exportBackup(h, cookie)).json();

  // 攻击者可控的 iterations：超过平台上限必须直接拒绝，不能真的去跑一百万次
  const tampered = { ...envelope, kdf: { ...envelope.kdf, iterations: 1000000 } };
  const res = await importBackup(h, cookie, tampered);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /解密失败/);
});

test('BACKUP_KDF_ITERATIONS 可配置且被钳制在平台上限内', async (t) => {
  const h = await createHarness({ bindings: { BACKUP_KDF_ITERATIONS: '250000' } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const envelope = await (await exportBackup(h, cookie)).json();
  assert.equal(envelope.kdf.iterations, 100000, '应被钳制到 10 万次上限');

  const h2 = await createHarness({ bindings: { BACKUP_KDF_ITERATIONS: '1' } });
  t.after(() => h2.dispose());
  const c2 = await h2.login();
  const env2 = await (await exportBackup(h2, c2.cookie)).json();
  assert.equal(env2.kdf.iterations, 10000, '应被钳制到 1 万次下限');
});
