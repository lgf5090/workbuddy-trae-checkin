import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse } from './helpers.mjs';

function unexpected() {
  return jsonResponse({ error: 'should not call upstream' }, 502);
}

async function seed(h, platform, id) {
  await h.seedAccount(platform, {
    id,
    label: id,
    lastState: 'new',
    ...(platform === 'doubao' ? { kind: 'doubao', cookie: 'sessionid=x' } : {}),
  });
}

test('单账号停用后批量签到会过滤掉它，手动 run-one 返回 disabled', async (t) => {
  const h = await createHarness({ outbound: unexpected });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await seed(h, 'trae', 'trae-off');

  const off = await h.fetch('/trae/api/enable', {
    method: 'POST', headers, body: JSON.stringify({ id: 'trae-off', enabled: false }),
  });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).enabled, false);

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].enabled, false);

  const run = await (await h.fetch('/trae/api/run', { method: 'POST', headers: cookieHeader(cookie) })).json();
  assert.equal(run.accounts, 0, '停用账号不应进入批量签到');

  const one = await (await h.fetch('/trae/api/run-one', {
    method: 'POST', headers, body: JSON.stringify({ id: 'trae-off' }),
  })).json();
  assert.equal(one.state, 'disabled');
  assert.match(one.msg, /停用/);
});

test('平台级全部启停只影响本平台', async (t) => {
  const h = await createHarness({ outbound: unexpected });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await seed(h, 'trae', 'trae-a');
  await seed(h, 'trae', 'trae-b');
  await seed(h, 'wb', 'wb-a');

  const off = await (await h.fetch('/trae/api/enable', {
    method: 'POST', headers, body: JSON.stringify({ all: true, enabled: false }),
  })).json();
  assert.equal(off.updated, 2);

  const trae = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.deepEqual(trae.accounts.map((a) => a.enabled), [false, false]);
  const wb = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(wb.accounts[0].enabled, true, '其它平台不受影响');

  const on = await (await h.fetch('/trae/api/enable', {
    method: 'POST', headers, body: JSON.stringify({ all: true, enabled: true }),
  })).json();
  assert.equal(on.updated, 2);
  const trae2 = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.deepEqual(trae2.accounts.map((a) => a.enabled), [true, true]);
});

test('全局全部启停覆盖五个平台', async (t) => {
  const h = await createHarness({ outbound: unexpected });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  for (const p of ['trae', 'wb', 'qoder', 'doubao', 'mm']) await seed(h, p, p + '-g');

  const off = await h.fetch('/api/accounts/enable', {
    method: 'POST', headers, body: JSON.stringify({ enabled: false }),
  });
  assert.equal(off.status, 200);
  const data = await off.json();
  for (const p of ['trae', 'wb', 'qoder', 'doubao', 'mm']) {
    assert.equal(data.platforms[p].updated, 1, p);
  }

  for (const p of ['trae', 'wb', 'qoder', 'doubao', 'mm']) {
    const list = await (await h.fetch(`/${p}/api/list`, { headers: cookieHeader(cookie) })).json();
    assert.equal(list.accounts[0].enabled, false, p);
  }
});

test('老记录没有 enabled 字段时默认启用', async (t) => {
  const h = await createHarness({ outbound: unexpected });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', { id: 'trae-legacy', label: '老账号', lastState: 'new' }, {
    metadata: { v: 2, id: 'trae-legacy', label: '老账号', lastState: 'new' },
  });
  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].enabled, true);
});

test('批量删除：一次请求删多条，单条失败不影响其它条', async (t) => {
  const h = await createHarness({ outbound: unexpected });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await seed(h, 'wb', 'wb-a');
  await seed(h, 'wb', 'wb-b');
  await seed(h, 'wb', 'wb-c');

  const res = await h.fetch('/wb/api/bulk-remove', {
    method: 'POST', headers, body: JSON.stringify({ ids: ['wb-a', 'wb-b', 'wb-c'] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.removed.sort(), ['wb-a', 'wb-b', 'wb-c']);
  assert.equal(body.failed.length, 0);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts.length, 0);
});

test('批量删除：ids 为空或不是数组时返回 400', async (t) => {
  const h = await createHarness({ outbound: unexpected });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };

  for (const payload of [{ ids: [] }, { ids: 'not-array' }, {}]) {
    const res = await h.fetch('/wb/api/bulk-remove', {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400, JSON.stringify(payload));
  }
});
