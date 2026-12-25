import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, futureJwt, jsonResponse, MASTER_KEY, INFO } from './helpers.mjs';
import { __test } from '../../worker.js';

function qoderMock({ actionType = 'CLAIM_BENEFIT', claimBody = { status: 'CLAIMED', benefit: { amount: 100 } }, claimStatus = 200, campaignStatus = 'CLAIMABLE', rowExtra = {} } = {}) {
  return async (request) => {
    const u = new URL(request.url);
    if (u.hostname !== 'openapi.qoder.com.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    if (u.pathname === '/sash/api/v1/me/campaigns') {
      return jsonResponse({
        campaigns: [{
          campaignId: 'c1',
          actionType,
          claimStatus: campaignStatus,
          benefit: { amount: 100 },
          ...rowExtra,
        }],
      });
    }
    if (u.pathname === '/sash/api/v1/me/campaigns/c1/claim') {
      return typeof claimBody === 'string'
        ? new Response(claimBody, { status: claimStatus, headers: { 'content-type': 'text/html' } })
        : jsonResponse(claimBody, claimStatus);
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
}

async function seedQoder(h) {
  await h.seedAccount('qoder', {
    id: 'qoder-1',
    label: 'Qoder 测试号',
    region: 'cn',
    accessToken: futureJwt({ sub: 'q1' }),
    refreshToken: 'rt',
    lastState: 'new',
  });
}

test('Qoder 领取 CLAIM_BENEFIT 后标记 checked', async (t) => {
  const h = await createHarness({ outbound: qoderMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 100);

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, 100);
});

test('Qoder 只有营销卡时不能标记为今日已签', async (t) => {
  const h = await createHarness({ outbound: qoderMock({ actionType: 'VIEW_DETAILS' }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.notEqual(data.state, 'checked');

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, false);
});

test('Qoder claim 返回 200 非 JSON 时不能假成功', async (t) => {
  const h = await createHarness({ outbound: qoderMock({ claimBody: '<html>gateway</html>', claimStatus: 200 }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.notEqual(data.state, 'checked');

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, false);
});

test('Qoder claim 响应包在 data 里也能确认成功', async (t) => {
  const h = await createHarness({
    outbound: qoderMock({ claimBody: { data: { status: 'CLAIMED', benefit: { amount: 100 } } } }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 100);
});

test('Qoder 上游没返回到账额度时记「未知」而不是 +0', async (t) => {
  const h = await createHarness({
    outbound: qoderMock({ claimBody: { status: 'CLAIMED' }, rowExtra: { benefit: null } }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, null);
  assert.match(data.msg, /未返回到账额度/);

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, null, '缺字段不能写成 0');
  assert.equal(list.accounts[0].totalCredit, 0, '累计领取不能被 0 额度改动');
});

test('Qoder inspect 用和签到相同的口径判定今日已领', async (t) => {
  const h = await createHarness({ outbound: qoderMock({ campaignStatus: 'CLAIMED' }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/inspect?id=qoder-1', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.checkedToday, true);
});

test('Qoder claim 的 BLOCKED 包在 data 里仍按拦截处理', async (t) => {
  const h = await createHarness({
    outbound: qoderMock({
      claimBody: { data: { status: 'BLOCKED', failureCode: 'SAME_PERSON_ALREADY_CLAIMED' } },
    }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'blocked');

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, false);
  assert.ok(list.accounts[0].cooldownUntil > Date.now());
});

test('Qoder 未知 claimStatus 的权益行仍会尝试领取', async (t) => {
  const h = await createHarness({ outbound: qoderMock({ campaignStatus: 'READY_TO_CLAIM' }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 100);
});

test('Qoder 未知 claimStatus 的营销行不会被领取', async (t) => {
  const h = await createHarness({
    outbound: qoderMock({ actionType: 'VIEW_DETAILS', campaignStatus: 'READY_TO_CLAIM' }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.notEqual(data.state, 'checked');
});

test('Qoder 活动列表 429 记为 rate 而不是 error', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/sash/api/v1/me/campaigns') {
        return jsonResponse({ error: 'too many requests' }, 429);
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'rate', '429 不能被当成普通失败');
  assert.match(data.msg, /429/);

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.ok(list.accounts[0].cooldownUntil > Date.now(), '应写入冷却时间');
  assert.equal(list.accounts[0].failStreak, 0, '限流不计入连续失败');
  assert.equal(list.accounts[0].signedToday, false);
});

test('Qoder 领取 429 也记为 rate 并进入冷却', async (t) => {
  const h = await createHarness({
    outbound: qoderMock({ claimBody: { code: 429, msg: 'too many requests' }, claimStatus: 429 }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'rate');
  assert.match(data.msg, /429/);
  assert.equal(data.points, 0);
});

test('Qoder 营销卡已领但权益卡过期时不能标记今日已领', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/sash/api/v1/me/campaigns') {
        return jsonResponse({
          campaigns: [
            { campaignId: 'm1', actionType: 'VIEW_DETAILS', claimStatus: 'CLAIMED' },
            { campaignId: 'b1', actionType: 'CLAIM_BENEFIT', claimStatus: 'EXPIRED', benefit: { amount: 100 } },
          ],
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'wait', '不能把营销卡已领当成权益已领');
  assert.ok(data.points == null);

  const list = await (await h.fetch('/qoder/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, false);
});

test('Qoder inspect 回显上游结构时会裁掉令牌与 Cookie 字段', async (t) => {
  const h = await createHarness({
    outbound: qoderMock({ rowExtra: { accessToken: 'secret-token-value', cookie: 'sessionid=leak' } }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/inspect?id=qoder-1', { headers: cookieHeader(cookie) });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(text.includes('secret-token-value'), false);
  assert.equal(text.includes('sessionid=leak'), false);
  const data = JSON.parse(text);
  assert.equal(data.count, 1);
  assert.equal(data.campaigns[0].actionType, 'CLAIM_BENEFIT');
});

test('Qoder claim 401 时刷新令牌并重试成功，且持久化新 refreshToken', async (t) => {
  let claimCalls = 0;
  let refreshCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname !== 'openapi.qoder.com.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname === '/sash/api/v1/me/campaigns') {
        return jsonResponse({
          campaigns: [{ campaignId: 'c1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', benefit: { amount: 100 } }],
        });
      }
      if (u.pathname === '/sash/api/v1/me/campaigns/c1/claim') {
        claimCalls++;
        if (claimCalls === 1) return jsonResponse({ error: 'token expired' }, 401);
        return jsonResponse({ status: 'CLAIMED', benefit: { amount: 100 } });
      }
      if (u.pathname === '/api/v1/deviceToken/refresh') {
        refreshCalls++;
        return jsonResponse({ data: { device_token: 'new-access-token', refresh_token: 'rt-new' } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedQoder(h);

  const res = await h.fetch('/qoder/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qoder-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked', 'claim 401 后刷新令牌重试应成功');
  assert.equal(data.points, 100);
  assert.equal(claimCalls, 2, 'claim 应重试一次');
  assert.equal(refreshCalls, 1, '只刷新一次令牌');

  const raw = await h.kv.get('qoder:acct:qoder-1');
  const opened = await __test._openRecord(MASTER_KEY, INFO.qoder, raw, 'acct:qoder-1');
  assert.equal(opened.refreshToken, 'rt-new', '轮换后的 refreshToken 必须立刻回写');
  assert.equal(opened.accessToken, 'new-access-token');
});
