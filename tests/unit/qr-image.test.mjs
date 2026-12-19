import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';

function withFetch(fake, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = fake;
  return Promise.resolve().then(fn).finally(() => { globalThis.fetch = orig; });
}

test('normalizeQrImage：data URL 与纯 base64 直接兼容', async () => {
  assert.equal(await __test.normalizeQrImage(''), '');
  assert.equal(await __test.normalizeQrImage('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(await __test.normalizeQrImage('QUJD'), 'data:image/png;base64,QUJD');
});

test('normalizeQrImage：白名单内 HTTPS 图片转成 data URL', async () => {
  await withFetch(async (url, init) => {
    assert.equal(url, 'https://p3-sign.byteimg.com/qr.png');
    assert.ok(init && init.signal, '应带超时信号');
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  }, async () => {
    const out = await __test.normalizeQrImage('https://p3-sign.byteimg.com/qr.png');
    assert.equal(out, 'data:image/png;base64,AQID');
  });
});

test('normalizeQrImage：拒绝非 HTTPS、非白名单域名、非图片与超大响应', async () => {
  await assert.rejects(() => __test.normalizeQrImage('http://p3-sign.byteimg.com/qr.png'), /HTTPS/);
  await assert.rejects(() => __test.normalizeQrImage('https://evil.example.com/qr.png'), /白名单/);
  await withFetch(async () => new Response('<html>not image</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  }), async () => {
    await assert.rejects(() => __test.normalizeQrImage('https://www.doubao.com/qr.png'), /不是图片/);
  });
  await withFetch(async () => new Response(new Uint8Array(600 * 1024), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }), async () => {
    await assert.rejects(() => __test.normalizeQrImage('https://www.doubao.com/qr.png'), /过大/);
  });
  await assert.rejects(() => __test.normalizeQrImage('data:image/svg+xml;base64,PHN2Zz4='), /不支持/);
  await withFetch(async () => new Response(null, {
    status: 302,
    headers: { location: 'https://evil.example.com/qr.png' },
  }), async () => {
    await assert.rejects(() => __test.normalizeQrImage('https://www.doubao.com/qr.png'), /重定向/);
  });
});
