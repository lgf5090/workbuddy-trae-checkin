import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_TOKEN, createHarness, cookieHeader } from './helpers.mjs';

test('/api/ping 签发 HttpOnly/SameSite/Secure 会话 Cookie', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const { res, cookie } = await h.login();
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /Max-Age=43200/);
  assert.match(cookie, /^__Host-sid=/);

  const session = await h.fetch('/api/session', { headers: { Cookie: cookie } });
  assert.equal(session.status, 200);

  const anonymous = await h.fetch('/api/session');
  assert.equal(anonymous.status, 401);
});

test('配置边缘限流后连续提交密码会被 429 拦截', async (t) => {
  const h = await createHarness({
    ratelimits: {
      LOGIN_LIMITER: { namespace_id: '1001', simple: { limit: 2, period: 60 } },
    },
  });
  t.after(() => h.dispose());
  const ip = '203.0.113.20';
  const post = (password) => h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ password }),
  });

  assert.equal((await post('wrong-1')).status, 401);
  assert.equal((await post('wrong-2')).status, 401);
  const third = await post('wrong-3');
  assert.equal(third.status, 429);
});

test('/api/ping 只接受 POST，非 POST 不污染登录桶，密码错误仍会限流', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const ip = '203.0.113.10';

  // 非 POST（如 GET）直接 405，不应累计为“密码错误”
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', { headers: { 'CF-Connecting-IP': ip } });
    assert.equal(r.status, 405);
  }
  const loginAfterGets = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ password: ADMIN_TOKEN }),
  });
  assert.equal(loginAfterGets.status, 200);

  // 真正的密码错误仍然要限流
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.11' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(r.status, 401);
  }
  const blocked = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.11' },
    body: JSON.stringify({ password: ADMIN_TOKEN }),
  });
  assert.equal(blocked.status, 429);
});

test('/api/ping 对 POST + Header 密码尝试同样限流，纯 Cookie 探测走 /api/session 不计', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const ip = '203.0.113.12';

  // 有效的会话 Cookie 反复探测不应消耗密码错误桶
  const { cookie } = await h.login();
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/session', { headers: { Cookie: cookie, 'CF-Connecting-IP': ip } });
    assert.equal(r.status, 200);
  }

  // POST + X-Admin-Token 猜密码：连续 5 次错误后即使密码正确也被锁
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', {
      method: 'POST',
      headers: { 'X-Admin-Token': 'wrong-' + i, 'CF-Connecting-IP': ip },
    });
    assert.equal(r.status, 401);
  }
  const blocked = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'X-Admin-Token': ADMIN_TOKEN, 'CF-Connecting-IP': ip },
  });
  assert.equal(blocked.status, 429);
});

test('/api/ping 的 Authorization Bearer 密码尝试也会计数', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const ip = '203.0.113.13';

  const wrong = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong-password', 'CF-Connecting-IP': ip },
  });
  assert.equal(wrong.status, 401);

  const raw = await h.kv.get('ratelimit:login:' + ip);
  assert.ok(raw, '错误的 Bearer 密码应写入限流桶');
  assert.equal(JSON.parse(raw).count, 1);

  const ok = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ADMIN_TOKEN, 'CF-Connecting-IP': ip },
  });
  assert.equal(ok.status, 200);
});

test('配置边缘限流后 POST + Header 猜密码也会被 429 拦截', async (t) => {
  const h = await createHarness({
    ratelimits: {
      LOGIN_LIMITER: { namespace_id: '1002', simple: { limit: 2, period: 60 } },
    },
  });
  t.after(() => h.dispose());
  const ip = '203.0.113.14';
  const post = (token) => h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'X-Admin-Token': token, 'CF-Connecting-IP': ip },
  });

  assert.equal((await post('wrong-1')).status, 401);
  assert.equal((await post('wrong-2')).status, 401);
  assert.equal((await post('wrong-3')).status, 429);
});

test('/api/logout 必须鉴权，登出后旧会话失效', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const anonymous = await h.fetch('/api/logout', { method: 'POST' });
  assert.equal(anonymous.status, 401);

  const { cookie } = await h.login();
  const out = await h.fetch('/api/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(out.status, 200);

  const old = await h.fetch('/api/session', { headers: { Cookie: cookie } });
  assert.equal(old.status, 401);

  const fresh = await h.login();
  const ok = await h.fetch('/api/session', { headers: { Cookie: fresh.cookie } });
  assert.equal(ok.status, 200);
});

test('畸形 __Host-sid Cookie 返回 401 而不是 500', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const res = await h.fetch('/api/session', { headers: { Cookie: '__Host-sid=%' } });
  assert.equal(res.status, 401);
});

test('超长 ADMIN_TOKEN 仍可正常登录', async (t) => {
  const longToken = 'a'.repeat(1100);
  const h = await createHarness({ bindings: { ADMIN_TOKEN: longToken } });
  t.after(() => h.dispose());

  const { res } = await h.login(longToken);
  assert.equal(res.status, 200);
});

test('IP 被锁定或全局失败数超阈值时推送登录异常告警', async (t) => {
  const barkHits = [];
  const h = await createHarness({
    outbound: async (request) => {
      const u = new URL(request.url);
      if (u.hostname === 'api.day.app') {
        barkHits.push(JSON.parse(await request.text()));
        return new Response(JSON.stringify({ code: 200, message: 'ok' }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unmocked ' + u.hostname }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await h.fetch('/api/notify', {
    method: 'POST',
    headers: { Cookie: cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      bark: { enabled: true, server: 'https://api.day.app', key: 'bark-key', group: '签到', sound: '', onlyOnFailure: true },
    }),
  })).status, 200);

  const ip = '203.0.113.77';
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ password: 'wrong-' + i }),
    });
    assert.equal(r.status, 401);
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(barkHits.length, 1, 'IP 被锁定应推送一次告警');
  assert.match(barkHits[0].title, /登录异常/);
  assert.match(barkHits[0].body, /203\.0\.113\.77/);

  // 锁定期内继续尝试：429，不再重复告警
  const blocked = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ password: 'wrong-again' }),
  });
  assert.equal(blocked.status, 429);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(barkHits.length, 1, '锁定期内不重复告警');
});

test('/api/version 提示未配置 LOGIN_LIMITER 与密钥回退', async (t) => {
  const h = await createHarness({ bindings: { INTERNAL_SECRET: '', SESSION_SECRET: '' } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const res = await h.fetch('/api/version', { headers: { Cookie: cookie } });
  const data = await res.json();
  const text = (data.warnings || []).join('\n');
  assert.match(text, /LOGIN_LIMITER/);
  assert.match(text, /回退到 ADMIN_TOKEN/);
  // 默认 harness 配了 INTERNAL_SECRET / SESSION_SECRET，这里被显式清空，所以应出现回退提示
  assert.match(text, /INTERNAL_SECRET/);
});

test('/api/version 报告弱密钥、密钥复用与 KDF_ITERATIONS 回退提示', async (t) => {
  const h = await createHarness({
    bindings: {
      ADMIN_TOKEN: '123456789012345678901',
      CRON_SECRET: 'shared-reused-secret',
      INTERNAL_SECRET: 'shared-reused-secret',
      SESSION_SECRET: '',
      KDF_ITERATIONS: '30000',
    },
  });
  t.after(() => h.dispose());
  const { res: loginRes, cookie } = await h.login('123456789012345678901');
  assert.equal(loginRes.status, 200, '回退路径使用 KDF_ITERATIONS 仍应能正常签发会话');
  const res = await h.fetch('/api/version', { headers: { Cookie: cookie } });
  const data = await res.json();
  const text = (data.warnings || []).join('\n');
  assert.match(text, /ADMIN_TOKEN 可猜测\/熵不足/, '纯数字 ADMIN_TOKEN 即使够长也要提示弱熵');
  assert.match(text, /复用同一值/, '多个密钥复用同一值必须提示');
  assert.match(text, /30000 次 PBKDF2-SHA256/, '回退告警要写明实际迭代数与 1102 风险');
  assert.match(text, /1102/);
  assert.match(text, /KDF_ITERATIONS=30000/);
});

test('/api/version 报告非法或越界的 KDF_ITERATIONS 与 BACKUP_KDF_ITERATIONS', async (t) => {
  const h = await createHarness({
    bindings: { KDF_ITERATIONS: 'abc', BACKUP_KDF_ITERATIONS: '999999' },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const res = await h.fetch('/api/version', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  const text = (data.warnings || []).join('\n');
  assert.match(text, /KDF_ITERATIONS 不是有效数字/);
  assert.match(text, /BACKUP_KDF_ITERATIONS 超出 10000–100000/);
  assert.match(text, /钳制到 100000/);
});

test('会话列表与按设备吊销：当前会话标记正确，踢掉后该设备立即失效', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };

  // 列出活跃会话
  const list = await h.fetch('/api/sessions', { headers: cookieHeader(cookie) });
  assert.equal(list.status, 200);
  const { sessions, current } = await list.json();
  assert.ok(sessions.length >= 1, '至少有一个活跃会话');
  assert.ok(sessions.some((s) => s.current), '当前会话要标记 current');
  assert.ok(current, '要返回当前 sid');

  // 踢掉当前会话：之后该 cookie 应失效
  const revoke = await h.fetch('/api/sessions/revoke', {
    method: 'POST', headers, body: JSON.stringify({ sid: current }),
  });
  assert.equal(revoke.status, 200);

  const after = await h.fetch('/api/sessions', { headers: cookieHeader(cookie) });
  assert.equal(after.status, 401, '被踢掉的会话应立即失效');
});
