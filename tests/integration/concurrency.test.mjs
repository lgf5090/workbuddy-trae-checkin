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

  const removed = await h.fetch('/doubao/api/remove', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-race' }),
  });
  assert.equal(removed.status, 200);

  const res = await run;
  assert.equal(res.status, 200);

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 0);
});
