import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, INFO } from './helpers.mjs';
import { __test } from '../../src/index.js';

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
  assert.deepEqual(envelope.counts, { trae: 1, wb: 0, qoder: 0, doubao: 1, mm: 0 });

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

test('导入先做只读预览，再按批写入；导入后账号带 metadata 与索引', async (t) => {
  const h = await createHarness({ bindings: { MASTER_KEY: NEW_KEY } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', { id: 'wb-exist', label: '已存在', lastState: 'new' });

  const accounts = { wb: [{ id: 'wb-exist', label: '已存在（备份）', uid: 'u-exist', lastState: 'new' }, { id: 'wb-new', label: '新账号', uid: 'u-new', lastState: 'new' }] };
  const envelope = await __test.encryptBackup({ format: 'signin-accounts', createdAt: new Date().toISOString(), accounts }, PASS);

  const post = (extra) => h.fetch('/api/accounts/import', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ passphrase: PASS, payload: envelope, ...extra }),
  });

  // 预览：只读，不写任何数据
  const preview = await (await post({ dryRun: true })).json();
  assert.equal(preview.dryRun, true);
  assert.equal(preview.platforms.wb.created, 1);
  assert.equal(preview.platforms.wb.overwritten, 1);
  assert.equal(preview.next, null);
  assert.equal(await h.kv.get('wb:acct:wb-new'), null, '预览不应写入');

  // 真正导入
  const done = await (await post({})).json();
  assert.equal(done.platforms.wb.imported, 2);

  // 导入的账号必须带 metadata（列表免解密）和去重索引
  const listed = await h.kv.get('wb:acct:wb-new', 'text');
  assert.ok(listed, '账号应已写入');
  const withMeta = await h.kv.getWithMetadata('wb:acct:wb-new');
  assert.ok(withMeta.metadata && withMeta.metadata.id === 'wb-new', '导入应写 metadata');
  assert.ok((await h.kv.list({ prefix: 'wb:idx:' })).keys.length >= 1, '导入应写去重索引');
});

test('导入分批：offset 游标可以覆盖超过单批上限的备份', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: 'batch-' + i, label: '批 ' + i, lastState: 'new' }));
  const envelope = await __test.encryptBackup({ format: 'signin-accounts', createdAt: new Date().toISOString(), accounts: { wb: rows } }, PASS);

  const post = (extra) => h.fetch('/api/accounts/import', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ passphrase: PASS, payload: envelope, ...extra }),
  });

  const first = await (await post({ offset: 0, limit: 2 })).json();
  assert.equal(first.processed, 2);
  assert.equal(first.next, 2);
  assert.equal(first.platforms.wb.imported, 2);

  const rest = await (await post({ offset: first.next, limit: 10 })).json();
  assert.equal(rest.next, null);
  assert.equal(rest.platforms.wb.imported, 3);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 5);
});

test('导入不会复活已删除的账号', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', { id: 'wb-del', label: '待删除', lastState: 'new' });
  assert.equal((await h.fetch('/wb/api/remove', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-del' }),
  })).status, 200);

  const envelope = await __test.encryptBackup({
    format: 'signin-accounts',
    createdAt: new Date().toISOString(),
    accounts: { wb: [{ id: 'wb-del', label: '待删除', lastState: 'new' }] },
  }, PASS);
  const res = await h.fetch('/api/accounts/import', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ passphrase: PASS, payload: envelope }),
  });
  const data = await res.json();
  assert.equal(data.platforms.wb.skipped, 1, 'tombstone 仍在的账号不应被导入复活');
  assert.equal(await h.kv.get('wb:acct:wb-del'), null);
});
