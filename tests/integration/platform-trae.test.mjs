import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, futureJwt, jsonResponse } from './helpers.mjs';

function traeMock({ checked = false, claimStatus = 200 } = {}) {
  let statusReads = 0;
  return async (request) => {
    const u = new URL(request.url);
    if (u.hostname !== 'api.trae.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    if (u.pathname.endsWith('/checkin_credits/status')) {
      statusReads++;
      const after = checked || statusReads > 1;
      // 真实契约：credits/extra_credits 是当日奖励额度，不是余额
      return jsonResponse({ code: 0, checked_in: after, credits: 150, extra_credits: 50, message: 'success' });
    }
    if (u.pathname.endsWith('/checkin_credits/claim')) {
      // 真实契约：claim 成功只有 code/message，没有 points
      return jsonResponse(claimStatus === 200
        ? { code: 0, message: 'success' }
        : { code: 9074, message: 'rate limited' }, claimStatus);
    }
    if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
      return jsonResponse({ data: { usage_summary: { total_amount: 1100, consumed_amount: 800 } } });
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
  assert.equal(data.points, 200); // status.credits 150 + extra_credits 50
  assert.equal(data.credits, 300); // usage_summary 1100 - 800

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].signedToday, true);
  assert.equal(list.accounts[0].lastCredit, 200);
  assert.equal(list.accounts[0].credits, 300);
  assert.equal(list.accounts[0].totalCredit, 200);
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

test('Trae 已签但没有本次到账时补查当日额度与余额，且只补一次', async (t) => {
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
    label: 'Trae 补数据',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'backfill' }),
    refreshToken: 'rt',
    lastState: 'checked',
    lastOkDate: today,
    lastCredit: null,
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
  assert.equal(statusCalls, 1);
  assert.equal(balanceCalls, 1);

  const list = await (await h.fetch('/trae/api/list', { headers: cookieHeader(cookie) })).json();
  assert.equal(list.accounts[0].lastCredit, 200);
  assert.equal(list.accounts[0].credits, 300);

  const second = await (await post()).json();
  assert.equal(second.state, 'skipped');
  assert.equal(statusCalls, 1, '补到后不应再查 status');
  assert.equal(balanceCalls, 1, '6 小时内不应重复查余额');
});

test('Trae claim 只有 HTTP 401 没有业务 code 时也会刷新令牌重试', async (t) => {
  let claims = 0;
  let statusReads = 0;
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'api.trae.com.cn') {
        return jsonResponse({ Result: { Token: 'new-access', RefreshToken: 'rt-new' } });
      }
      if (u.hostname !== 'api.trae.cn') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
      if (u.pathname.endsWith('/checkin_credits/status')) {
        statusReads++;
        return jsonResponse({ code: 0, checked_in: statusReads > 1, credits: 150, extra_credits: 50, message: 'success' });
      }
      if (u.pathname.endsWith('/checkin_credits/claim')) {
        claims++;
        // 第一次故意只回状态码，不带 code 字段；第二次按真实契约只回 code/message
        return claims === 1
          ? jsonResponse({ message: 'unauthorized' }, 401)
          : jsonResponse({ code: 0, message: 'success' });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 300, consumed_amount: 0 } } });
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
  assert.equal(data.points, 200);
  assert.equal(data.credits, 300);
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
  assert.equal(data.todayCredit, 200);
  assert.equal(data.checkedToday, true);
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
