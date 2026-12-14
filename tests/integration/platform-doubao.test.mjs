import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse, MASTER_KEY, INFO } from './helpers.mjs';
import { __test } from '../../src/index.js';

function doubaoMock({ checked = false, group = 'pc_incentive_task_mvp_v3' } = {}) {
  let claimed = checked;
  return async (request) => {
    const u = new URL(request.url);
    if (u.hostname !== 'www.doubao.com') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    if (u.pathname === '/alice/user/launch') {
      return jsonResponse({ code: 0, data: { ug_campaign_info: { campaign_group_code: group } } });
    }
    if (u.pathname.startsWith('/alice/ug/campaign/')) {
      if (u.pathname.endsWith('/landing/checkin')) {
        claimed = true;
        return jsonResponse({ code: 0, data: { checked_in: true, reward_amount: 20 } });
      }
      return jsonResponse({
        code: 0,
        data: {
          campaigns: [{
            campaign_code: 't1',
            campaign_group_code: group,
            title: '每日签到',
            daily_checkin: {
              checked_in_today: claimed,
              continuous_days: claimed ? 3 : 2,
              reward: { reward_amount: 20 },
            },
            reward_summaries: [{ reward_amount: 20 }],
          }],
        },
      });
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
}

async function readDoubaoAccount(h, id) {
  const raw = await h.kv.get('doubao:acct:' + id);
  return raw ? __test._openRecord(MASTER_KEY, INFO.doubao, raw, 'acct:' + id) : null;
}

async function seedDoubao(h, { autoClaim = true } = {}) {
  await h.seedAccount('doubao', {
    id: 'doubao-1',
    label: '豆包测试号',
    kind: 'doubao',
    cookie: 'sessionid=test-session',
    autoClaim,
    lastState: 'new',
    noClaimDate: '',
  });
}

test('豆包开启自动领取后签到成功', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedDoubao(h);

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 20);

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, 20);
});

test('豆包上游没返回到账额度时记「未知」而不是 +0', async (t) => {
  let claimed = false;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/alice/user/launch') {
        return jsonResponse({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'g1' } } });
      }
      if (u.pathname.endsWith('/landing/checkin')) {
        claimed = true;
        // 回执没有 reward_amount，活动详情也没有 reward 字段
        return jsonResponse({ code: 0, data: { checked_in: true } });
      }
      if (u.pathname.startsWith('/alice/ug/campaign/')) {
        return jsonResponse({
          code: 0,
          data: {
            campaigns: [{
              campaign_code: 't1',
              campaign_group_code: 'g1',
              daily_checkin: { checked_in_today: claimed, continuous_days: 1 },
            }],
          },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedDoubao(h);

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, null);
  assert.match(data.msg, /未返回到账额度/);

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, null, '缺字段不能写成 0');
  assert.equal(list.accounts[0].totalCredit, 0, '累计领取不能被未知额度改动');
});

test('豆包未开启自动领取时只查询，不提交 claim', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedDoubao(h, { autoClaim: false });

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'available');
  assert.equal(data.msg.includes('未开启自动领取'), true);
});

test('豆包 inactive 状态要落盘到列表', async (t) => {
  const h = await createHarness({ outbound: doubaoMock({ group: '' }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedDoubao(h);

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'inactive');

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].lastState, 'inactive');
});

test('豆包更新 Cookie 校验失败时保留旧登录态', async (t) => {
  const base = doubaoMock();
  const h = await createHarness({
    outbound: async (request) => {
      const cookie = request.headers.get('cookie') || '';
      if (cookie.includes('sessionid=dead-token')) {
        return jsonResponse({ code: 710012001, message: 'not logged in' }, 401);
      }
      return base(request);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-cookie',
    label: '豆包待更新',
    kind: 'doubao',
    cookie: 'sessionid=dead-token; device_id=old-device',
    deviceId: 'old-device',
    autoClaim: true,
    lastState: 'checked',
    lastMsg: '旧状态：签到成功',
    noClaimDate: '',
  });

  const res = await h.fetch('/doubao/api/cookie', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-cookie', cookie: 'sessionid=dead-token; device_id=new-device' }),
  });
  assert.equal(res.status, 422);
  const data = await res.json();
  assert.equal(data.code, 'COOKIE_DEAD');

  const saved = await readDoubaoAccount(h, 'doubao-cookie');
  assert.equal(saved.cookie, 'sessionid=dead-token; device_id=old-device', '失效的新 Cookie 不能覆盖旧值');
  assert.equal(saved.deviceId, 'old-device');
  assert.equal(saved.lastState, 'checked', '旧状态也不能被改成 token_dead');
  assert.equal(saved.lastMsg, '旧状态：签到成功');
});

test('豆包重复添加时新 Cookie 失效不会覆盖原记录', async (t) => {
  const base = doubaoMock();
  const h = await createHarness({
    outbound: async (request) => {
      const cookie = request.headers.get('cookie') || '';
      // 同一个 sessionid 在服务端已被吊销
      if (cookie.includes('sessionid=revoked')) {
        return jsonResponse({ code: 710012001, message: 'not logged in' }, 401);
      }
      return base(request);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-dup',
    label: '豆包重复添加',
    kind: 'doubao',
    cookie: 'sessionid=revoked; device_id=old-device',
    deviceId: 'old-device',
    autoClaim: true,
    lastState: 'checked',
    noClaimDate: '',
  });

  const res = await h.fetch('/doubao/api/add', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ cookie: 'sessionid=revoked; device_id=new-device', kind: 'doubao' }),
  });
  assert.equal(res.status, 422);

  const saved = await readDoubaoAccount(h, 'doubao-dup');
  assert.equal(saved.cookie, 'sessionid=revoked; device_id=old-device', '重复添加失败不能覆盖旧 Cookie');
  assert.equal(saved.deviceId, 'old-device');
  assert.equal(saved.lastState, 'checked');
});

test('豆包更新 Cookie 校验通过时正常写入新值', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-refresh',
    label: '豆包更新成功',
    kind: 'doubao',
    cookie: 'sessionid=good-old; device_id=old-device',
    deviceId: 'old-device',
    autoClaim: true,
    lastState: 'error',
    noClaimDate: '',
  });

  const res = await h.fetch('/doubao/api/cookie', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-refresh', cookie: 'sessionid=good-old; device_id=new-device' }),
  });
  assert.equal(res.status, 200);
  const saved = await readDoubaoAccount(h, 'doubao-refresh');
  assert.equal(saved.cookie, 'sessionid=good-old; device_id=new-device');
  assert.equal(saved.deviceId, 'new-device');
});

test('豆包 burnGuard 保留当天真实原因，不折叠成需客户端', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  await h.seedAccount('doubao', {
    id: 'doubao-burn',
    label: '豆包待确认',
    kind: 'doubao',
    cookie: 'sessionid=test-session',
    autoClaim: true,
    lastState: 'confirming',
    noClaimDate: today,
    noClaimState: 'confirming',
    noClaimMsg: '领取已提交，但活动详情未确认到账',
  });

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-burn' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'confirming');
  assert.match(data.msg, /未确认到账/);
});

test('豆包重复添加会更新本次提交的 kind/autoClaim/label', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-merge',
    label: '旧备注',
    kind: 'doubao',
    cookie: 'sessionid=merge-session',
    autoClaim: false,
    lastState: 'new',
    noClaimDate: '',
  });

  const res = await h.fetch('/doubao/api/add', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({
      cookie: 'sessionid=merge-session',
      kind: 'work',
      autoClaim: true,
      label: '新备注',
    }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.account.kind, 'work');
  assert.equal(data.account.autoClaim, true);
  assert.equal(data.account.label, '新备注');

  const saved = await readDoubaoAccount(h, 'doubao-merge');
  assert.equal(saved.kind, 'work');
  assert.equal(saved.autoClaim, true);
  assert.equal(saved.label, '新备注');
});

test('豆包请求使用当前全局 clientVersion，忽略账号里的旧值', async (t) => {
  let seenVersion = '';
  const base = doubaoMock();
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (!seenVersion) seenVersion = u.searchParams.get('pc_version') || '';
      return base(request);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-version',
    label: '豆包旧版本',
    kind: 'doubao',
    cookie: 'sessionid=version-session',
    clientVersion: '1.0.0-old',
    autoClaim: false,
    lastState: 'new',
    noClaimDate: '',
  });

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-version' }),
  });
  assert.equal(res.status, 200);
  assert.equal(seenVersion, '2.33.5', '应使用当前 UPSTREAM_VERSIONS，而不是账号旧值');
});

test('豆包重复添加先回退再走索引合并，删除账号会清理索引', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-dedup',
    label: '去重号',
    kind: 'doubao',
    cookie: 'sessionid=dedup-session',
    autoClaim: false,
    lastState: 'new',
    noClaimDate: '',
  });

  const add = () =>
    h.fetch('/doubao/api/add', {
      method: 'POST',
      headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
      body: JSON.stringify({ cookie: 'sessionid=dedup-session', label: '去重号' }),
    });

  // 第一次：老记录没有索引，回退全表扫描命中后合并，并补写索引
  const r1 = await (await add()).json();
  assert.equal(r1.account.id, 'doubao-dedup');
  assert.equal((await h.kv.list({ prefix: 'doubao:idx:' })).keys.length, 1);

  // 第二次：索引命中，仍然合并到同一条记录
  const r2 = await (await add()).json();
  assert.equal(r2.account.id, 'doubao-dedup');
  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 1);

  // 删除账号必须同时清理索引，否则下次添加会被指向已删除的 id
  const del = await h.fetch('/doubao/api/remove', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-dedup' }),
  });
  assert.equal(del.status, 200);
  assert.equal((await h.kv.list({ prefix: 'doubao:idx:' })).keys.length, 0);

  // 索引清理后再添加同样的 Cookie 会建成新账号，而不是复活旧 id
  const r3 = await (await add()).json();
  assert.notEqual(r3.account.id, 'doubao-dedup');
});

test('并发添加同一 Cookie 只产生一条账号', async (t) => {
  const h = await createHarness({ outbound: doubaoMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const add = () => h.fetch('/doubao/api/add', {
    method: 'POST',
    headers,
    body: JSON.stringify({ cookie: 'sessionid=race-session', label: '并发号' }),
  });

  // 两个请求同时提交：锁让其中一个拿到 409，另一个正常写入，绝不能出现两条记录
  const [a, b] = await Promise.all([add(), add()]);
  const statuses = [a.status, b.status].sort();
  assert.ok(
    statuses[0] === 200 && (statuses[1] === 200 || statuses[1] === 409),
    '期望 200 + (200|409)，实际 ' + statuses.join('/'),
  );

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 1, '并发提交同一登录态只能有一条记录');
});
