import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../worker.js';

test('safeEqual 比较字符串', () => {
  assert.equal(__test.safeEqual('abc', 'abc'), true);
  assert.equal(__test.safeEqual('abc', 'abd'), false);
  assert.equal(__test.safeEqual('abc', 'abcd'), false);
});

test('safeEqual 支持超长 secret，且仍能区分不同值', () => {
  const long = 'a'.repeat(1100);
  assert.equal(__test.safeEqual(long, long), true);
  assert.equal(__test.safeEqual(long, 'a'.repeat(1099) + 'b'), false);
});

test('isPublicHttpsUrl 拒绝内网和 http', () => {
  assert.equal(__test.isPublicHttpsUrl('https://api.day.app'), true);
  assert.equal(__test.isPublicHttpsUrl('http://api.day.app'), false);
  assert.equal(__test.isPublicHttpsUrl('https://localhost:8080'), false);
  assert.equal(__test.isPublicHttpsUrl('https://127.0.0.1'), false);
  assert.equal(__test.isPublicHttpsUrl('https://10.1.2.3'), false);
  assert.equal(__test.isPublicHttpsUrl('https://192.168.1.2'), false);
  assert.equal(__test.isPublicHttpsUrl('https://172.20.0.1'), false);
});

test('isPublicHttpsUrl 拒绝 IPv6 内网、尾随点和常见绕过域名', () => {
  assert.equal(__test.isPublicHttpsUrl('https://[fc00::1]'), false);
  assert.equal(__test.isPublicHttpsUrl('https://[fd00::1]'), false);
  assert.equal(__test.isPublicHttpsUrl('https://[fe80::1]'), false);
  assert.equal(__test.isPublicHttpsUrl('https://[::ffff:127.0.0.1]'), false);
  assert.equal(__test.isPublicHttpsUrl('https://[::1]'), false);
  assert.equal(__test.isPublicHttpsUrl('https://localhost.'), false);
  assert.equal(__test.isPublicHttpsUrl('https://127.0.0.1.nip.io'), false);
  assert.equal(__test.isPublicHttpsUrl('https://metadata.google.internal'), false);
});

test('sanitizeInspect 去掉敏感字段并限制字符串/数组/层级', () => {
  const out = __test.sanitizeInspect({
    accessToken: 'secret',
    nested: { cookie: 'sid=1', keep: 'ok' },
    long: 'x'.repeat(500),
    list: Array.from({ length: 30 }, (_, i) => i),
  });
  assert.equal('accessToken' in out, false);
  assert.equal('cookie' in out.nested, false);
  assert.equal(out.nested.keep, 'ok');
  assert.equal(out.long.length <= 300, true);
  assert.equal(out.list.length, 21); // 20 条 + 一条截断提示
  assert.match(out.list[20], /还有 10 条/);
});
