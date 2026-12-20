import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { __test } from '../../src/index.js';
import { MASTER } from './helpers.mjs';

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

test('sanitizeInspect 也裁掉 session/csrf/openid/email/uid/phone', () => {
  const out = __test.sanitizeInspect({
    sessionId: 's1',
    session_id: 's2',
    csrf: 'c1',
    csrfToken: 'c2',
    openid: 'o1',
    open_id: 'o2',
    email: 'a@b.c',
    uid: 'u1',
    phone: '13800000000',
    keep: 'ok',
  });
  for (const k of ['sessionId', 'session_id', 'csrf', 'csrfToken', 'openid', 'open_id', 'email', 'uid', 'phone']) {
    assert.equal(k in out, false, k + ' 应被裁掉');
  }
  assert.equal(out.keep, 'ok');
});

test('redactNotifyError 不泄露 Telegram Token 与密钥', () => {
  const env = { ADMIN_TOKEN: 'admin-secret-123', CRON_SECRET: 'cron-secret-123' };
  const text = 'Telegram 请求失败 https://api.telegram.org/bot123456:AAH-secret_token/sendMessage?token=abc '
    + 'admin-secret-123 cron-secret-123';
  const out = __test.redactNotifyError(env, text);
  assert.equal(out.includes('123456:AAH-secret_token'), false);
  assert.equal(out.includes('admin-secret-123'), false);
  assert.equal(out.includes('cron-secret-123'), false);
  assert.match(out, /bot<redacted>/);
  assert.match(out, /token=<redacted>/);
});

test('readRawBounded 对超限请求体流式截断，不整包读入', async () => {
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 20; i++) controller.enqueue(chunk); // 1.25 MB
      controller.close();
    },
  });
  const req = new Request('https://worker.test/trae/api/run-batch', {
    method: 'POST',
    body,
    duplex: 'half',
  });
  assert.equal(await __test.readRawBounded(req, 1024 * 1024), null);
});

test('normalizeSelfOrigin 只接受 https 与本地 http', () => {
  assert.equal(__test.normalizeSelfOrigin('https://worker.test'), 'https://worker.test');
  assert.equal(__test.normalizeSelfOrigin('https://worker.test/path'), 'https://worker.test');
  assert.equal(__test.normalizeSelfOrigin('http://worker.test'), '');
  assert.equal(__test.normalizeSelfOrigin('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(__test.normalizeSelfOrigin('ftp://worker.test'), '');
  assert.equal(__test.normalizeSelfOrigin(''), '');
});

test('readSelfOriginValue 拒绝旧版裸字符串、过期值与非法 scheme', () => {
  assert.equal(__test.readSelfOriginValue('https://worker.test'), '');
  assert.equal(
    __test.readSelfOriginValue(JSON.stringify({ origin: 'https://worker.test', at: Date.now() })),
    'https://worker.test'
  );
  assert.equal(
    __test.readSelfOriginValue(
      JSON.stringify({ origin: 'https://worker.test', at: Date.now() - 8 * 86400000 })
    ),
    ''
  );
  assert.equal(
    __test.readSelfOriginValue(JSON.stringify({ origin: 'http://evil.test', at: Date.now() })),
    ''
  );
});

test('rateLimitIp 把 IPv6 收拢到 /64，IPv4 保持不变', () => {
  assert.equal(__test.rateLimitIp('203.0.113.7'), '203.0.113.7');
  const a = __test.rateLimitIp('2001:db8:1:2:aaaa::1');
  const b = __test.rateLimitIp('2001:db8:1:2:bbbb::2');
  assert.equal(a, b);
  assert.equal(a, '2001:db8:1:2::/64');
  assert.equal(__test.rateLimitIp(''), '');
});

test('rateLimitIp 对压缩在低位的 IPv6 也按 /64 聚合', () => {
  // '::' 落在前四组时不能把主机位当前缀：同一 /64 内换地址必须落到同一个键
  const a = __test.rateLimitIp('2606:4700:4700::1111');
  const b = __test.rateLimitIp('2606:4700:4700::2222');
  assert.equal(a, b);
  assert.equal(a, '2606:4700:4700:0::/64');
  // ::ffff: 映射地址还原成 IPv4：与裸 IPv4 同桶，不同 IPv4 互不误伤
  assert.equal(__test.rateLimitIp('::ffff:198.51.100.7'), '198.51.100.7');
  assert.equal(__test.rateLimitIp('::ffff:198.51.100.8'), '198.51.100.8');
  assert.notEqual(
    __test.rateLimitIp('::ffff:198.51.100.7'),
    __test.rateLimitIp('::ffff:198.51.100.8')
  );
  // 前导零规范化：同一 /64 必须落到同一个桶
  assert.equal(
    __test.rateLimitIp('2001:0db8:0000:0001::1'),
    __test.rateLimitIp('2001:db8:0:1::2')
  );
  // 不同 /64 不能合并
  assert.notEqual(
    __test.rateLimitIp('2001:db8:1:2::1'),
    __test.rateLimitIp('2001:db8:1:3::1')
  );
});

test('通知配置 v2 加密带 AAD，换用途解不开', async () => {
  const env = { MASTER_KEY: MASTER };
  const sealed = await __test.nvSeal(env, { token: 'x' }, 'notify/v1/config');
  assert.match(sealed, /"v":2/);
  assert.deepEqual(await __test.nvOpen(env, sealed, 'notify/v1/config'), { token: 'x' });
  await assert.rejects(() => __test.nvOpen(env, sealed, 'notify/v1/other'));
});

test('masterKeyCandidates 当前密钥优先，历史密钥去重', () => {
  assert.deepEqual(
    __test.masterKeyCandidates({ MASTER_KEY: 'a', MASTER_KEY_OLD: 'b, a;c' }),
    ['a', 'b', 'c']
  );
  assert.deepEqual(__test.oldMasterKeys({ MASTER_KEYS_OLD: 'x\ny' }), ['x', 'y']);
  assert.deepEqual(__test.masterKeyCandidates({}), []);
});

test('_openRecordWithKeys 能用历史密钥解密并返回命中的密钥', async () => {
  const other = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString('base64');
  const sealed = await __test._sealRecord(MASTER, 'info', { a: 1 }, 'k1');
  const r = await __test._openRecordWithKeys([other, MASTER], 'info', sealed, 'k1');
  assert.equal(r.key, MASTER);
  assert.deepEqual(r.obj, { a: 1 });
  await assert.rejects(() => __test._openRecordWithKeys([other], 'info', sealed, 'k1'));
});
