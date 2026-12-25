import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.mjs';

test('首页安全响应头：COOP 允许第三方登录弹窗，其余安全头保持', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const res = await h.fetch('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self';/);
  assert.doesNotMatch(csp, /default-src[^;]*blob:/, 'default-src 不应放行 blob:（页面导出走 a[download]，不需要 blob: 资源加载）');
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /img-src 'self' data:/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
});

test('安全基线头由单一来源覆盖 JSON、静态资源、图标、公开脚本与重定向', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const baseline = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
  };
  const samples = [
    ['/app.css', 200],
    ['/app.js', 200],
    ['/favicon.svg', 200],
    ['/apple-touch-icon.png', 200],
    ['/health', 200],
    ['/api/does-not-exist', 404],
    ['/qq/openid-helper.mjs', 200],
    ['/favicon.ico', 302],
  ];
  for (const [path, status] of samples) {
    const res = await h.fetch(path, { redirect: 'manual' });
    assert.equal(res.status, status, path + ' 状态码');
    for (const [name, value] of Object.entries(baseline)) {
      assert.equal(res.headers.get(name), value, path + ' 缺少安全基线头 ' + name);
    }
    // CSP 只挂在 HTML 文档响应上，避免把文档策略误当资源策略
    assert.equal(res.headers.get('content-security-policy'), null, path + ' 不应带 CSP');
  }
});
