import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { createHarness, cookieHeader, internalToken, jsonResponse, CRON_SECRET, INTERNAL_SECRET } from './helpers.mjs';

test('Trae 回调 URL 的 host 不能被用于外送 AuthCode', async (t) => {
  const calls = [];
  const h = await createHarness({
    outbound: async (request) => {
      calls.push(request.url);
      return jsonResponse({ Result: { Token: 'access', RefreshToken: 'refresh' } });
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  const start = await h.fetch('/trae/api/login/start', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(start.status, 200);
  const { trace } = await start.json();

  const authCodeInfo = encodeURIComponent(JSON.stringify({ AuthCode: 'one-time-code' }));
  const claimUrl = 'http://127.0.0.1:17388/authorize?authCodeInfo=' + authCodeInfo
    + '&host=https://evil.example&loginTraceID=' + encodeURIComponent(trace);
  const claim = await h.fetch('/trae/api/login/claim', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ url: claimUrl }),
  });
  assert.equal(claim.status, 400);
  assert.equal(calls.some((u) => u.includes('evil.example')), false);
});

test('非法 region 不会生成 undefined 授权地址', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  for (const [path, region] of [
    ['/qoder/api/login/start', '__proto__'],
    ['/qoder/api/login/start', 'constructor'],
    ['/wb/api/login/start', '__proto__'],
  ]) {
    const res = await h.fetch(path, {
      method: 'POST',
      headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
      body: JSON.stringify({ region }),
    });
    assert.equal(res.status, 400, path + ' ' + region);
  }
});

test('run-one 只接受绑定路径与请求体的短时 HMAC 令牌，明文 INTERNAL_SECRET 不再可用', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  await h.seedAccount('trae', { id: 'hmac-1', label: 'HMAC 测试号', lastState: 'new' });

  const body = JSON.stringify({ id: 'hmac-1' });
  const post = (headers) => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });

  // 明文口令不再被接受
  assert.equal((await post({ 'X-Admin-Token': INTERNAL_SECRET })).status, 401);

  // 签给了别的路径，不能跨路径复用
  const wrongPath = await internalToken(INTERNAL_SECRET, 'POST', '/wb/api/run-one', body);
  assert.equal((await post({ 'X-Internal-Token': wrongPath })).status, 401);

  // 已过期
  const expired = await internalToken(INTERNAL_SECRET, 'POST', '/trae/api/run-one', body, Date.now() - 60000);
  assert.equal((await post({ 'X-Internal-Token': expired })).status, 401);

  // 签给了别的请求体：截获的令牌不能换成另一个账号 id 重放
  const wrongBody = await internalToken(INTERNAL_SECRET, 'POST', '/trae/api/run-one', JSON.stringify({ id: 'other' }));
  assert.equal((await post({ 'X-Internal-Token': wrongBody })).status, 401);

  // 正确的令牌通过鉴权，业务错误也返回 200
  const good = await internalToken(INTERNAL_SECRET, 'POST', '/trae/api/run-one', body);
  const res = await post({ 'X-Internal-Token': good });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(['error', 'token_dead'].includes(data.state), 'state=' + data.state);
});

test('无效内部令牌计入登录失败桶，超过阈值后返回 429', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const body = JSON.stringify({ id: 'anything' });
  const bad = 'v1.' + (Date.now() + 60000) + '.AAAA';
  const post = () => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Internal-Token': bad,
      'CF-Connecting-IP': '203.0.113.9',
    },
    body,
  });
  for (let i = 0; i < 5; i++) assert.equal((await post()).status, 401);
  // 第 5 次失败已经把该 /32 锁 10 分钟，第 6 次在鉴权前就被限流挡下
  assert.equal((await post()).status, 429);
});

test('超限请求体被流式截断，不会先读进内存再丢弃', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  // 没有 Content-Length 的 chunked 请求：header 预检查拦不住，必须由 readBody 流式限长。
  // readBody 超限后主动 cancel 上传流，客户端可能收到连接重置而不是响应——两种结果都不该 OOM。
  const big = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(64 * 1024).fill(0x61);
      for (let i = 0; i < 40; i++) controller.enqueue(chunk); // 2.5 MB
      controller.close();
    },
  });
  let status;
  try {
    const res = await h.fetch('/api/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big,
      duplex: 'half',
    });
    status = res.status;
  } catch {
    status = 'reset';
  }
  assert.ok(status === 401 || status === 413 || status === 'reset', 'status=' + status);

  // 实例仍然健康，后续请求不受影响
  assert.equal((await h.fetch('/health')).status, 200);
});

test('写接口拒绝跨站请求（Origin / Sec-Fetch-Site / 表单 Content-Type）', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const base = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const body = JSON.stringify({ id: 'csrf-1' });

  // 浏览器跨站 POST：Origin 不匹配
  assert.equal((await h.fetch('/trae/api/remove', {
    method: 'POST', headers: { ...base, Origin: 'https://evil.example' }, body,
  })).status, 403);

  // 浏览器跨站 POST：Sec-Fetch-Site 明确声明跨站
  assert.equal((await h.fetch('/trae/api/remove', {
    method: 'POST', headers: { ...base, 'Sec-Fetch-Site': 'cross-site' }, body,
  })).status, 403);

  // 跨站 HTML 表单只能发出的 Content-Type
  for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    assert.equal((await h.fetch('/trae/api/remove', {
      method: 'POST', headers: { ...cookieHeader(cookie), 'content-type': ct }, body,
    })).status, 403, ct);
  }

  // 同源请求不受影响（业务上返回 400/404，但不会 403）
  const same = await h.fetch('/trae/api/remove', {
    method: 'POST', headers: { ...base, Origin: 'https://worker.test', 'Sec-Fetch-Site': 'same-origin' }, body,
  });
  assert.notEqual(same.status, 403);

  // 非浏览器客户端（curl / 外部调度器）不带这两个头，同样放行
  const cli = await h.fetch('/trae/api/remove', { method: 'POST', headers: base, body });
  assert.notEqual(cli.status, 403);
});

test('CSRF 闸门不影响 /cron 与内部自请求', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const res = await h.fetch('/cron', { method: 'POST', headers: { 'x-cron-secret': CRON_SECRET } });
  assert.equal(res.status, 202, 'CSRF 闸门不应拦下 /cron');
});

test('畸形 JSON 请求体返回 400 而非静默当空对象', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  // 删除接口：畸形 body 应返回 400，而非被当成「缺少 id」的 400
  const remove = await h.fetch('/wb/api/remove', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: '{bad json!!!',
  });
  assert.equal(remove.status, 400);
  const removeBody = await remove.json();
  assert.match(removeBody.error, /JSON|格式/i);

  // 登录接口：畸形 body 同样返回 400
  const login = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not-json-at-all',
  });
  assert.equal(login.status, 400);
});

test('有效会话不受 IP 登录锁定影响（防 NAT 连坐 DoS）', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  // 先用错误密码把 IP 锁住
  for (let i = 0; i < 6; i++) {
    await h.fetch('/api/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password-' + i }),
    });
  }

  // 无会话的新请求应被 429
  const blocked = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'another-wrong' }),
  });
  assert.equal(blocked.status, 429);

  // 持有有效会话的请求应正常通过（不被 IP 锁连坐）
  const ok = await h.fetch('/api/ping', {
    method: 'POST',
    headers: { ...cookieHeader(cookie) },
  });
  assert.equal(ok.status, 200);
});
