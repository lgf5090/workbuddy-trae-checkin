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
