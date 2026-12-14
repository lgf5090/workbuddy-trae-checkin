import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, futureJwt, jsonResponse, MASTER_KEY, INFO } from './helpers.mjs';
import { __test } from '../../src/index.js';

function traeMock({ checked = false, claimStatus = 200 } = {}) {
  let claimed = false;
  return async (request) => {
    const u = new URL(request.url);
    if (u.hostname !== 'api.trae.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    if (u.pathname.endsWith('/checkin_credits/status')) {
      // 真实契约：credits/extra_credits 是活动展示值（150+50），不是本账号实际到账
      return jsonResponse({ code: 0, checked_in: checked || claimed, credits: 150, extra_credits: 50, message: 'success' });
    }
    if (u.pathname.endsWith('/checkin_credits/claim')) {
      // 真实契约：claim 成功只有 code/message，没有 points
      if (claimStatus === 200) claimed = true;
      return jsonResponse(claimStatus === 200
        ? { code: 0, message: 'success' }
        : { code: 9074, message: 'rate limited' }, claimStatus);
    }
    if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
      // 签到前余额 300，签到后 400 → 差额 100 才是「本次到账」
      return jsonResponse({ data: { usage_summary: { total_amount: claimed ? 1200 : 1100, consumed_amount: 800 } } });
    }
    if (u.pathname.endsWith('/user_current_entitlement_list')) {
      return jsonResponse({ data: { usage_summary: { total_amount: 1100, consumed_amount: 800 } } });
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
}

test('Trae 单账号签到：真实路由 + 真实 KV + mock 上游', async (t) => {
  const h = await createHarness({ outbound: traeMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-1',
    label: 'Trae 测试号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'u1' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-1' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 100); // 签到前后余额差额 400-300，不是 status 的 150+50
  assert.equal(data.credits, 400); // usage_summary 1200 - 800
  assert.equal(data.plan, 'free');

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, 100);
  assert.equal(list.accounts[0].creditVerified, true);
  assert.equal(list.accounts[0].plan, 'free');
  assert.equal(list.accounts[0].credits, 400);
  assert.equal(list.accounts[0].totalCredit, 100);
});

test('Trae 已签状态查询会跳过 claim', async (t) => {
  const h = await createHarness({ outbound: traeMock({ checked: true }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-2',
    label: 'Trae 已签',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'u2' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-2' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'already');
});

test('Trae 上游 5xx 记为可重试错误而不是 token_dead', async (t) => {
  const h = await createHarness({ outbound: traeMock({ claimStatus: 500 }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-3',
    label: 'Trae 5xx',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'u3' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-3' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.state, 'error');
  assert.match(data.msg, /5xx|上游/);
});

test('Trae 旧版本推算的到账金额会被作废，不会伪造数字', async (t) => {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  let statusCalls = 0;
  let balanceCalls = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.pathname.endsWith('/checkin_credits/status')) {
        statusCalls++;
        return jsonResponse({ code: 0, checked_in: true, credits: 150, extra_credits: 50 });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        balanceCalls++;
        return jsonResponse({ data: { usage_summary: { total_amount: 500, consumed_amount: 200 } } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-backfill',
    label: 'Trae 旧数值',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'backfill' }),
    refreshToken: 'rt',
    lastState: 'checked',
    lastOkDate: today,
    // 旧版本按 status.credits+extra 推算出来的 200，没有 creditSource
    lastCredit: 200,
    totalCredit: 200,
    credits: 150,
    balanceAt: 0,
  });

  const post = () => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-backfill' }),
  });
  const first = await (await post()).json();
  assert.equal(first.state, 'skipped');
  assert.equal(statusCalls, 0, '跳过分支不再用 status 猜金额');
  assert.equal(balanceCalls, 1);

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].lastCredit, null, '没有余额差额凭证的旧值必须作废');
  assert.equal(list.accounts[0].creditVerified, false);
  assert.equal(list.accounts[0].totalCredit, 0, '累计里加过的错误额度也要退回');
  assert.equal(list.accounts[0].credits, 300);

  const second = await (await post()).json();
  assert.equal(second.state, 'skipped');
  assert.equal(balanceCalls, 1, '6 小时内不应重复查余额');
});

test('Trae claim 只有 HTTP 401 没有业务 code 时也会刷新令牌重试', async (t) => {
  let claims = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'api.trae.com.cn') {
        return jsonResponse({ Result: { Token: 'new-access', RefreshToken: 'rt-new' } });
      }
      if (u.hostname !== 'api.trae.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname.endsWith('/checkin_credits/status')) {
        return jsonResponse({ code: 0, checked_in: claims > 1, credits: 150, extra_credits: 50, message: 'success' });
      }
      if (u.pathname.endsWith('/checkin_credits/claim')) {
        claims++;
        // 第一次故意只回状态码，不带 code 字段；第二次按真实契约只回 code/message
        return claims === 1
          ? jsonResponse({ message: 'unauthorized' }, 401)
          : jsonResponse({ code: 0, message: 'success' });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        // 第一次 claim 前 300，重试成功后 400 → 差额 100
        return jsonResponse({ data: { usage_summary: { total_amount: claims > 1 ? 400 : 300, consumed_amount: 0 } } });
      }
      if (u.pathname.endsWith('/user_current_entitlement_list')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 300, consumed_amount: 0 } } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-4',
    label: 'Trae 401 无 code',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'u4' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-4' }),
  });
  const data = await res.json();
  assert.equal(data.state, 'checked');
  assert.equal(data.points, 100);
  assert.equal(data.credits, 400);
  assert.equal(claims, 2, '应当刷新后重试一次 claim');
});

test('Trae 账户信息刷新失败时采用并发写入的新令牌', async (t) => {
  const expired = futureJwt({ sub: 'old', exp: Math.floor(Date.now() / 1000) - 3600 });
  let h;
  h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'api.trae.com.cn') {
        // 模拟并发签到刚好把新令牌写回 KV，再让本次刷新失败
        await h.seedAccount('trae', {
          id: 'trae-info',
          label: 'Trae 并发令牌',
          deviceId: '123456789012345',
          accessToken: futureJwt({ sub: 'new' }),
          refreshToken: 'rt-new',
          lastState: 'new',
        });
        return jsonResponse({ message: 'refresh token rotated' }, 401);
      }
      if (u.hostname !== 'api.trae.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname.endsWith('/checkin_credits/status')) {
        return jsonResponse({ code: 0, checked_in: true, credits: 150, extra_credits: 50 });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 300, consumed_amount: 180 } } });
      }
      return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-info',
    label: 'Trae 并发令牌',
    deviceId: '123456789012345',
    accessToken: expired,
    refreshToken: 'rt-old',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/info?id=trae-info', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.credits, 120);
  assert.equal(data.todayCredit, null, 'status 不提供当日到账，不能拿 150+50 顶上');
  assert.equal(data.checkedToday, true);
});

test('Trae 账户信息只回显可信的当日到账与套餐', async (t) => {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const h = await createHarness({ outbound: traeMock({ checked: true }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-plan',
    label: 'Trae 免费号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'plan' }),
    refreshToken: 'rt',
    lastState: 'checked',
    lastOkDate: today,
    lastCredit: 100,
    creditSource: 'balance',
    plan: 'free',
    totalCredit: 100,
  });

  const info = await (await h.fetch('/trae/api/info?id=trae-plan', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.ok, true);
  assert.equal(info.todayCredit, 100);
  assert.equal(info.creditVerified, true);
  assert.equal(info.plan, 'free');

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].creditVerified, true);
  assert.equal(list.accounts[0].plan, 'free');
});

test('Trae 批量签到通过 HMAC 自请求完成（含 run-one 鉴权）', async (t) => {
  const h = await createHarness({ outbound: traeMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-batch',
    label: 'Trae 批量号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'batch' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run', {
    method: 'POST',
    headers: cookieHeader(cookie),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.accounts, 1);
  assert.equal(data.checked, 1);
  assert.equal(data.results[0].state, 'checked');
});

test('Trae 账号超过单批上限时会分片自请求，且全部完成', async (t) => {
  const h = await createHarness({ outbound: traeMock() });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  for (let i = 0; i < 7; i++) {
    await h.seedAccount('trae', {
      id: 'trae-many-' + i,
      label: 'Trae 分片 ' + i,
      deviceId: '123456789012345',
      accessToken: futureJwt({ sub: 'm' + i }),
      refreshToken: 'rt-' + i,
      lastState: 'new',
    });
  }

  const res = await h.fetch('/trae/api/run', { method: 'POST', headers: cookieHeader(cookie) });
  const data = await res.json();
  assert.equal(data.accounts, 7);
  // mock 的状态计数会让第一账号真正提交，其余账号看到“已签”走 already
  assert.equal(data.checked + data.already, 7);
  assert.equal(data.failed, 0);
  assert.equal(data.skipped, 0);
});

test('Trae 列表从统计键补连签，info 查询会写回余额', async (t) => {
  const h = await createHarness({ outbound: traeMock({ checked: true }) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() + 8 * 3600e3 - 86400e3).toISOString().slice(0, 10);
  await h.seedAccount('trae', {
    id: 'trae-stat',
    label: 'Trae 统计',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'stat' }),
    refreshToken: 'rt',
    lastState: 'checked',
    lastOkDate: today,
    lastCredit: 200,
    credits: 100, // 老值：info 查询后应被写回成 300
  });
  await h.kv.put('trae:stat:' + today.slice(0, 7), JSON.stringify({
    [yesterday]: { 'trae-stat': ['checked', 200, 100, 'Trae 统计'] },
    [today]: { 'trae-stat': ['skipped', 200, 100, 'Trae 统计'] },
  }));

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].statStreak, 2, '昨天+今天都算签过，连签应为 2');

  const info = await (await h.fetch('/trae/api/info?id=trae-stat', { headers: cookieHeader(cookie) })).json();
  assert.equal(info.ok, true);
  assert.equal(info.credits, 300);

  const after = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(after.accounts[0].credits, 300, 'info 查到的余额要写回记录，刷新列表仍是最新值');
});

test('只配 SESSION_SECRET 时，分片自请求也能正常验签', async (t) => {
  const h = await createHarness({
    outbound: traeMock(),
    bindings: { INTERNAL_SECRET: '', SESSION_SECRET: 'only-session-secret' },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  for (let i = 0; i < 7; i++) {
    await h.seedAccount('trae', {
      id: 'trae-session-' + i,
      label: 'Trae SESSION ' + i,
      deviceId: '123456789012345',
      accessToken: futureJwt({ sub: 's' + i }),
      refreshToken: 'rt-' + i,
      lastState: 'new',
    });
  }

  const res = await h.fetch('/trae/api/run', { method: 'POST', headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.accounts, 7);
  assert.equal(data.checked + data.already, 7, '七个账号都应由分片自请求执行完成');
  assert.equal(data.skipped, 0);
});

test('未配置 INTERNAL_SECRET 时仍能用 ADMIN_TOKEN 签发自请求令牌', async (t) => {
  const h = await createHarness({ outbound: traeMock(), bindings: { INTERNAL_SECRET: '' } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await h.seedAccount('trae', {
    id: 'trae-no-internal',
    label: 'Trae 无内部密钥',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'noint' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run', { method: 'POST', headers: cookieHeader(cookie) });
  const data = await res.json();
  assert.equal(data.checked, 1);
  assert.equal(data.results[0].state, 'checked');
});

test('Trae 回调不带 loginTraceID 时只接受 2 分钟内发起的会话', async (t) => {
  const h = await createHarness({ outbound: async () => jsonResponse({ error: 'unmocked' }, 502) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const started = await (await h.fetch('/trae/api/login/start', { method: 'POST', headers, body: '{}' })).json();

  const authCodeInfo = encodeURIComponent(JSON.stringify({ AuthCode: 'one-time-code' }));
  const claim = (trace) => h.fetch('/trae/api/login/claim', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      url: 'http://127.0.0.1:17388/authorize?authCodeInfo=' + authCodeInfo + (trace ? '&loginTraceID=' + trace : ''),
    }),
  });

  // 刚发起的会话：回退到 login:latest 仍然放行（之后因上游未 mock 而失败）
  const fresh = await claim('');
  assert.equal(fresh.status, 502);

  // 把会话改老 10 分钟：不带 trace 的回退必须被拒
  const key = 'login:' + started.trace;
  const sess = await __test._openRecord(MASTER_KEY, INFO.trae, await h.kv.get('trae:' + key), key);
  sess.createdAt = Date.now() - 10 * 60e3;
  await h.kv.put('trae:' + key, await __test._sealRecord(MASTER_KEY, INFO.trae, sess, key));

  const stale = await claim('');
  assert.equal(stale.status, 400);
  assert.match((await stale.json()).error, /最近的登录会话/);

  // 明确带 trace 时不受 2 分钟限制
  const withTrace = await claim(started.trace);
  assert.equal(withTrace.status, 502, '带 loginTraceID 的旧会话仍应继续走换令牌流程');
});

test('父调用子请求预算用完后，剩余分片标记为 busy 而不是整次失败', async (t) => {
  const h = await createHarness({
    bindings: { RUN_BATCH_SIZE: '1', RUN_PARENT_SUBREQ_BUDGET: '2' },
    outbound: traeMock(),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  for (let i = 0; i < 5; i++) {
    await h.seedAccount('trae', {
      id: 'budget-' + i,
      label: '预算号 ' + i,
      deviceId: '12345678901234' + i,
      accessToken: futureJwt({ sub: 'budget' + i }),
      refreshToken: 'rt',
      lastState: 'new',
    });
  }

  const res = await h.fetch('/trae/api/run', { method: 'POST', headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.accounts, 5);
  const busy = data.results.filter((r) => r.state === 'busy');
  assert.equal(busy.length, 3, '只应发出 2 个分片，剩余 3 个账号标记为 busy');
  assert.ok(busy.every((r) => /子请求预算/.test(r.msg || '')), 'busy 原因应说明是子请求预算');
});
