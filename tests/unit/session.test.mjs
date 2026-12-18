import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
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

test('轮换 ADMIN_TOKEN 让已签发会话立即失效（配置了 SESSION_SECRET）', async () => {
  const before = { SESSION_SECRET: 'session-secret', ADMIN_TOKEN: 'password-one' };
  const s = await __test.signSession(before, 60);
  assert.equal(await __test.verifySession(before, s.token), true);
  const after = { SESSION_SECRET: 'session-secret', ADMIN_TOKEN: 'password-two' };
  assert.equal(await __test.verifySession(after, s.token), false);
});

test('只有 ADMIN_TOKEN 时会话密钥随口令轮换失效', async () => {
  const env = { ADMIN_TOKEN: 'only-password-a' };
  const s = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, s.token), true);
  assert.equal(await __test.verifySession({ ADMIN_TOKEN: 'only-password-b' }, s.token), false);
});

test('会话登记写 KV 失败时抛错，不签发随后必然失效的会话', async () => {
  const env = {
    MASTER_KEY: MASTER,
    KV: {
      async get() { return null; },
      async put() { throw new Error('kv down'); },
      async delete() {},
    },
  };
  await assert.rejects(() => __test.signSession(env, 60), /会话登记失败/);
});

test('会话按设备存活检查命中进程内缓存，避免每请求读 KV', async () => {
  const base = makeKV();
  let devGets = 0;
  const kv = {
    async get(k) {
      if (String(k).startsWith('session:dev:')) devGets++;
      return base.get(k);
    },
    async put(k, v, o) { return base.put(k, v, o); },
    async delete(k) { return base.delete(k); },
    async list(o) { return base.list(o); },
  };
  const env = { MASTER_KEY: MASTER, KV: kv };
  const s = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, s.token), true);
  assert.equal(await __test.verifySession(env, s.token), true);
  assert.equal(await __test.verifySession(env, s.token), true);
  assert.equal(devGets, 0, 'signSession 已缓存存活，重复校验不应再读 session:dev');
});

test('注销写 KV 失败时抛错，不假装吊销成功', async () => {
  const env = {
    MASTER_KEY: MASTER,
    KV: {
      async get() { return null; },
      async put() { throw new Error('kv down'); },
      async delete() {},
    },
  };
  await assert.rejects(() => __test.revokeSessions(env));
});
