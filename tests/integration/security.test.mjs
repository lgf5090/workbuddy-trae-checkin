import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse } from './helpers.mjs';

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
