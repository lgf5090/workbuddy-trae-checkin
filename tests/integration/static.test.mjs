import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.mjs';

test('静态资源：首页、CSS/JS、图标、ETag/304', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const home = await h.fetch('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') || '', /text\/html/);
  assert.match(home.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.match(home.headers.get('strict-transport-security') || '', /max-age=/);
  const html = await home.text();
  assert.equal(/<script(?![^>]*src=)/i.test(html), false);
  assert.equal(/<style/i.test(html), false);
  assert.match(html, /\/app\.css\?v=/);
  assert.match(html, /\/app\.js\?v=/);

  const etag = home.headers.get('etag');
  assert.ok(etag);
  const cached = await h.fetch('/', { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304);

  const css = await h.fetch('/app.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') || '', /text\/css/);
  assert.match(css.headers.get('cache-control') || '', /immutable/);
  const cssEtag = css.headers.get('etag');
  const css304 = await h.fetch('/app.css', { headers: { 'If-None-Match': cssEtag } });
  assert.equal(css304.status, 304);

  const js = await h.fetch('/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') || '', /javascript/);
  const js304 = await h.fetch('/app.js', { headers: { 'If-None-Match': js.headers.get('etag') } });
  assert.equal(js304.status, 304);

  const svg = await h.fetch('/favicon.svg');
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-type') || '', /image\/svg/);
  assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');

  const png = await h.fetch('/apple-touch-icon.png');
  assert.equal(png.status, 200);
  assert.match(png.headers.get('content-type') || '', /image\/png/);
  assert.equal(png.headers.get('x-content-type-options'), 'nosniff');
});

test('公开入口：/health 与 /qq/openid-helper.mjs 不需要登录', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const health = await h.fetch('/health');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');

  const helper = await h.fetch('/qq/openid-helper.mjs');
  assert.equal(helper.status, 200);
  const body = await helper.text();
  assert.match(body, /^#!\/usr\/bin\/env node/);
  assert.equal(body.includes('test-admin-token'), false);
  assert.equal(body.includes('test-cron-secret'), false);
});

test('未知路由返回 404 JSON', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const res = await h.fetch('/api/does-not-exist');
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
});

test('openid-helper 脚本附带可校验的 SHA-256', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const script = await h.fetch('/qq/openid-helper.mjs');
  assert.equal(script.status, 200);
  const body = await script.text();
  const header = script.headers.get('X-Content-SHA256');
  assert.match(header || '', /^[0-9a-f]{64}$/);

  const digest = await h.fetch('/qq/openid-helper.mjs.sha256');
  assert.equal(digest.status, 200);
  const text = (await digest.text()).trim();
  assert.equal(text, header, '摘要接口与响应头一致');

  const actual = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
  assert.equal(actual, header, '摘要必须与实际下发的脚本内容一致');
});
