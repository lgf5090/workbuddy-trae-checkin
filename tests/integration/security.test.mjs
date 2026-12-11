import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { createHarness, cookieHeader, internalToken, jsonResponse, INTERNAL_SECRET } from './helpers.mjs';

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

test('run-one 只接受绑定路径的短时 HMAC 令牌，明文 INTERNAL_SECRET 不再可用', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  await h.seedAccount('trae', { id: 'hmac-1', label: 'HMAC 测试号', lastState: 'new' });

  const post = (headers) => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'hmac-1' }),
  });

  // 明文口令不再被接受
  assert.equal((await post({ 'X-Admin-Token': INTERNAL_SECRET })).status, 401);

  // 签给了别的路径，不能跨路径复用
  const wrongPath = await internalToken(INTERNAL_SECRET, 'POST', '/wb/api/run-one');
  assert.equal((await post({ 'X-Internal-Token': wrongPath })).status, 401);

  // 已过期
  const expired = await internalToken(INTERNAL_SECRET, 'POST', '/trae/api/run-one', Date.now() - 60000);
  assert.equal((await post({ 'X-Internal-Token': expired })).status, 401);

  // 正确的令牌通过鉴权，业务错误也返回 200
  const good = await internalToken(INTERNAL_SECRET, 'POST', '/trae/api/run-one');
  const res = await post({ 'X-Internal-Token': good });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(['error', 'token_dead'].includes(data.state), 'state=' + data.state);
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
  assert.ok(status === 401 || status === 'reset', 'status=' + status);

  // 实例仍然健康，后续请求不受影响
  assert.equal((await h.fetch('/health')).status, 200);
});
