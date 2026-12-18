import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHarness, cookieHeader, jsonResponse, MASTER_KEY, INFO } from './helpers.mjs';
import { __test } from '../../src/index.js';

const SMS_QUERY_KEYS = [
  'account_app_language', 'account_sdk_source', 'aid', 'is_from_ttaccountsdk',
  'language', 'passport_jssdk_type', 'passport_jssdk_version',
];
const SMS_BASE_QUERY = {
  account_app_language: 'zh-CN',
  account_sdk_source: 'web',
  aid: '497858',
  is_from_ttaccountsdk: '1',
  language: 'zh',
  passport_jssdk_type: 'lite',
  passport_jssdk_version: '5.1.4',
};
const SMS_APP_KEY = '2094abfcccefaeaffd24c622475fba10';

function smsXorMix(raw) {
  let out = '';
  for (const b of Buffer.from(String(raw), 'utf8')) out += (b ^ 0x05).toString(16).padStart(2, '0');
  return out;
}

function smsExpectedSign(bodyText) {
  const qStr = SMS_QUERY_KEYS.map((k) => k + '=' + SMS_BASE_QUERY[k]).join('&');
  const pairs = [...new URLSearchParams(bodyText).entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const bStr = pairs.map(([k, v]) => k + '=' + v).join('&');
  return createHash('sha256').update(qStr + '&' + bStr + '&app_key=' + SMS_APP_KEY).digest('hex');
}

async function assertSmsSignedRequest(request, expectedBody) {
  const u = new URL(request.url);
  assert.equal(request.method, 'POST');
  for (const k of SMS_QUERY_KEYS) assert.equal(u.searchParams.get(k), SMS_BASE_QUERY[k], k);
  assert.equal(u.searchParams.get('qs'), smsXorMix(SMS_QUERY_KEYS.join(',')));
  const bodyText = await request.text();
  assert.equal(u.searchParams.get('sign'), smsExpectedSign(bodyText), 'sign 必须覆盖 query 与 xor 后的 body');
  const got = Object.fromEntries(new URLSearchParams(bodyText).entries());
  for (const k of Object.keys(expectedBody)) assert.equal(got[k], expectedBody[k], k);
  assert.equal(request.headers.get('x-tt-passport-csrf-token'), 'csrf-sms');
  assert.match(request.headers.get('cookie') || '', /passport_csrf_token=csrf-sms/);
  assert.equal(request.headers.get('origin'), 'https://accounts.doubao.com');
  assert.match(request.headers.get('content-type') || '', /application\/x-www-form-urlencoded/);
}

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
      // group 为空模拟「当前账号没有每日签到任务」
      if (!group) return jsonResponse({ code: 0, data: { tasks: [] } });
      return jsonResponse({
        code: 0,
        data: {
          tasks: [{
            campaign_code: 'daily_signin',
            campaign_group_code: group,
            task_kind: 'daily_signin',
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
  assert.equal(seenVersion, '2.36.10', '应使用当前 UPSTREAM_VERSIONS，而不是账号旧值');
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

test('豆包工作按桌面端 2.36.10 参数直查 v3/detail，不依赖 launch', async (t) => {
  const seen = { launch: 0, detailUrl: null, detailUa: '', body: null };
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname !== 'www.doubao.com') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname === '/alice/user/launch') {
        seen.launch++;
        return jsonResponse({ code: 710010702, msg: '系统错误' });
      }
      if (u.pathname === '/alice/ug/campaign/v3/detail/') {
        seen.detailUrl = u;
        seen.detailUa = request.headers.get('user-agent') || '';
        seen.body = await request.json();
        return jsonResponse({
          code: 0,
          data: {
            tasks: [{
              campaign_code: 'daily_signin',
              campaign_group_code: 'pc_incentive_task_mvp_v3',
              task_kind: 'daily_signin',
              task_status: 3,
              daily_checkin: {
                checked_in_today: true,
                continuous_days: 2,
                last_checkin_date: '2026-12-17',
                reward: { reward_amount: 200, reward_type: 'quota_grant' },
              },
            }],
            progress: { total_amount: 3850 },
          },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-work',
    label: '豆包工作测试号',
    kind: 'work',
    cookie: 'sessionid=work-session-id',
    autoClaim: true,
    lastState: 'new',
    noClaimDate: '',
  });

  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-work' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'already');
  assert.match(data.msg, /今日已签/);

  assert.equal(seen.launch, 0, 'v3/detail 可用时不应再依赖 /alice/user/launch');
  const q = seen.detailUrl.searchParams;
  assert.equal(q.get('aid'), '582478');
  assert.equal(q.get('real_aid'), '582478');
  assert.equal(q.get('version_code'), '20800');
  assert.equal(q.get('pc_version'), '2.36.10');
  assert.equal(q.get('doubao_pc_version'), '2.36.10');
  assert.equal(q.get('runtime_version'), '3.46.3');
  assert.equal(q.get('chromium_version'), '147.0.7727.149');
  assert.equal(q.get('channel'), 'win');
  assert.equal(q.get('device_platform'), 'web');
  assert.equal(q.get('doubao_device_platform'), 'desktop');
  assert.equal(q.get('web_platform'), 'desktop');
  assert.equal(q.get('samantha_web'), '1');
  assert.equal(q.get('use-olympus-account'), '1');
  assert.equal(q.get('region'), 'CN');
  assert.equal(q.get('sys_region'), 'CN');
  assert.match(q.get('device_id') || '', /^\d{16}$/);
  assert.equal(q.get('fp'), 'verify_' + q.get('device_id'));
  assert.match(seen.detailUa, /SamanthaDoubao\/2\.36\.10/);
  assert.equal(seen.body.campaign_group_code, 'pc_incentive_task_mvp_v3');

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].kind, 'work');
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastStreak, 2);
});

test('豆包 710010702 回读确认后标记待开放，节流后可重试而不是锁死整天', async (t) => {
  let claimCalls = 0;
  let detailCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/alice/ug/campaign/v3/detail/') {
        detailCalls++;
        return jsonResponse({
          code: 0,
          data: {
            tasks: [{
              campaign_code: 'daily_signin',
              campaign_group_code: 'pc_incentive_task_mvp_v3',
              task_kind: 'daily_signin',
              task_status: 1,
              daily_checkin: {
                checked_in_today: false,
                continuous_days: 0,
                reward: { reward_amount: 200 },
              },
            }],
          },
        });
      }
      if (u.pathname.endsWith('/landing/checkin')) {
        claimCalls++;
        return jsonResponse({ code: 710010702, msg: '系统错误' });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await h.seedAccount('doubao', {
    id: 'doubao-retry',
    label: '豆包待开放',
    kind: 'work',
    cookie: 'sessionid=retry-session-id',
    autoClaim: true,
    lastState: 'new',
    noClaimDate: '',
  });
  const runOne = () => h.fetch('/doubao/api/run-one', { method: 'POST', headers, body: JSON.stringify({ id: 'doubao-retry' }) });

  let data = await (await runOne()).json();
  assert.equal(data.state, 'official');
  assert.match(data.msg, /710010702/);
  const saved = await readDoubaoAccount(h, 'doubao-retry');
  assert.equal(saved.noClaimDate, '', '710010702 不能把整天锁死');
  assert.ok(saved.lastAttemptAt > 0);
  assert.equal(claimCalls, 1);

  // 10 分钟节流内不重复打上游
  const d0 = detailCalls;
  const c0 = claimCalls;
  data = await (await runOne()).json();
  assert.equal(data.state, 'official');
  assert.equal(detailCalls, d0);
  assert.equal(claimCalls, c0);

  // 超过节流后允许再次尝试
  await h.seedAccount('doubao', { ...saved, lastAttemptAt: Date.now() - 11 * 60 * 1000 });
  data = await (await runOne()).json();
  assert.equal(data.state, 'official');
  assert.equal(claimCalls, c0 + 1);
});

test('豆包返回 710010702 但详情回读到已签到，记为已签', async (t) => {
  let detailCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/alice/ug/campaign/v3/detail/') {
        detailCalls++;
        const checked = detailCalls > 1;
        return jsonResponse({
          code: 0,
          data: {
            tasks: [{
              campaign_code: 'daily_signin',
              campaign_group_code: 'pc_incentive_task_mvp_v3',
              task_kind: 'daily_signin',
              task_status: checked ? 3 : 1,
              daily_checkin: { checked_in_today: checked, continuous_days: 3, reward: { reward_amount: 200 } },
            }],
          },
        });
      }
      if (u.pathname.endsWith('/landing/checkin')) return jsonResponse({ code: 710010702, msg: '系统错误' });
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-landed',
    label: '豆包风控回读',
    kind: 'doubao',
    cookie: 'sessionid=landed-session-id',
    autoClaim: true,
    lastState: 'new',
    noClaimDate: '',
  });
  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-landed' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'already');
  assert.match(data.msg, /连续 3 天/);
  const saved = await readDoubaoAccount(h, 'doubao-landed');
  assert.equal(saved.lastOkDate, new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10));
  assert.equal(saved.noClaimDate, '');
});

test('豆包扫码登录：暖会话、CSRF、出码、轮询、确认跳转收集 Cookie 并保存账号', async (t) => {
  const calls = [];
  let pollCount = 0;
  const jsonWith = (data, headers = {}, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
  const redirectWith = (location, cookies = []) =>
    new Response(null, {
      status: 302,
      headers: { location, ...(cookies.length ? { 'set-cookie': cookies.join(', ') } : {}) },
    });

  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      const cookie = request.headers.get('cookie') || '';
      calls.push({ path: u.pathname, u, cookie, headers: request.headers });
      if (u.hostname !== 'www.doubao.com') return jsonWith({ error: 'unexpected host' }, {}, 502);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 302, headers: { location: '/chat/', 'set-cookie': 'ttwid=tt-1; Path=/' } });
      }
      if (u.pathname === '/chat/') return new Response('<html></html>', { status: 200 });
      if (u.pathname === '/passport/safe/csrf_token/') {
        return jsonWith({ data: { passport_csrf_token: 'csrf-2' } });
      }
      if (u.pathname === '/passport/web/get_qrcode/') {
        assert.equal(u.searchParams.get('aid'), '497858');
        assert.equal(u.searchParams.get('next'), 'https://www.doubao.com');
        assert.equal(request.headers.get('x-tt-passport-csrf-token'), 'csrf-2');
        assert.match(cookie, /ttwid=tt-1/);
        return jsonWith({ data: { token: 'qr-token-1', qrcode: 'iVBORw0KGgo=' } });
      }
      if (u.pathname === '/passport/web/check_qrconnect/') {
        pollCount++;
        assert.equal(u.searchParams.get('token'), 'qr-token-1');
        assert.equal(u.searchParams.get('aid'), '497858');
        assert.equal(request.headers.get('x-tt-passport-csrf-token'), 'csrf-2');
        assert.match(cookie, /ttwid=tt-1/);
        if (pollCount === 1) return jsonWith({ data: { status: 'new' } });
        if (pollCount === 2) return jsonWith({ data: { status: 'scanning' } });
        return jsonWith({
          data: {
            status: 'confirmed',
            redirect_url: 'https://www.doubao.com/passport/redirect/1',
          },
        });
      }
      if (u.pathname === '/passport/redirect/1') {
        return redirectWith('/passport/redirect/2', ['sessionid=sid-qr-login; Path=/', 'sid_tt=sid-tt-1; Path=/']);
      }
      if (u.pathname === '/passport/redirect/2') {
        return redirectWith('https://www.doubao.com/passport/redirect/3', ['sessionid_ss=sid-ss-qr; Path=/']);
      }
      if (u.pathname === '/passport/redirect/3') {
        return new Response('<html></html>', { status: 200, headers: { 'set-cookie': 'odin_tt=odin-1; Path=/' } });
      }
      if (u.pathname === '/alice/ug/campaign/v3/detail/') {
        return jsonWith({
          code: 0,
          data: {
            tasks: [{
              campaign_code: 'daily_signin',
              campaign_group_code: 'pc_incentive_task_mvp_v3',
              task_kind: 'daily_signin',
              task_status: 1,
              daily_checkin: { checked_in_today: false, continuous_days: 0, reward: { reward_amount: 200 } },
            }],
          },
        });
      }
      return jsonWith({ error: 'unmocked ' + u.pathname }, {}, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie: session } = await h.login();
  const headers = { ...cookieHeader(session), 'content-type': 'application/json' };

  const startRes = await h.fetch('/doubao/api/login/qr/start', {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: 'work', label: '扫码测试号', autoClaim: false }),
  });
  assert.equal(startRes.status, 200);
  const start = await startRes.json();
  assert.equal(start.ok, true);
  assert.match(start.nonce, /^[0-9a-f]+$/);
  assert.equal(start.qrImage, 'data:image/png;base64,iVBORw0KGgo=');
  assert.match(start.message, /扫码/);

  const poll = () => h.fetch('/doubao/api/login/qr/poll?nonce=' + encodeURIComponent(start.nonce), {
    headers: cookieHeader(session),
  });
  assert.equal((await (await poll()).json()).status, 'waiting');
  const scanned = await (await poll()).json();
  assert.equal(scanned.status, 'scanned');
  assert.match(scanned.message, /已扫码/);

  const done = await (await poll()).json();
  assert.equal(done.status, 'ok');
  assert.equal(done.label, '扫码测试号');
  assert.equal(done.kind, 'work');
  assert.equal(done.account.kind, 'work');
  assert.equal(done.account.label, '扫码测试号');
  assert.ok(done.id);
  assert.equal(await h.kv.get('doubao:login:qr:' + start.nonce), null, '确认完成后应删除登录会话');

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(session) })).json();
  assert.equal(list.count, 1);
  assert.equal(list.accounts[0].kind, 'work');
  const savedRaw = await h.kv.get('doubao:acct:' + done.id, 'text');
  const saved = await __test._openRecord(MASTER_KEY, INFO.doubao, savedRaw, 'acct:' + done.id);
  assert.match(saved.cookie, /sessionid=sid-qr-login/);
  assert.match(saved.cookie, /sessionid_ss=sid-ss-qr/);
  assert.match(saved.cookie, /odin_tt=odin-1/);
  assert.match(saved.cookie, /ttwid=tt-1/);

  // 幂等：会话已消费后再次轮询返回同一快照
  const again = await (await poll()).json();
  assert.equal(again.status, 'ok');
  assert.equal(again.id, done.id);
  assert.deepEqual(again.account, done.account);

  assert.ok(calls.some((c) => c.path === '/passport/web/get_qrcode/'));
  assert.equal(pollCount, 3);
});

test('豆包扫码登录：已取消/过期返回 expired，缺 CSRF 时出码失败', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/') return new Response('<html></html>', { status: 200 });
      if (u.pathname === '/passport/safe/csrf_token/') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{}', { status: 200 });
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const startRes = await h.fetch('/doubao/api/login/qr/start', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'doubao' }),
  });
  assert.equal(startRes.status, 502);
  const startErr = await startRes.json();
  assert.match(startErr.error, /CSRF/);

  // 另一套 mock：正常出码但轮询返回 canceled
  const h2 = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/') return new Response('<html></html>', { status: 200, headers: { 'set-cookie': 'passport_csrf_token=csrf-x; Path=/' } });
      if (u.pathname === '/passport/web/get_qrcode/') {
        return new Response(JSON.stringify({ data: { token: 'tok-cancel', qrcode: 'AAA' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (u.pathname === '/passport/web/check_qrconnect/') {
        return new Response(JSON.stringify({ data: { status: 'canceled' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    },
  });
  t.after(() => h2.dispose());
  const { cookie: c2 } = await h2.login();
  const headers2 = { ...cookieHeader(c2), 'content-type': 'application/json' };
  const s2 = await (await h2.fetch('/doubao/api/login/qr/start', {
    method: 'POST', headers: headers2, body: JSON.stringify({ kind: 'doubao' }),
  })).json();
  assert.equal(s2.ok, true);
  assert.equal(s2.qrImage, 'data:image/png;base64,AAA');
  const p1 = await (await h2.fetch('/doubao/api/login/qr/poll?nonce=' + encodeURIComponent(s2.nonce), {
    headers: cookieHeader(c2),
  })).json();
  assert.equal(p1.status, 'canceled');
  assert.match(p1.error, /取消|过期/);
  const p2 = await (await h2.fetch('/doubao/api/login/qr/poll?nonce=' + encodeURIComponent(s2.nonce), {
    headers: cookieHeader(c2),
  })).json();
  assert.equal(p2.status, 'expired');
});

test('豆包短信登录：取 CSRF、签名发码、验证码登录、跟随跳转收集 Cookie 并保存账号', async (t) => {
  const calls = [];
  const jsonWith = (data, headers = {}, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      calls.push({ host: u.hostname, path: u.pathname, method: request.method });
      if (u.hostname === 'accounts.doubao.com') {
        if (u.pathname === '/passport/safe/csrf_token/') {
          assert.equal(u.searchParams.get('aid'), '497858');
          assert.equal(u.searchParams.get('account_sdk_source'), 'web');
          return jsonWith({ data: { passport_csrf_token: 'csrf-sms' }, message: 'success' }, {
            'set-cookie': 'passport_csrf_token=csrf-sms; Path=/',
          });
        }
        if (u.pathname === '/passport/web/send_code/') {
          await assertSmsSignedRequest(request, {
            fixed_mix_mode: '1',
            is6Digits: '1',
            mix_mode: '1',
            mobile: smsXorMix('+86 13800138000'),
            type: smsXorMix('24'),
          });
          return jsonWith({ data: { error_code: 0, retry_time: 75 }, message: 'success' });
        }
        if (u.pathname === '/passport/web/sms_login/') {
          await assertSmsSignedRequest(request, {
            code: smsXorMix('123456'),
            fixed_mix_mode: '1',
            login_only: 'false',
            mix_mode: '1',
            mobile: smsXorMix('+86 13800138000'),
          });
          return jsonWith({
            data: { error_code: 0, redirect_url: 'https://www.doubao.com/passport/sms-redirect/1' },
            message: 'success',
          });
        }
      }
      if (u.hostname === 'www.doubao.com') {
        if (u.pathname === '/passport/sms-redirect/1') {
          return new Response(null, {
            status: 302,
            headers: { location: '/passport/sms-redirect/2', 'set-cookie': 'sessionid=sid-sms-login; Path=/' },
          });
        }
        if (u.pathname === '/passport/sms-redirect/2') {
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://www.doubao.com/passport/sms-redirect/3',
              'set-cookie': 'sessionid_ss=sid-ss-sms; Path=/',
            },
          });
        }
        if (u.pathname === '/passport/sms-redirect/3') {
          return new Response('<html></html>', {
            status: 200,
            headers: { 'set-cookie': 'odin_tt=odin-sms; Path=/' },
          });
        }
        if (u.pathname === '/alice/ug/campaign/v3/detail/') {
          return jsonWith({
            code: 0,
            data: {
              tasks: [{
                campaign_code: 'daily_signin',
                campaign_group_code: 'pc_incentive_task_mvp_v3',
                task_kind: 'daily_signin',
                task_status: 1,
                daily_checkin: { checked_in_today: false, continuous_days: 0, reward: { reward_amount: 200 } },
              }],
            },
          });
        }
      }
      return jsonWith({ error: 'unmocked ' + u.hostname + u.pathname }, {}, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie: session } = await h.login();
  const headers = { ...cookieHeader(session), 'content-type': 'application/json' };

  const sendRes = await h.fetch('/doubao/api/login/sms/send', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mobile: '13800138000', kind: 'work', label: '短信测试号', autoClaim: false }),
  });
  assert.equal(sendRes.status, 200);
  const sent = await sendRes.json();
  assert.equal(sent.ok, true);
  assert.match(sent.nonce, /^[0-9a-f]+$/);
  assert.equal(sent.retryAfter, 75);
  assert.equal(sent.mobileMasked, '138****8000');
  assert.equal(sent.expiresIn, 600);
  assert.match(sent.message, /验证码/);
  assert.ok(await h.kv.get('doubao:login:sms:' + sent.nonce), '发送后应保存短信会话');

  const verifyRes = await h.fetch('/doubao/api/login/sms/verify', {
    method: 'POST',
    headers,
    body: JSON.stringify({ nonce: sent.nonce, code: '123456' }),
  });
  assert.equal(verifyRes.status, 200);
  const done = await verifyRes.json();
  assert.equal(done.ok, true);
  assert.equal(done.label, '短信测试号');
  assert.equal(done.kind, 'work');
  assert.equal(done.account.kind, 'work');
  assert.equal(done.account.label, '短信测试号');
  assert.ok(done.id);
  assert.equal(await h.kv.get('doubao:login:sms:' + sent.nonce), null, '登录完成后应删除短信会话');

  const list = await (await h.fetch('/doubao/api/list', { headers: cookieHeader(session) })).json();
  assert.equal(list.count, 1);
  assert.equal(list.accounts[0].kind, 'work');
  const savedRaw = await h.kv.get('doubao:acct:' + done.id, 'text');
  const saved = await __test._openRecord(MASTER_KEY, INFO.doubao, savedRaw, 'acct:' + done.id);
  assert.match(saved.cookie, /sessionid=sid-sms-login/);
  assert.match(saved.cookie, /sessionid_ss=sid-ss-sms/);
  assert.match(saved.cookie, /odin_tt=odin-sms/);
  assert.match(saved.cookie, /passport_csrf_token=csrf-sms/);
  assert.ok(calls.some((c) => c.path === '/passport/web/send_code/'));
  assert.ok(calls.some((c) => c.path === '/passport/web/sms_login/'));
});

test('豆包短信登录：风控错误映射为改用扫码，验证码错误保留会话可重试', async (t) => {
  let mode = 'risk';
  const jsonWith = (data, headers = {}, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'accounts.doubao.com') {
        if (u.pathname === '/passport/safe/csrf_token/') {
          return jsonWith({ data: { passport_csrf_token: 'csrf-sms' }, message: 'success' }, {
            'set-cookie': 'passport_csrf_token=csrf-sms; Path=/',
          });
        }
        if (u.pathname === '/passport/web/send_code/') {
          if (mode === 'risk') return jsonWith({ data: { error_code: 1104, captcha: 'slide' }, message: 'error' });
          if (mode === 'zero') return jsonWith({ data: { error_code: 2156 }, message: 'error' });
          if (mode === 'multi') return jsonWith({ data: { error_code: 1454 }, message: 'error' });
          return jsonWith({ data: { error_code: 0, retry_time: 60 }, message: 'success' });
        }
        if (u.pathname === '/passport/web/sms_login/') {
          if (mode === 'badcode') return jsonWith({ data: { error_code: 1203 }, message: 'error' });
          return jsonWith({
            data: { error_code: 0, redirect_url: 'https://www.doubao.com/passport/sms-ok' },
            message: 'success',
          });
        }
      }
      if (u.hostname === 'www.doubao.com') {
        if (u.pathname === '/passport/sms-ok') {
          return new Response('<html></html>', {
            status: 200,
            headers: { 'set-cookie': 'sessionid=sid-retry; Path=/' },
          });
        }
        if (u.pathname === '/alice/ug/campaign/v3/detail/') {
          return jsonWith({
            code: 0,
            data: {
              tasks: [{
                campaign_code: 'daily_signin',
                campaign_group_code: 'pc_incentive_task_mvp_v3',
                task_kind: 'daily_signin',
                task_status: 1,
                daily_checkin: { checked_in_today: false, continuous_days: 0, reward: { reward_amount: 200 } },
              }],
            },
          });
        }
      }
      return jsonWith({ error: 'unmocked ' + u.hostname + u.pathname }, {}, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie: session } = await h.login();
  const headers = { ...cookieHeader(session), 'content-type': 'application/json' };
  const send = (mobile = '13800138000') => h.fetch('/doubao/api/login/sms/send', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mobile, kind: 'doubao', label: '', autoClaim: false }),
  });

  let r = await send('12345');
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /手机号/);

  mode = 'risk';
  r = await send();
  assert.equal(r.status, 400);
  let body = await r.json();
  assert.equal(body.code, 'SMS_RISK');
  assert.match(body.error, /扫码/);

  mode = 'zero';
  r = await send();
  assert.equal(r.status, 400);
  body = await r.json();
  assert.equal(body.code, 'SMS_RISK');
  assert.match(body.error, /2156/);

  mode = 'multi';
  r = await send();
  assert.equal(r.status, 400);
  body = await r.json();
  assert.equal(body.code, 'SMS_MULTI_ACCOUNT');
  assert.match(body.error, /扫码/);

  mode = 'ok';
  r = await send();
  assert.equal(r.status, 200);
  const sent = await r.json();
  assert.equal(sent.retryAfter, 60);
  assert.equal(sent.mobileMasked, '138****8000');

  mode = 'badcode';
  r = await h.fetch('/doubao/api/login/sms/verify', {
    method: 'POST', headers, body: JSON.stringify({ nonce: sent.nonce, code: '000000' }),
  });
  assert.equal(r.status, 400);
  body = await r.json();
  assert.equal(body.code, 'SMS_CODE_INVALID');
  assert.match(body.error, /验证码错误或已过期/);
  assert.ok(await h.kv.get('doubao:login:sms:' + sent.nonce), '验证码错误后会话应保留，允许同一 nonce 重试');

  mode = 'loginok';
  r = await h.fetch('/doubao/api/login/sms/verify', {
    method: 'POST', headers, body: JSON.stringify({ nonce: sent.nonce, code: '123456' }),
  });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(await h.kv.get('doubao:login:sms:' + sent.nonce), null);

  r = await h.fetch('/doubao/api/login/sms/verify', {
    method: 'POST', headers, body: JSON.stringify({ nonce: sent.nonce, code: '123456' }),
  });
  assert.equal(r.status, 400);
  body = await r.json();
  assert.equal(body.code, 'SMS_SESSION_EXPIRED');

  r = await h.fetch('/doubao/api/login/sms/verify', {
    method: 'POST', headers, body: JSON.stringify({ nonce: sent.nonce, code: 'abc' }),
  });
  assert.equal(r.status, 400);
});

test('豆包幂等领取命中记为已签，不重复累计到账', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/alice/ug/campaign/v3/detail/') {
        return jsonResponse({
          code: 0,
          data: {
            tasks: [{
              campaign_code: 'daily_signin',
              campaign_group_code: 'pc_incentive_task_mvp_v3',
              task_kind: 'daily_signin',
              task_status: 1,
              daily_checkin: { checked_in_today: false, continuous_days: 0, reward: { reward_amount: 200 } },
            }],
          },
        });
      }
      if (u.pathname.endsWith('/landing/checkin')) {
        return jsonResponse({
          code: 0,
          data: {
            checked_in: true,
            checkin_date: '2026-12-17',
            continuous_days: 2,
            idempotent: true,
            reward_amount: 200,
            reward_code: 'quota_grant',
            reward_status: 3,
          },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('doubao', {
    id: 'doubao-idem',
    label: '豆包幂等',
    kind: 'doubao',
    cookie: 'sessionid=idem-session-id',
    autoClaim: true,
    totalCredit: 600,
    totalSigned: 5,
    lastState: 'new',
    noClaimDate: '',
  });
  const res = await h.fetch('/doubao/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'doubao-idem' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'already');
  assert.match(data.msg, /幂等命中/);
  assert.equal(data.points, 0);
  const saved = await readDoubaoAccount(h, 'doubao-idem');
  assert.equal(saved.totalCredit, 600, '幂等命中不能重复累计额度');
  assert.equal(saved.totalSigned, 5);
  assert.equal(saved.lastOkDate, new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10));
});
