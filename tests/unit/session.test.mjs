import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../worker.js';
import { MASTER, makeKV } from './helpers.mjs';

test('会话令牌：签名/验签/篡改/过期', async () => {
  const env = { MASTER_KEY: MASTER };
  const s = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, s.token), true);
  // 破坏 payload，确保无论 base64 填充位如何都必然失败
  const [payload, sig] = s.token.split('.');
  assert.equal(await __test.verifySession(env, payload + 'x.' + sig), false);
  const expired = await __test.signSession(env, -1);
  assert.equal(await __test.verifySession(env, expired.token), false);
});

test('会话签名拒绝非规范 base64url 编码', async () => {
  const env = { MASTER_KEY: MASTER };
  const s = await __test.signSession(env, 60);
  const [payload, sig] = s.token.split('.');
  // 末字符的填充位被改写后仍可能解码为同一签名；verifySession 应做规范化检查
  const nonCanonical = payload + '.' + sig.slice(0, -1) + 'x';
  assert.equal(await __test.verifySession(env, nonCanonical), false);
});

test('登出水位让旧会话失效，新会话仍有效', async () => {
  const kv = makeKV();
  const env = { MASTER_KEY: MASTER, KV: kv };
  const old = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, old.token), true);
  await new Promise((r) => setTimeout(r, 2));
  await __test.revokeSessions(env);
  assert.equal(await __test.verifySession(env, old.token), false);
  const fresh = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, fresh.token), true);
});
