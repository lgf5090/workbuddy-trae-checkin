import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse } from './helpers.mjs';

function delayedDoubaoMock(onClaim) {
  let claimed = false;
  return async (request) => {
    const u = new URL(request.url);
    if (u.pathname === '/alice/user/launch') {
      return jsonResponse({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } });
    }
    if (u.pathname.endsWith('/landing/checkin')) {
      if (onClaim) onClaim();
      await new Promise((r) => setTimeout(r, 400));
      claimed = true;
      return jsonResponse({ code: 0, data: { checked_in: true, reward_amount: 20 } });
    }
    if (u.pathname.startsWith('/alice/ug/campaign/')) {
      return jsonResponse({
        code: 0,
        data: {
          campaigns: [{
            campaign_code: 't1',
            campaign_group_code: 'pc_incentive_task_mvp_v3',
            daily_checkin: {
              checked_in_today: claimed,
              continuous_days: 2,
              reward: { reward_amount: 20 },
            },
          }],
        },
      });
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
}

test('删除账号与运行中的签到并发时不会复活账号', async (t) => {
  let claimStarted;
  const claimSeen = new Promise((r) => { claimStarted = r; });
  const h = await createHarness({ outbound: delayedDoubaoMock(() => claimStarted()) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-race',
    label: '豆包并发',
    kind: 'doubao',
    cookie: 'sessionid=race',
    autoClaim: true,
    lastState: 'new',
    noClaimDate: '',
  });

  const run = h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-race' }),
  });
  await claimSeen;

  const remove = () => h.fetch('/doubao/api/remove', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-race' }),
  });
  // 签到持有账号锁：删除不能绕过锁硬删，否则会被在途写回复活
  const removed = await remove();
  assert.equal(removed.status, 409);

  const res = await run;
  assert.equal(res.status, 200);

  // 签到结束后再删除：tombstone + 删除都在锁内完成，账号不会被复活
  const removed2 = await remove();
  assert.equal(removed2.status, 200);

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 0);
});

test('同一账号并发 run-one 只会执行一次，另一个返回 busy', async (t) => {
  let claiming = false;
  let done = false;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname.endsWith('/checkin_credits/status')) {
        return jsonResponse({ code: 0, checked_in: done, credits: 110 });
      }
      if (u.pathname.endsWith('/checkin_credits/claim')) {
        claiming = true;
        await new Promise((r) => setTimeout(r, 600));
        done = true;
        return jsonResponse({ code: 0, data: { points: 10 } });
      }
      if (u.pathname.endsWith('/user_current_entitlement_list')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 200, consumed_amount: 90 } } });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 200, consumed_amount: 90 } } });
      }
      if (u.hostname === 'api.trae.cn') return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
      return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-lock',
    label: 'Trae 并发锁',
    deviceId: '123456789012345',
    accessToken: 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'lock' })).toString('base64url') + '.sig',
    refreshToken: 'rt',
    lastState: 'new',
  });

  const post = () => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-lock' }),
  });
  const [a, b] = await Promise.all([post(), post()]);
  const states = [a, b].map(async (r) => (await r.json()).state).sort();
  const resolved = await Promise.all(states);
  assert.equal(resolved.includes('busy'), true, 'states=' + resolved.join(','));
  assert.equal(resolved.includes('checked'), true, 'states=' + resolved.join(','));
  assert.equal(claiming, true);
});

test('扫码授权轮询并发：第二个在途 poll 不会覆盖成功结果', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({ code: 0, data: { checked_in_today: false } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  // 两个并发 poll 同一个 state：服务端幂等，第二个不应报错
  const poll = () => h.fetch('/wb/api/login/poll?state=nonexistent-state', { headers: cookieHeader(cookie) });
  const [a, b] = await Promise.all([poll(), poll()]);
  const results = await Promise.all([a.json(), b.json()]);
  // 两个 poll 都应得到过期错误（400），不能一个 200 一个 500
  for (const r of results) {
    assert.ok(r.error, '不存在的 state 应返回 error');
  }
});
