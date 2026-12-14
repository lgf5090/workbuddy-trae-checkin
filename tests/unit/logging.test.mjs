import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';

/** 临时替换某个 console 方法，收集输出 */
async function capture(method, fn) {
  const original = console[method];
  const lines = [];
  console[method] = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console[method] = original;
  }
  return lines;
}

test('结构化日志按 LOG_LEVEL 过滤，并以 JSON 输出', async () => {
  const silent = await capture('log', () =>
    __test.logEvent({ LOG_LEVEL: 'silent' }, 'info', 'signin.result', { platform: 'trae' })
  );
  const silentWarn = await capture('warn', () =>
    __test.logEvent({ LOG_LEVEL: 'silent' }, 'warn', 'run.summary', { platform: 'trae' })
  );
  assert.equal(silent.length, 0);
  assert.equal(silentWarn.length, 0);

  const info = await capture('log', () =>
    __test.logEvent({ LOG_LEVEL: 'info' }, 'info', 'signin.result', { platform: 'trae', state: 'checked', ms: 12 })
  );
  assert.equal(info.length, 1);
  const line = JSON.parse(info[0]);
  assert.equal(line.level, 'info');
  assert.equal(line.event, 'signin.result');
  assert.equal(line.platform, 'trae');
  assert.equal(line.state, 'checked');
  assert.equal(line.ms, 12);
  assert.ok(line.ts);

  // debug 低于默认 info，不输出
  const debug = await capture('log', () =>
    __test.logEvent({ LOG_LEVEL: 'info' }, 'debug', 'debug.event', { a: 1 })
  );
  assert.equal(debug.length, 0);

  const warn = await capture('warn', () =>
    __test.logEvent({ LOG_LEVEL: 'debug' }, 'warn', 'self_request.fallback', { platform: 'wb' })
  );
  assert.equal(JSON.parse(warn[0]).level, 'warn');

  const error = await capture('error', () =>
    __test.logEvent({ LOG_LEVEL: 'debug' }, 'error', 'request.error', { error: 'boom' })
  );
  assert.equal(JSON.parse(error[0]).level, 'error');
});

test('结构化日志不会输出令牌、Cookie、密钥等敏感字段', async () => {
  const env = { LOG_LEVEL: 'debug', ADMIN_TOKEN: 'admin-secret-123' };
  const lines = await capture('log', () =>
    __test.logEvent(env, 'info', 'test.redact', {
      platform: 'doubao',
      token: 'plain-token',
      cookie: 'sessionid=abc',
      password: 'pw',
      nested: { secret: 'x', authorization: 'Bearer y', label: '保留' },
      message: '请求失败 Authorization: Bearer abc，密码 admin-secret-123',
      account: 'acct-1',
    })
  );
  const text = lines[0];
  assert.ok(!text.includes('plain-token'));
  assert.ok(!text.includes('sessionid=abc'));
  assert.ok(!text.includes('"pw"'));
  assert.ok(!text.includes('Bearer y'));
  assert.ok(!text.includes('admin-secret-123'));
  assert.ok(text.includes('<redacted>'));
  assert.ok(text.includes('acct-1'));
  assert.ok(text.includes('保留'));
});

test('日志字段缺失或非对象时不影响调用', async () => {
  const lines = await capture('log', async () => {
    __test.logEvent({ LOG_LEVEL: 'info' }, 'info', 'test.empty');
    __test.logEvent({ LOG_LEVEL: 'info' }, 'info', 'test.null', null);
  });
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).event, 'test.empty');
  assert.equal(JSON.parse(lines[1]).event, 'test.null');
});
