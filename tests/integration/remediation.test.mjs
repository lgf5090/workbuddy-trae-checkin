import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader } from './helpers.mjs';
import { __test } from '../../worker.js';

const PASS = 'backup-pass-123';

test('mergeJobRow：最近一次真实结果覆盖，成功后不被后续非强制轮改写', () => {
  const { mergeJobRow } = __test;
  assert.equal(mergeJobRow({ state: 'rate' }, { state: 'error' }).state, 'error', 'rate 后出现 error 要变成 error');
  assert.equal(mergeJobRow({ state: 'error' }, { state: 'rate' }).state, 'rate', 'error 后出现 rate 要变成 rate');
  assert.equal(mergeJobRow({ state: 'busy' }, { state: 'error' }).state, 'error', 'busy 占位不盖真实结果');
  assert.equal(mergeJobRow({ state: 'checked' }, { state: 'error' }).state, 'checked', '已成功不被后续轮改写');
  assert.equal(mergeJobRow({ state: 'checked' }, { state: 'busy' }).state, 'checked', 'busy 不覆盖成功');
  assert.equal(mergeJobRow({ state: 'available' }, { state: 'checked' }).state, 'checked', '成功可覆盖待定');
});

test('批量删除超过 100 个 ID 时明确返回 ignoredIds，不静默丢失', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const ids = Array.from({ length: 105 }, (_, i) => 'bulk-' + i);
  const res = await h.fetch('/trae/api/accounts/bulk-remove', {
    method: 'POST', headers, body: JSON.stringify({ ids }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ignoredIds.length, 5, '超出单次 100 上限的 5 个 ID 要交还前端');
  assert.equal(body.removed.length + body.failed.length + body.ignoredIds.length, 105, 'ID 总数守恒');
  assert.equal(body.partial, true);
});

test('启停 all:true 支持游标分批：limit=2 时首轮返回 next=2，次轮处理剩余账号', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  for (const id of ['e1', 'e2', 'e3']) await h.seedAccount('wb', { id, label: id, lastState: 'new', enabled: true });

  const first = await (await h.fetch('/wb/api/enable', {
    method: 'POST', headers, body: JSON.stringify({ all: true, enabled: false, cursor: 0, limit: 2 }),
  })).json();
  assert.equal(first.updated, 2);
  assert.equal(first.next, 2);
  assert.equal(first.hasMore, true);

  const second = await (await h.fetch('/wb/api/enable', {
    method: 'POST', headers, body: JSON.stringify({ all: true, enabled: false, cursor: first.next, limit: 2 }),
  })).json();
  assert.equal(second.next, null);
  assert.equal(second.hasMore, false);
  const updated = (first.updated || 0) + (second.updated || 0) + (second.unchanged || 0);
  assert.equal(updated, 3, '三个账号都要被覆盖到');
});

test('备份导入：默认合并保留本地较新状态；overwriteMeta 才覆盖；allowRestoreDeleted 才恢复墓碑账号', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await h.seedAccount('wb', { id: 'wb-merge', label: '本地名', lastState: 'checked', lastRun: 1700000000000, enabled: true });
  await h.seedAccount('wb', { id: 'wb-tomb', label: '待删', lastState: 'new', enabled: true });
  const rm = await h.fetch('/wb/api/remove', { method: 'POST', headers, body: JSON.stringify({ id: 'wb-tomb' }) });
  assert.equal(rm.status, 200);

  const accounts = {
    wb: [
      { id: 'wb-merge', label: '备份名', lastState: 'new', enabled: false },
      { id: 'wb-tomb', label: '备份恢复', lastState: 'new', enabled: true },
    ],
  };
  const envelope = await __test.encryptBackup({ format: 'signin-accounts', createdAt: new Date().toISOString(), accounts }, PASS);

  // 首批 limit=1：只处理 wb-merge（合并保留本地状态），并返回 importId 供后续批次复用
  const def = await (await h.fetch('/api/accounts/import', {
    method: 'POST', headers, body: JSON.stringify({ passphrase: PASS, payload: envelope, limit: 1 }),
  })).json();
  assert.equal(def.platforms.wb.overwritten, 1);
  assert.equal(def.next, 1);
  assert.ok(def.importId, '首批写入应返回 importId 供后续批次复用');
  let list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  let mergeRow = list.accounts.find((a) => a.id === 'wb-merge');
  assert.equal(mergeRow.lastState, 'checked', '本地较新的签到状态不应被旧备份倒回');
  assert.equal(mergeRow.enabled, true, '本地启停状态默认保留');
  assert.equal(mergeRow.label, '备份名', '备份里的非空备注可更新');

  // 后续批次只带 importId（不再上传整包/口令），显式 allowRestoreDeleted 恢复墓碑账号
  const restore = await (await h.fetch('/api/accounts/import', {
    method: 'POST', headers, body: JSON.stringify({ importId: def.importId, offset: def.next, allowRestoreDeleted: true }),
  })).json();
  assert.equal(restore.platforms.wb.restored, 1);
  assert.equal(restore.platforms.wb.imported, 1);
  assert.equal(restore.next, null);
  list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.ok(list.accounts.some((a) => a.id === 'wb-tomb'), '显式 allowRestoreDeleted 后恢复被删账号');

  // overwriteMeta=true 时按备份覆盖元信息
  const over = await (await h.fetch('/api/accounts/import', {
    method: 'POST', headers, body: JSON.stringify({ passphrase: PASS, payload: envelope, overwriteMeta: true }),
  })).json();
  assert.ok(over.platforms.wb.overwritten >= 1);
  list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  mergeRow = list.accounts.find((a) => a.id === 'wb-merge');
  assert.equal(mergeRow.lastState, 'new', 'overwriteMeta 时按备份覆盖元信息');
});