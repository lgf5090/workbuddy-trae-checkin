import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createHarness,
  cookieHeader,
  jsonResponse,
  MASTER_KEY,
  INFO,
} from './helpers.mjs';
import { __test } from '../../src/index.js';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function readAccount(h, id) {
  const raw = await h.kv.get('mm:acct:' + id, 'text');
  return raw ? __test._openRecord(MASTER_KEY, INFO.mm, raw, 'acct:' + id) : null;
}

test('MiniMax 设备码授权：PKCE、令牌写入与幂等轮询', async (t) => {
  const calls = [];
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      const text = await request.text();
      calls.push({ host: u.hostname, path: u.pathname, method: request.method, headers: request.headers, body: text });
      if (u.hostname === 'account.minimax.cn' && u.pathname === '/oauth2/device/code') {
        return jsonResponse({
          device_code: 'dc-1',
          user_code: 'ABCD-EFGH',
          verification_uri_complete: 'https://account.minimax.cn/device/verify?user_code=ABCD-EFGH',
          interval: 5,
          expires_in: 600,
        });
      }
      if (u.hostname === 'account.minimax.cn' && u.pathname === '/oauth2/token') {
        return jsonResponse({
          access_token: 'mmoat_token_1',
          refresh_token: 'mmrt_1',
          token_type: 'bearer',
          expires_in: 3600,
          scope: 'agent.default',
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.hostname + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };

  const bad = await h.fetch('/mm/api/login/start', {
    method: 'POST', headers, body: JSON.stringify({ region: 'mars' }),
  });
  assert.equal(bad.status, 400);

  const started = await h.fetch('/mm/api/login/start', {
    method: 'POST', headers, body: JSON.stringify({ region: 'cn' }),
  });
  assert.equal(started.status, 200);
  const startData = await started.json();
  assert.equal(startData.ok, true);
  assert.equal(startData.region, 'cn');
  assert.equal(startData.userCode, 'ABCD-EFGH');
  assert.match(startData.authUrl, /user_code=ABCD-EFGH/);
  assert.ok(startData.nonce);

  const deviceReq = calls.find((c) => c.path === '/oauth2/device/code');
  const form = new URLSearchParams(deviceReq.body);
  assert.equal(form.get('client_id'), 'mcode-public');
  assert.equal(form.get('scope'), 'agent.default');
  assert.equal(form.get('audience'), 'agent-backend');
  assert.equal(form.get('code_challenge_method'), 'S256');
  assert.ok(form.get('code_challenge'));

  const poll = () => h.fetch('/mm/api/login/poll?nonce=' + encodeURIComponent(startData.nonce), {
    headers: cookieHeader(cookie),
  });
  const firstRes = await poll();
  assert.equal(firstRes.status, 200);
  const first = await firstRes.json();
  assert.equal(first.status, 'ok');
  assert.equal(first.region, 'cn');
  assert.ok(first.account, '轮询成功响应应包含账号快照');
  assert.equal(first.account.id, first.id);
  assert.equal(first.account.regionName, '国内版');
  assert.equal(first.account.lastState, 'new');

  const tokenReq = calls.find((c) => c.path === '/oauth2/token');
  const tokenForm = new URLSearchParams(tokenReq.body);
  assert.equal(tokenForm.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
  assert.equal(tokenForm.get('device_code'), 'dc-1');
  assert.equal(tokenForm.get('client_id'), 'mcode-public');
  const verifier = tokenForm.get('code_verifier');
  assert.ok(verifier);
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  assert.equal(challenge, form.get('code_challenge'), 'code_verifier 必须与下发设备码时的 challenge 匹配');

  const saved = await readAccount(h, first.id);
  assert.equal(saved.accessToken, 'mmoat_token_1');
  assert.equal(saved.refreshToken, 'mmrt_1');
  assert.equal(saved.region, 'cn');
  assert.ok(saved.expiresAtMs > Date.now());

  const list = await (await h.fetch('/mm/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.count, 1);
  assert.equal(list.accounts[0].regionName, '国内版');
  assert.equal('accessToken' in list.accounts[0], false);
  assert.equal('refreshToken' in list.accounts[0], false);

  // 幂等：会话已消费后再次轮询仍返回同一份结果与账号快照
  const again = await (await poll()).json();
  assert.equal(again.status, 'ok');
  assert.equal(again.id, first.id);
  assert.deepEqual(again.account, first.account);
});

test('MiniMax 签到：MD5 签名请求、状态解析、领取与连签回写', async (t) => {
  let claimed = false;
  const calls = [];
  const h = await createHarness({
    bindings: { MINIMAX_DESKTOP_VERSION: '9.9.9' },
    outbound: async (request) => {
      const u = new URL(request.url);
      const text = await request.text();
      calls.push({ host: u.hostname, url: u, method: request.method, headers: request.headers, body: text });
      if (u.hostname !== 'agent.minimax.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname === '/minimax-cloud/api/v1/signin/status') {
        const days = claimed
          ? [
              { day_no: 1, is_today: false, status: 3, points: 400 },
              { day_no: 2, is_today: true, status: 3, points: 400, bonus_points: 0 },
            ]
          : [
              { day_no: 1, is_today: false, status: 3, points: 400 },
              { day_no: 2, is_today: true, status: 2, points: 400, bonus_points: 0 },
            ];
        return jsonResponse({ base_resp: { status_code: 0 }, data: { days } });
      }
      if (u.pathname === '/minimax-cloud/api/v1/signin/claim') {
        claimed = true;
        return jsonResponse({
          base_resp: { status_code: 0 },
          data: {
            claim_result: 1,
            day_no: 2,
            points: 400,
            bonus_points: 0,
            panel: {
              days: [
                { day_no: 1, is_today: false, status: 3, points: 400 },
                { day_no: 2, is_today: true, status: 3, points: 400, bonus_points: 0 },
              ],
            },
          },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('mm', {
    id: 'mm-1',
    label: 'MM 测试号',
    region: 'cn',
    accessToken: 'mmoat_access',
    refreshToken: 'mmrt_refresh',
    expiresAtMs: Date.now() + 3600e3,
    subject: 'uid-123',
    totalCredit: 0,
    totalSigned: 0,
    lastState: 'new',
  });

  const res = await h.fetch('/mm/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'mm-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 400);
  assert.equal(data.streak, 2);
  assert.match(data.msg, /签到成功，\+400 积分（第 2 天）/);

  const statusCall = calls.find((c) => c.url.pathname === '/minimax-cloud/api/v1/signin/status');
  assert.ok(statusCall, '应调用状态接口');
  const q = statusCall.url.searchParams;
  assert.equal(q.get('timezone_id'), 'Asia/Shanghai');
  assert.equal(q.get('device_platform'), 'web');
  assert.equal(q.get('biz_id'), '3');
  assert.equal(q.get('app_id'), '3001');
  assert.equal(q.get('version_code'), '22201');
  assert.equal(q.get('desktop_version'), '9.9.9');
  assert.equal(q.get('user_id'), 'uid-123');
  assert.equal(q.get('client'), 'mcode');
  assert.equal(statusCall.headers.get('authorization'), 'Bearer mmoat_access');
  assert.equal(statusCall.headers.get('user-agent'), 'MiniMaxCode');
  const ts = Number(statusCall.headers.get('x-timestamp'));
  assert.ok(Math.abs(ts - Math.floor(Date.now() / 1000)) < 30);
  assert.equal(
    statusCall.headers.get('x-signature'),
    __test.md5Hex(String(ts) + 'I*7Cf%WZ#S&%1RlZJ&C2'),
    'GET 请求 body 为空串参与签名'
  );
  const unix = q.get('unix');
  assert.equal(
    statusCall.headers.get('yy'),
    __test.md5Hex(encodeURIComponent(statusCall.url.pathname + statusCall.url.search) + '_' + '{}' + __test.md5Hex(unix) + 'ooui')
  );

  const claimCall = calls.find((c) => c.url.pathname === '/minimax-cloud/api/v1/signin/claim');
  assert.ok(claimCall, '应提交领取请求');
  assert.equal(claimCall.method, 'POST');
  assert.equal(claimCall.body, '{}');
  const claimTs = Number(claimCall.headers.get('x-timestamp'));
  assert.equal(
    claimCall.headers.get('x-signature'),
    __test.md5Hex(String(claimTs) + 'I*7Cf%WZ#S&%1RlZJ&C2{}'),
    'POST body 参与签名'
  );

  const list = await (await h.fetch('/mm/api/list', { headers: cookieHeader(cookie) })).json();
  const acct = list.accounts[0];
  assert.equal(acct.signedToday, true);
  assert.equal(acct.lastCredit, 400);
  assert.equal(acct.totalCredit, 400);
  assert.equal(acct.streak, 2);
  assert.equal(acct.dayNo, 2);
  assert.equal(acct.regionName, '国内版');
  assert.ok(acct.tokenExpiresAt > Math.floor(Date.now() / 1000));

  const info = await (await h.fetch('/mm/api/info?id=mm-1', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.ok, true);
  assert.equal(info.checkedToday, true);
  assert.equal(info.streak, 2);
  assert.equal(info.todayCredit, 400);

  const version = await (await h.fetch('/api/version', { headers: cookieHeader(cookie) })).json();
  assert.equal(version.upstream.minimax.desktop, '9.9.9');
});

test('MiniMax 401 自动刷新令牌重试，并保存轮换后的新令牌', async (t) => {
  const refreshForms = [];
  const statusAuth = [];
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'account.minimax.io' && u.pathname === '/oauth2/token') {
        refreshForms.push(new URLSearchParams(await request.text()));
        return jsonResponse({
          access_token: 'new-access',
          refresh_token: 'new-rt',
          token_type: 'bearer',
          expires_in: 3600,
          scope: 'agent.default',
        });
      }
      if (u.hostname === 'agent.minimax.io' && u.pathname === '/minimax-cloud/api/v1/signin/status') {
        const auth = request.headers.get('authorization') || '';
        statusAuth.push(auth);
        if (auth === 'Bearer old-access') return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
        if (auth !== 'Bearer new-access') return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
        return jsonResponse({
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 1, is_today: true, status: 3, points: 400 }] },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.hostname + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('mm', {
    id: 'mm-intl',
    label: 'MM Intl',
    region: 'intl',
    accessToken: 'old-access',
    refreshToken: 'old-rt',
    expiresAtMs: Date.now() + 3600e3,
    subject: 'uid-intl',
    totalCredit: 0,
    lastState: 'new',
  });

  const res = await h.fetch('/mm/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'mm-intl' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'already');
  assert.equal(data.points, 0);
  assert.match(data.msg, /今日已签到/);

  assert.equal(refreshForms.length, 1);
  assert.equal(refreshForms[0].get('grant_type'), 'refresh_token');
  assert.equal(refreshForms[0].get('refresh_token'), 'old-rt');
  assert.equal(refreshForms[0].get('client_id'), 'mcode-public');
  assert.equal(refreshForms[0].get('scope'), 'agent.default');
  assert.equal(refreshForms[0].get('audience'), 'agent-backend');
  assert.deepEqual(statusAuth, ['Bearer old-access', 'Bearer new-access']);

  const saved = await readAccount(h, 'mm-intl');
  assert.equal(saved.accessToken, 'new-access');
  assert.equal(saved.refreshToken, 'new-rt');
  assert.equal(saved.region, 'intl');
});

test('MiniMax 刷新令牌失效记为 token_dead；签名被拒时精简请求兜底与未开放状态', async (t) => {
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/oauth2/token') {
        return jsonResponse({ error: 'invalid_grant', error_description: 'refresh token expired' }, 400);
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await h.seedAccount('mm', {
    id: 'mm-dead',
    label: 'MM dead',
    region: 'cn',
    accessToken: '',
    refreshToken: 'dead-rt',
    expiresAtMs: 0,
    lastState: 'new',
  });
  const res = await h.fetch('/mm/api/run-one', {
    method: 'POST', headers, body: JSON.stringify({ id: 'mm-dead' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'token_dead');
  assert.match(data.msg, /刷新令牌失败/);
  const savedDead = await readAccount(h, 'mm-dead');
  assert.equal(savedDead.lastState, 'token_dead');

  // 签名版被业务拒绝 -> 自动切换精简请求；今日 status=1 未开放
  const modes = [];
  const h2 = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === '/minimax-cloud/api/v1/signin/status') {
        const signed = request.headers.has('x-signature');
        modes.push(signed ? 'signed' : 'plain');
        if (signed) return jsonResponse({ base_resp: { status_code: 1001, status_msg: 'invalid sign' } });
        assert.equal(u.searchParams.get('timezone_id'), 'Asia/Shanghai');
        return jsonResponse({
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 1, is_today: true, status: 1, points: 400 }] },
        });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h2.dispose());
  const { cookie: c2 } = await h2.login();
  await h2.seedAccount('mm', {
    id: 'mm-wait',
    label: 'MM wait',
    region: 'cn',
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: Date.now() + 3600e3,
    subject: 'uid-w',
    lastState: 'new',
  });
  const waitRes = await h2.fetch('/mm/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(c2), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'mm-wait' }),
  });
  const waitData = await waitRes.json();
  assert.equal(waitData.state, 'wait');
  assert.match(waitData.msg, /尚未开放/);
  assert.ok(modes.includes('signed') && modes.includes('plain'), 'signed fallback to plain: ' + modes.join(','));
});

test('MiniMax 429 进入限流冷却而不是普通失败', async (t) => {
  const h = await createHarness({
    outbound: async () => jsonResponse({ error: 'too many requests' }, 429),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('mm', {
    id: 'mm-rate',
    label: 'MM rate',
    region: 'cn',
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: Date.now() + 3600e3,
    lastState: 'new',
  });
  const res = await h.fetch('/mm/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'mm-rate' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'rate');
  assert.match(data.msg, /限流/);
  const saved = await readAccount(h, 'mm-rate');
  assert.ok(saved.cooldownUntil > Date.now());
});
