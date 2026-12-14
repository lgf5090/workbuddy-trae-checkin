import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, INFO, MASTER_KEY } from './helpers.mjs';
import { __test } from '../../src/index.js';

// 新的当前密钥（与 helpers.MASTER_KEY 不同）
const NEW_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i)).toString('base64');

function rekey(h, cookie, body) {
  return h.fetch('/api/maintenance/rekey', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('配置 MASTER_KEY_OLD 后旧记录可读取，并在列表时渐进迁移到新密钥', async (t) => {
  const h = await createHarness({ bindings: { MASTER_KEY: NEW_KEY, MASTER_KEY_OLD: MASTER_KEY } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  // seedAccount 固定用 helpers.MASTER_KEY（旧密钥）加密，模拟轮换前的存量记录
  await h.seedAccount('trae', { id: 'old-list', label: '旧密钥记录', lastState: 'new' });

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 1);
  assert.equal(list.accounts[0].label, '旧密钥记录');

  const raw = await h.kv.get('trae:acct:old-list');
  const opened = await __test._openRecord(NEW_KEY, INFO.trae, raw, 'acct:old-list');
  assert.equal(opened.label, '旧密钥记录', '列表渐进迁移后应能用新密钥解开');
  await assert.rejects(() => __test._openRecord(MASTER_KEY, INFO.trae, raw, 'acct:old-list'));
});

test('rekey 默认 dryRun，确认后把账号密文迁移到当前密钥', async (t) => {
  const h = await createHarness({ bindings: { MASTER_KEY: NEW_KEY, MASTER_KEY_OLD: MASTER_KEY } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  for (const id of ['old-a', 'old-b']) {
    await h.seedAccount('trae', { id, label: id, lastState: 'new' });
  }
  // 一条已经用当前密钥的记录：迁移时应跳过
  await h.kv.put(
    'trae:acct:cur',
    await __test._sealRecord(NEW_KEY, INFO.trae, { id: 'cur', label: '已是新密钥', lastState: 'new' }, 'acct:cur')
  );

  const dry = await (await rekey(h, cookie, { confirm: 'REKEY' })).json();
  assert.equal(dry.dryRun, true);
  assert.equal(dry.platforms.trae.scanned, 3);
  assert.equal(dry.platforms.trae.migrated, 2);
  assert.equal(dry.platforms.trae.skipped, 1);
  const stillOld = await h.kv.get('trae:acct:old-a');
  await assert.rejects(() => __test._openRecord(NEW_KEY, INFO.trae, stillOld, 'acct:old-a'), 'dryRun 不能写回');

  const real = await (await rekey(h, cookie, { confirm: 'REKEY', dryRun: false })).json();
  assert.equal(real.dryRun, false);
  assert.equal(real.platforms.trae.migrated, 2);
  for (const id of ['old-a', 'old-b']) {
    const raw = await h.kv.get('trae:acct:' + id);
    const opened = await __test._openRecord(NEW_KEY, INFO.trae, raw, 'acct:' + id);
    assert.equal(opened.id, id);
    await assert.rejects(() => __test._openRecord(MASTER_KEY, INFO.trae, raw, 'acct:' + id));
  }
});

test('未配置 MASTER_KEY_OLD 时 rekey 返回 400', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const res = await rekey(h, cookie, { confirm: 'REKEY' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /MASTER_KEY_OLD/);
});

test('rekey 同时迁移通知配置，并在 /api/version 暴露旧密钥数量', async (t) => {
  const h = await createHarness({ bindings: { MASTER_KEY: NEW_KEY, MASTER_KEY_OLD: MASTER_KEY } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const sealed = await __test.nvSeal({ MASTER_KEY }, { hello: 'world' }, 'notify/v1/config');
  await h.kv.put('notify:config', sealed);

  const version = await (await h.fetch('/api/version', { headers: cookieHeader(cookie) })).json();
  assert.equal(version.keyRotation.oldKeys, 1);

  const out = await (await rekey(h, cookie, { confirm: 'REKEY', dryRun: false })).json();
  assert.equal(out.notify.migrated, 1);

  const raw = await h.kv.get('notify:config');
  const opened = await __test.nvOpen({ MASTER_KEY: NEW_KEY }, raw, 'notify/v1/config');
  assert.deepEqual(opened, { hello: 'world' });
});
