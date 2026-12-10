import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_TOKEN, createHarness } from './helpers.mjs';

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

test('/api/ping 密码错误会限流，但 GET 失败不应污染登录桶', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const ip = '203.0.113.10';

  // 未鉴权 GET 不应累计为“密码错误”
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', { headers: { 'CF-Connecting-IP': ip } });
    assert.equal(r.status, 401);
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

test('/api/ping 对 GET + Header 密码尝试同样限流，纯 Cookie 探测不计', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const ip = '203.0.113.12';

  // 有效的会话 Cookie 反复探测不应消耗密码错误桶
  const { cookie } = await h.login();
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', { headers: { Cookie: cookie, 'CF-Connecting-IP': ip } });
    assert.equal(r.status, 200);
  }

  // GET + X-Admin-Token 猜密码：连续 5 次错误后即使密码正确也被锁
  for (let i = 0; i < 5; i++) {
    const r = await h.fetch('/api/ping', {
      headers: { 'X-Admin-Token': 'wrong-' + i, 'CF-Connecting-IP': ip },
    });
    assert.equal(r.status, 401);
  }
  const blocked = await h.fetch('/api/ping', {
    headers: { 'X-Admin-Token': ADMIN_TOKEN, 'CF-Connecting-IP': ip },
  });
  assert.equal(blocked.status, 429);
});

test('/api/ping 的 Authorization Bearer 密码尝试也会计数', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const ip = '203.0.113.13';

  const wrong = await h.fetch('/api/ping', {
    headers: { Authorization: 'Bearer wrong-password', 'CF-Connecting-IP': ip },
  });
  assert.equal(wrong.status, 401);

  const raw = await h.kv.get('ratelimit:login:' + ip);
  assert.ok(raw, '错误的 Bearer 密码应写入限流桶');
  assert.equal(JSON.parse(raw).count, 1);

  const ok = await h.fetch('/api/ping', {
    headers: { Authorization: 'Bearer ' + ADMIN_TOKEN, 'CF-Connecting-IP': ip },
  });
  assert.equal(ok.status, 200);
});

test('配置边缘限流后 GET + Header 猜密码也会被 429 拦截', async (t) => {
  const h = await createHarness({
    ratelimits: {
      LOGIN_LIMITER: { namespace_id: '1002', simple: { limit: 2, period: 60 } },
    },
  });
  t.after(() => h.dispose());
  const ip = '203.0.113.14';
  const get = (token) => h.fetch('/api/ping', {
    headers: { 'X-Admin-Token': token, 'CF-Connecting-IP': ip },
  });

  assert.equal((await get('wrong-1')).status, 401);
  assert.equal((await get('wrong-2')).status, 401);
  assert.equal((await get('wrong-3')).status, 429);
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
