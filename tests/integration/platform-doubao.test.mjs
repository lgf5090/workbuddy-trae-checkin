import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse } from './helpers.mjs';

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
