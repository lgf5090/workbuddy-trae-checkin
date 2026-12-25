import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_TOKEN, INFO, MASTER_KEY, createHarness, cookieHeader, jsonResponse } from './helpers.mjs';
import { __test } from '../../worker.js';

const LIST = { trae: '/trae/api/list', wb: '/wb/api/list', qoder: '/qoder/api/list', doubao: '/doubao/api/list', mm: '/mm/api/list' };
const RENAME = { trae: '/trae/api/rename', wb: '/wb/api/rename', qoder: '/qoder/api/rename', doubao: '/doubao/api/rename', mm: '/mm/api/rename' };
const REMOVE = {
  trae: '/trae/api/accounts/remove',
  wb: '/wb/api/remove',
  qoder: '/qoder/api/remove',
  doubao: '/doubao/api/remove',
  mm: '/mm/api/remove',
};

test('五个平台的 list/rename/remove 走真实 KV', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  for (const platform of ['trae', 'wb', 'qoder', 'doubao', 'mm']) {
    const id = platform + '-1';
    await h.seedAccount(platform, {
      id,
      label: '账号-' + platform,
      lastState: 'checked',
      lastOkDate: new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10),
      lastRun: Date.now(),
      totalCredit: 12,
      ...(platform === 'doubao' ? { kind: 'work', cookie: 'sessionid=secret' } : {}),
    });

    let res = await h.fetch(LIST[platform], { headers: cookieHeader(cookie) });
    assert.equal(res.status, 200, platform + ' list');
    const data = await res.json();
    assert.equal(data.count, 1, platform + ' count');
    assert.equal(data.accounts[0].label, '账号-' + platform);
    assert.equal('cookie' in data.accounts[0], false);
    assert.equal('refreshToken' in data.accounts[0], false);
    assert.equal('accessToken' in data.accounts[0], false);

    res = await h.fetch(RENAME[platform], {
      method: 'POST',
      headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
      body: JSON.stringify({ id, label: '改名-' + platform }),
    });
    assert.equal(res.status, 200, platform + ' rename');

    res = await h.fetch(LIST[platform], { headers: cookieHeader(cookie) });
    const renamed = await res.json();
    assert.equal(renamed.accounts[0].label, '改名-' + platform);

    res = await h.fetch(REMOVE[platform], {
      method: 'POST',
      headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    assert.equal(res.status, 200, platform + ' remove');

    res = await h.fetch(LIST[platform], { headers: cookieHeader(cookie) });
    const empty = await res.json();
    assert.equal(empty.count, 0, platform + ' empty');
  }
});

test('坏记录只标记 broken，不让列表整体 500', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.kv.put('trae:acct:bad', '{"v":2,"s":"x","i":"y","d":"z"}');

  const res = await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.broken, 1);
  assert.deepEqual(data.brokenIds, ['bad']);
  assert.equal(data.count, 0);
});

test('ADMIN_TOKEN 本身不能直接访问管理接口，INTERNAL_SECRET 只用于 run-one', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const withPassword = await h.fetch('/trae/api/list', {
    headers: { 'X-Admin-Token': ADMIN_TOKEN },
  });
  assert.equal(withPassword.status, 401);

  const withInternal = await h.fetch('/trae/api/list', {
    headers: { 'X-Admin-Token': 'test-internal-secret' },
  });
  assert.equal(withInternal.status, 401);

  const { cookie } = await h.login();
  const withSession = await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) });
  assert.equal(withSession.status, 200);

  const statsWithInternal = await h.fetch('/api/stats', {
    headers: { 'X-Admin-Token': 'test-internal-secret' },
  });
  assert.equal(statsWithInternal.status, 401);
});

test('run-batch 超过分片上限时返回 ignoredIds，不静默丢账号', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const ids = Array.from({ length: 7 }, (_, i) => 'missing-' + i);
  const res = await h.fetch('/doubao/api/run-batch', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ ids, stats: false }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.results.length, 6);
  assert.deepEqual(data.ignoredIds, ['missing-6']);
});

test('旧 v1 记录首次列表读取后会迁移为 v2 并补 metadata', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const acct = { id: 'trae-old', label: '旧记录', lastState: 'checked', lastOkDate: '2026-12-01' };
  // 不带 AAD 的旧格式（v1）
  const v1 = await __test._sealRecord(MASTER_KEY, INFO.trae, acct);
  assert.match(v1, /"v":1/);
  await h.kv.put('trae:acct:trae-old', v1);

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 1);
  assert.equal(list.accounts[0].label, '旧记录');

  const after = await h.kv.get('trae:acct:trae-old');
  assert.match(after, /"v":2/, '列表读取后应渐进迁移为 v2');
  const opened = await __test._openRecord(MASTER_KEY, INFO.trae, after, 'acct:trae-old');
  assert.equal(opened.label, '旧记录');
});

test('每个平台都带 INFO 配置，坏记录不会串平台', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  for (const platform of Object.keys(INFO)) {
    await h.seedAccount(platform, { id: platform + '-ok', label: platform, lastState: 'new' });
    const res = await h.fetch(LIST[platform], { headers: cookieHeader(cookie) });
    const data = await res.json();
    assert.equal(data.broken, 0, platform);
    assert.equal(data.count, 1, platform);
  }
});

test('旧记录超过单次解密上限时，列表只解密前 20 条并标记 pending', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  for (let i = 0; i < 25; i++) {
    await h.seedAccount('doubao', {
      id: 'mig-' + i,
      label: '迁移号 ' + i,
      kind: 'doubao',
      cookie: 'sessionid=mig' + i,
      lastState: 'new',
    });
  }

  const first = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(first.accounts.length, 20, '单次最多解密 20 条');
  assert.equal(first.pending, 5, '其余 5 条标记为迁移中');
  assert.equal(first.broken, 0, '未解密不等于损坏');

  // 第二次打开：上一轮已迁移 10 条，剩余 15 条在上限内，全部显示
  const second = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(second.accounts.length, 25);
  assert.equal(second.pending, 0);
});

test('run-batch 超出单次 30 条上限的 ID 进入 ignoredIds 交还调用方，结果与忽略 ID 总数守恒', async (t) => {
  const h = await createHarness({ outbound: async () => jsonResponse({ error: 'unmocked' }, 502) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };

  // 单次 run-batch 最多处理 30 个 id（超出部分返回 ignoredIds，由调用方决定下一轮如何处理）；
  // 本用例只验证数量守恒与返回形状，上游失败照样计入 results，不代表子请求预算本身已被验证
  const ids = Array.from({ length: 30 }, (_, i) => 'budget-' + i);
  const res = await h.fetch('/trae/api/run-batch', {
    method: 'POST', headers, body: JSON.stringify({ ids, stats: false }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.ignoredIds), '超出分片的 id 要出现在 ignoredIds 里');
  assert.equal(body.results.length + body.ignoredIds.length, 30, '不丢账号');
});
