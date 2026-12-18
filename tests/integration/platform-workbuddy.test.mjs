import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, futureJwt, jsonResponse, MASTER_KEY, INFO } from './helpers.mjs';
import { __test } from '../../src/index.js';

function wbMock() {
  let checked = false;
  return async (request) => {
    const u = new URL(request.url);
    if (u.hostname !== 'copilot.tencent.com') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
      return jsonResponse({
        code: 0,
        data: { checked_in_today: checked, streak_days: checked ? 3 : 2, total_credits: checked ? 30 : 20 },
      });
    }
    if (u.pathname === '/v2/billing/meter/daily-checkin') {
      checked = true;
      return jsonResponse({ code: 0, data: { credit: 10 } });
    }
    if (u.pathname === '/v2/accounts') {
      return jsonResponse({ code: 0, data: { accounts: [{ nickname: 'WB 测试号' }] } });
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
}

test('WorkBuddy 单账号签到：状态查询 + daily-checkin + 回查', async (t) => {
  const h = await createHarness({ outbound: wbMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-1',
    label: 'WB 测试号',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wb1' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 10);
  assert.equal(data.streak, 3);
  assert.equal(data.total, 30);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].streak, 3);
  assert.equal(list.accounts[0].total, 30);
});

test('WorkBuddy 上游没返回到账金额时记「未知」而不是 +0', async (t) => {
  let checked = false;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({
          code: 0,
          data: { checked_in_today: checked, streak_days: 4, total_credits: 40 },
        });
      }
      if (u.pathname === '/v2/billing/meter/daily-checkin') {
        checked = true;
        // 真实场景里字段可能缺席：不能把「没返回」当成「到账 0」
        return jsonResponse({ code: 0, data: {} });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-nocredit',
    label: 'WB 无金额',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wb3' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-nocredit' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, null);
  assert.match(data.msg, /未返回到账金额/);
  assert.equal(data.total, 40);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, null, '缺字段不能写成 0');

  // 实时查询只更新连签/本期，不返回假的余额
  const info = await (await h.fetch('/wb/api/info?id=wb-nocredit', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.ok, true);
  assert.equal(info.streak, 4);
  assert.equal(info.total, 40);
  assert.equal(info.credits, null, '活动没带余额字段时返回 null，不能拿累计冒充');
});

test('WorkBuddy 实时查询会把连签/本期写回记录', async (t) => {
  const h = await createHarness({ outbound: wbMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-live',
    label: 'WB 实时',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wb4' }),
    refreshToken: 'rt',
    lastState: 'checked',
    streak: 5,
    total: 66,
  });

  const info = await (await h.fetch('/wb/api/info?id=wb-live', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.ok, true);
  assert.equal(info.streak, 2);
  assert.equal(info.total, 20);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].streak, 2, '实时查询结果应写回记录');
  assert.equal(list.accounts[0].total, 20);
});

test('WorkBuddy 老 metadata 缺 lastCredit 时会解密补全，不能显示成 —', async (t) => {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const h = await createHarness({ outbound: wbMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const oldMeta = {
    id: 'wb-old',
    label: 'WB 老记录',
    lastState: 'checked',
    lastMsg: '+100 积分',
    lastOkDate: today,
    lastRun: new Date().toISOString(),
    streak: 24,
    total: 2400,
    // 旧版本 metadata 不含 lastCredit / v，列表必须退回解密
  };
  await h.seedAccount('wb', {
    id: 'wb-old',
    label: 'WB 老记录',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wb-old' }),
    refreshToken: 'rt',
    lastState: 'checked',
    lastOkDate: today,
    lastCredit: 100,
    streak: 24,
    total: 2400,
  }, { metadata: oldMeta });

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].lastCredit, 100, '旧 metadata 缺字段时要解密补上');
  assert.equal(list.accounts[0].v, 2);
});

test('WorkBuddy 活动状态带余额字段时会写回余额列', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({
          code: 0,
          data: { checked_in_today: true, streak_days: 3, total_credits: 300, credits: 120 },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-bal',
    label: 'WB 余额',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wb-bal' }),
    refreshToken: 'rt',
    lastState: 'checked',
  });

  const info = await (await h.fetch('/wb/api/info?id=wb-bal', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.credits, 120);
  assert.equal(info.total, 300);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].credits, 120);
  assert.equal(list.accounts[0].total, 300);
});

test('WorkBuddy 429 应进入冷却而不是普通 error', async (t) => {  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({ code: 0, data: { checked_in_today: false } });
      }
      if (u.pathname === '/v2/billing/meter/daily-checkin') {
        return jsonResponse({ code: 429, msg: 'too many requests' }, 429);
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-2',
    label: 'WB 429',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wb2' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-2' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(['rate', 'cooldown'].includes(data.state), 'state=' + data.state);
});

test('WorkBuddy 国内版/国际版即使 uid 与 refreshToken 相同也不互相覆盖', async (t) => {
  const sharedAccess = futureJwt({ sub: 'same-user' });
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/plugin/auth/state') {
        return jsonResponse({ code: 0, data: { state: 'st-' + u.hostname, authUrl: 'https://login.example/' } });
      }
      if (u.pathname === '/v2/plugin/auth/token') {
        return jsonResponse({ code: 0, data: { accessToken: sharedAccess, refreshToken: 'rt-shared' } });
      }
      if (u.pathname === '/v2/accounts') {
        return jsonResponse({ code: 0, data: { accounts: [{ nickname: '同名号' }] } });
      }
      return jsonResponse({ error: 'unmocked ' + u.hostname + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };

  for (const region of ['cn', 'intl']) {
    const started = await (await h.fetch('/wb/api/login/start', {
      method: 'POST', headers, body: JSON.stringify({ region }),
    })).json();
    assert.equal(started.ok, true);
    const polled = await h.fetch('/wb/api/login/poll?state=' + encodeURIComponent(started.state), {
      headers: cookieHeader(cookie),
    });
    assert.equal(polled.status, 200);
    assert.equal((await polled.json()).status, 'ok');
  }

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts.length, 2, '两个地区应各自保留一条记录');
  assert.deepEqual(list.accounts.map((a) => a.region).sort(), ['cn', 'intl']);
});

test('WorkBuddy 登录轮询幂等：成功后重复轮询返回同一结果而不是 400', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/plugin/auth/state') {
        return jsonResponse({ code: 0, data: { state: 'st-idem', authUrl: 'https://login.example/' } });
      }
      if (u.pathname === '/v2/plugin/auth/token') {
        return jsonResponse({ code: 0, data: { accessToken: futureJwt({ sub: 'idem' }), refreshToken: 'rt-idem' } });
      }
      if (u.pathname === '/v2/accounts') {
        return jsonResponse({ code: 0, data: { accounts: [{ nickname: '幂等号' }] } });
      }
      return jsonResponse({ error: 'unmocked ' + u.hostname + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const started = await (await h.fetch('/wb/api/login/start', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ region: 'cn' }),
  })).json();

  const poll = () => h.fetch('/wb/api/login/poll?state=' + encodeURIComponent(started.state), {
    headers: cookieHeader(cookie),
  });
  const first = await (await poll()).json();
  assert.equal(first.status, 'ok');
  // 扫码成功要直接带回账号快照，前端可立即合入列表，不必等 KV /list 追上
  assert.ok(first.account, '首次成功响应应包含账号快照');
  assert.equal(first.account.id, first.id);
  assert.equal(first.account.label, first.label);
  assert.equal(first.account.regionName, '国内版');
  assert.equal(first.account.lastState, 'new');
  assert.equal(first.account.enabled, true);

  // 多标签页或在途请求会在会话被删之后再问一次：必须拿到同一份成功结果，
  // 否则前端会把「登录成功」覆盖成「登录会话已过期」。
  const second = await poll();
  assert.equal(second.status, 200, '重复轮询不应返回 400');
  const again = await second.json();
  assert.equal(again.status, 'ok');
  assert.equal(again.id, first.id);
  assert.deepEqual(again.account, first.account, '幂等快照也要带同一份账号信息');

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts.length, 1, '重复轮询不应产生第二条账号');
});

test('WorkBuddy 冷却期内不再调用上游，直接返回 rate', async (t) => {
  let calls = 0;
  const h = await createHarness({
    outbound: async () => {
      calls++;
      return jsonResponse({ error: 'cooling should not call upstream' }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const until = Date.now() + 10 * 60e3;
  await h.seedAccount('wb', {
    id: 'wb-cool',
    label: 'WB 冷却',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wbcool' }),
    refreshToken: 'rt',
    lastState: 'rate',
    cooldownUntil: until,
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-cool' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'rate');
  assert.match(data.msg, /冷却/);
  assert.equal(calls, 0, '冷却期内不应打上游');

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.ok(list.accounts[0].cooldownUntil > Date.now(), '冷却时间要保留给 UI');
});

test('WorkBuddy 不透明 accessToken 遇 401 会刷新一次并重试成功', async (t) => {
  let refreshCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      const auth = request.headers.get('authorization') || '';
      if (u.pathname === '/v2/plugin/auth/token/refresh') {
        refreshCalls++;
        return jsonResponse({
          code: 0,
          data: { accessToken: 'opaque-new', refreshToken: 'rt-new', expiresIn: 3600 },
        });
      }
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        if (auth !== 'Bearer opaque-new') return jsonResponse({ code: 710012001, msg: 'not logged in' }, 401);
        return jsonResponse({ code: 0, data: { checked_in_today: false, streak_days: 1, total_credits: 10 } });
      }
      if (u.pathname === '/v2/billing/meter/daily-checkin') {
        if (auth !== 'Bearer opaque-new') return jsonResponse({ code: 710012001, msg: 'not logged in' }, 401);
        return jsonResponse({ code: 0, data: { credit: 10 } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-opaque',
    label: 'WB 不透明令牌',
    region: 'cn',
    accessToken: 'opaque-old',
    refreshToken: 'rt-old',
    lastState: 'new',
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-opaque' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 10);
  assert.equal(refreshCalls, 1, '401 后应刷新一次');

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  const saved = await h.kv.get('wb:acct:wb-opaque');
  assert.ok(saved, '新令牌要落盘');
});

test('WorkBuddy 签到后状态回查失败时保留原有连签/本期值', async (t) => {
  let statusCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        statusCalls++;
        // 第一次查未签；提交后的回查故意失败，模拟子请求超限
        if (statusCalls === 1) return jsonResponse({ code: 0, data: { checked_in_today: false } });
        return jsonResponse({ error: 'Too many subrequests by single Worker invocation.' }, 500);
      }
      if (u.pathname === '/v2/billing/meter/daily-checkin') {
        return jsonResponse({ code: 0, data: { credit: 10 } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-meta',
    label: 'WB 元数据保留',
    region: 'cn',
    accessToken: futureJwt({ sub: 'wbmeta' }),
    refreshToken: 'rt',
    streak: 9,
    total: 900,
    lastState: 'new',
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-meta' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.streak, 9);
  assert.equal(data.total, 900);

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].streak, 9);
  assert.equal(list.accounts[0].total, 900);
});

test('今日已签的账号走快路径：账号锁被占用时仍然直接跳过', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  await h.seedAccount('wb', {
    id: 'wb-fast',
    label: '快路径号',
    region: 'cn',
    accessToken: futureJwt({ sub: 'fast' }),
    refreshToken: 'rt',
    lastState: 'checked',
    lastOkDate: today,
  });

  // 预先放一把未过期的账号锁：走锁的路径会返回 busy，快路径则直接 skipped
  await h.kv.put('wb:lock:acct:wb-fast', JSON.stringify({ token: 'other', exp: Date.now() + 60000 }));

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-fast' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'skipped', '今日已签的账号不应为了跳过而抢账号锁');
});

test('WorkBuddy 国际版签到：v5.12.5 请求头 + 新字段 + 余额与最早过期时间', async (t) => {
  let checked = false;
  const seen = [];
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      seen.push({ host: u.hostname, path: u.pathname, headers: request.headers });
      if (u.hostname !== 'www.workbuddy.ai') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({
          code: 0,
          data: {
            active: true,
            today_checked_in: checked,
            cumulative_days: checked ? 3 : 2,
            streak_days: checked ? 3 : 2,
            ...(checked ? { today_credit: 25 } : {}),
          },
        });
      }
      if (u.pathname === '/v2/billing/meter/daily-checkin') {
        checked = true;
        return jsonResponse({
          code: 0,
          data: { credit: 25, bonus_credit: 50, cumulative_days: 3, streak_days: 3, tomorrow_credit: 25 },
        });
      }
      if (u.pathname === '/billing/meter/get-user-resource-summary') {
        return jsonResponse({ code: 0, data: { Packages: [{ PackageCode: 'p-free', CycleRemainCapacity: 100 }] } });
      }
      if (u.pathname === '/billing/meter/get-user-resource-free-packages') {
        return jsonResponse({
          code: 0,
          data: {
            Accounts: [
              {
                ResourceId: 'r1',
                CapacityType: 1,
                CycleCapacityRemainPrecise: 80,
                DeductionEndTime: '2030-01-01T16:00:00Z',
              },
            ],
          },
        });
      }
      if (u.pathname === '/billing/meter/get-user-resource-paid-packages') {
        return jsonResponse({
          code: 0,
          data: {
            Accounts: [
              {
                ResourceId: 'r2',
                CapacityType: 4,
                SlicePeriodUsageDetails: [{ SlicePeriodCapacityRemainPrecise: 20 }],
                ExpiredTime: '2030-02-01T00:00:00Z',
              },
              // 与免费包重复的 ResourceId 应被去重，不能重复累计
              {
                ResourceId: 'r1',
                CapacityType: 1,
                CycleCapacityRemainPrecise: 80,
                DeductionEndTime: '2030-01-01T16:00:00Z',
              },
            ],
          },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const accessToken = futureJwt({ sub: 'intl-jwt' });
  await h.seedAccount('wb', {
    id: 'wb-intl-1',
    label: 'WB 国际版',
    region: 'intl',
    uid: 'uid-intl-1',
    accessToken,
    refreshToken: 'rt-intl',
    lastState: 'new',
  });

  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-intl-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 75, '基础 25 + 累签加赠 50 应合并为实际到账');
  assert.equal(data.streak, 3);
  assert.match(data.msg, /含加赠 50/);
  assert.match(data.msg, /本月累计 3 天/);
  assert.match(data.msg, /明日可领 25/);

  const statusReq = seen.find((x) => x.path === '/v2/billing/meter/checkin-activity-status');
  assert.ok(statusReq, '应调用签到状态接口');
  assert.equal(statusReq.headers.get('x-user-id'), 'uid-intl-1');
  assert.equal(statusReq.headers.get('x-domain'), 'www.workbuddy.ai');
  assert.equal(statusReq.headers.get('x-client-version'), '5.12.5');
  assert.equal(statusReq.headers.get('x-client-platform'), 'windows');
  assert.equal(statusReq.headers.get('x-client-product'), 'workbuddy-ai');
  assert.equal(statusReq.headers.get('x-product'), 'SaaS');
  assert.match(statusReq.headers.get('x-request-id') || '', /^[0-9a-f]{32}$/);
  assert.equal(statusReq.headers.get('accept-language'), 'zh');
  assert.equal(statusReq.headers.get('authorization'), 'Bearer ' + accessToken);
  assert.match(statusReq.headers.get('user-agent') || '', /^workbuddy-ai\/5\.12\.5 /);
  const claimReq = seen.find((x) => x.path === '/v2/billing/meter/daily-checkin');
  assert.equal(claimReq.headers.get('x-user-id'), 'uid-intl-1');
  const balReq = seen.find((x) => x.path === '/billing/meter/get-user-resource-summary');
  assert.ok(balReq, '应查询国际版积分余额');
  assert.equal(balReq.headers.get('x-user-id'), 'uid-intl-1');

  const list = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  const acct = list.accounts[0];
  assert.equal(acct.regionName, '国际版');
  assert.equal(acct.signedToday, true);
  assert.equal(acct.streak, 3);
  assert.equal(acct.credits, 100);
  assert.equal(acct.creditsExpiring, 80);
  assert.equal(acct.creditsExpireDate, '2030-01-02', '到期日按北京时间归属日期');

  const info = await (await h.fetch('/wb/api/info?id=wb-intl-1', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.ok, true);
  assert.equal(info.checkedToday, true);
  assert.equal(info.active, true);
  assert.equal(info.streak, 3);
  assert.equal(info.credits, 100);
  assert.equal(info.expiring, 80);
  assert.equal(info.expireDate, '2030-01-02');
});

test('WorkBuddy 国际版令牌导入：X-User-Id 刷新、令牌轮换、域名切换与去重', async (t) => {
  const refreshCalls = [];
  const statusHosts = [];
  let refreshCount = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/plugin/auth/token/refresh') {
        refreshCalls.push({ host: u.hostname, headers: request.headers, body: await request.text() });
        if ((request.headers.get('x-refresh-token') || '') === 'rt-bad') {
          return jsonResponse({ code: 401, msg: 'invalid refresh token' }, 401);
        }
        refreshCount++;
        return jsonResponse({
          code: 0,
          data: {
            accessToken: futureJwt({ sub: 'imported-sub' }),
            refreshToken: 'rt-rotated-' + refreshCount,
            domain: 'alt.workbuddy.ai',
          },
        });
      }
      if (u.hostname === 'alt.workbuddy.ai' && u.pathname === '/v2/billing/meter/checkin-activity-status') {
        statusHosts.push(u.hostname);
        return jsonResponse({
          code: 0,
          data: { active: true, today_checked_in: true, cumulative_days: 5 },
        });
      }
      if (u.hostname === 'alt.workbuddy.ai' && u.pathname.startsWith('/billing/meter/')) {
        return jsonResponse({ code: 0, data: {} });
      }
      return jsonResponse({ error: 'unmocked ' + u.hostname + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };

  const bad = await h.fetch('/wb/api/import', {
    method: 'POST',
    headers,
    body: JSON.stringify({ uid: '', refreshToken: 'rt-origin' }),
  });
  assert.equal(bad.status, 400);
  const badDomain = await h.fetch('/wb/api/import', {
    method: 'POST',
    headers,
    body: JSON.stringify({ uid: 'uid-import', refreshToken: 'rt-origin', domain: '127.0.0.1' }),
  });
  assert.equal(badDomain.status, 400, '内网地址不能作为自定义域名');
  const badToken = await h.fetch('/wb/api/import', {
    method: 'POST',
    headers,
    body: JSON.stringify({ uid: 'uid-import', refreshToken: 'rt-bad' }),
  });
  assert.equal(badToken.status, 502);

  const first = await h.fetch('/wb/api/import', {
    method: 'POST',
    headers,
    body: JSON.stringify({ uid: 'uid-import', refreshToken: 'rt-origin', label: '导入号' }),
  });
  assert.equal(first.status, 200);
  const created = await first.json();
  assert.equal(created.ok, true);
  assert.equal(created.region, 'intl');
  assert.equal(created.domain, 'alt.workbuddy.ai');
  assert.ok(created.account, '导入响应应包含账号快照');
  assert.equal(created.account.id, created.id);
  assert.equal(created.account.label, '导入号');
  assert.equal(created.account.regionName, '国际版');

  const call = refreshCalls.find((c) => c.headers.get('x-refresh-token') === 'rt-origin');
  assert.ok(call, '导入应先调用刷新接口验证令牌');
  assert.equal(call.host, 'www.workbuddy.ai');
  assert.equal(call.headers.get('x-user-id'), 'uid-import');
  assert.equal(call.headers.get('x-auth-refresh-source'), 'plugin');
  assert.equal(call.headers.get('x-client-version'), '5.12.5');
  assert.equal(call.headers.get('x-domain'), 'www.workbuddy.ai');

  const raw = await h.kv.get('wb:acct:' + created.id, 'text');
  const opened = await __test._openRecord(MASTER_KEY, INFO.wb, raw, 'acct:' + created.id);
  assert.equal(opened.uid, 'uid-import');
  assert.equal(opened.region, 'intl');
  assert.equal(opened.refreshToken, 'rt-rotated-1', '轮换后的 refreshToken 必须落盘');
  assert.equal(opened.domain, 'alt.workbuddy.ai', '刷新响应返回的域名要保存并用于后续请求');

  // 同一账号再次导入只更新原记录，不产生第二条
  const again = await h.fetch('/wb/api/import', {
    method: 'POST',
    headers,
    body: JSON.stringify({ uid: 'uid-import', refreshToken: 'rt-origin-2', label: '导入号2' }),
  });
  assert.equal(again.status, 200);
  const againData = await again.json();
  assert.equal(againData.id, created.id);
  const list0 = await (await h.fetch('/wb/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list0.accounts.length, 1);
  assert.equal(list0.accounts[0].regionName, '国际版');

  // 后续签到应使用刷新返回的新域名，并带 X-User-Id
  const run = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: created.id }),
  });
  assert.equal(run.status, 200);
  const result = await run.json();
  assert.equal(result.state, 'already');
  assert.equal(result.streak, 5);
  assert.deepEqual(statusHosts, ['alt.workbuddy.ai']);
});

test('WorkBuddy 国际版 active=false 记为无活动，不提交签到', async (t) => {
  let claimCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({ code: 0, data: { active: false, today_checked_in: false } });
      }
      if (u.pathname === '/v2/billing/meter/daily-checkin') {
        claimCalls++;
        return jsonResponse({ code: 0, data: { credit: 25 } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('wb', {
    id: 'wb-intl-inactive',
    label: 'WB 国际无活动',
    region: 'intl',
    uid: 'uid-inactive',
    accessToken: futureJwt({ sub: 'inactive' }),
    refreshToken: 'rt',
    lastState: 'new',
  });
  const res = await h.fetch('/wb/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb-intl-inactive' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'inactive');
  assert.match(data.msg, /签到活动未开启/);
  assert.equal(claimCalls, 0);
});
