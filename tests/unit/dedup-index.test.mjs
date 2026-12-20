import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
import { makeEnv } from './helpers.mjs';

/** 用真实共享管道 + 内存 KV，验证去重索引的维护与清理 */
function makeKit(env, indexOf) {
  return __test.makePlatformKit({
    kv: (e) => e.KV,
    masterKey: (e) => e.MASTER_KEY,
    info: 'dedup-test/v1/account',
    selfPrefix: '/dedup',
    signin: async () => ({ state: 'new' }),
    fields: () => ({}),
    indexOf,
  });
}

function removeRequest(id) {
  return new Request('https://worker.test/dedup/api/remove', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
}

test('putAccount 维护去重索引，重复写入不产生额外索引写', async () => {
  const env = makeEnv();
  const kit = makeKit(env, (a) => [{ kind: 'uid', value: a.uid }]);
  const idxWrites = [];
  const put = env.KV.put.bind(env.KV);
  env.KV.put = async (k, v, o) => {
    if (String(k).startsWith('idx:')) idxWrites.push(k);
    return put(k, v, o);
  };

  const acct = { id: 'a1', label: '甲', uid: 'u-1' };
  await kit.putAccount(env, acct);

  const hit = await kit.findByIndex(env, 'uid', 'u-1');
  assert.equal(hit && hit.id, 'a1');
  assert.equal(idxWrites.length, 1);

  // 签到等路径会反复 putAccount；索引已指向同一账号时不能再写，避免打爆 KV 日写入配额
  acct.label = '甲（改名）';
  await kit.putAccount(env, acct);
  await kit.putAccount(env, acct);
  assert.equal(idxWrites.length, 1);
  assert.equal((await kit.findByIndex(env, 'uid', 'u-1')).label, '甲（改名）');
});

test('handleRemove 删除账号时一并清理索引', async () => {
  const env = makeEnv();
  const kit = makeKit(env, (a) => [{ kind: 'uid', value: a.uid }]);
  await kit.putAccount(env, { id: 'a1', label: '甲', uid: 'u-1' });
  assert.ok(await kit.findByIndex(env, 'uid', 'u-1'));

  const res = await kit.handleRemove(removeRequest('a1'), env);
  assert.equal(res.status, 200);
  assert.equal(await kit.findByIndex(env, 'uid', 'u-1'), null);
  assert.equal(await kit.getAccount(env, 'a1'), null);
});

test('没有稳定标识时不建索引', async () => {
  const env = makeEnv();
  const kit = makeKit(env, (a) => [{ kind: 'uid', value: a.uid }]);
  await kit.putAccount(env, { id: 'a1', label: '无 uid' });
  const list = await env.KV.list({ prefix: 'idx:' });
  assert.equal(list.keys.length, 0);
  assert.equal(await kit.findByIndex(env, 'uid', 'u-1'), null);
});

test('多标识账号的索引会全部维护并在删除时全部清理', async () => {
  const env = makeEnv();
  const kit = makeKit(env, (a) => [
    { kind: 'sid', value: a.sid },
    { kind: 'sid_ss', value: a.sidSs },
  ]);
  await kit.putAccount(env, { id: 'd1', label: '豆包', sid: 's-1', sidSs: 'ss-1' });

  assert.equal((await kit.findByIndex(env, 'sid', 's-1')).id, 'd1');
  assert.equal((await kit.findByIndex(env, 'sid_ss', 'ss-1')).id, 'd1');

  await kit.handleRemove(removeRequest('d1'), env);
  assert.equal(await kit.findByIndex(env, 'sid', 's-1'), null);
  assert.equal(await kit.findByIndex(env, 'sid_ss', 'ss-1'), null);
});

test('索引指向已被删除的账号时返回 null，不把孤儿映射当命中', async () => {
  const env = makeEnv();
  const kit = makeKit(env, (a) => [{ kind: 'uid', value: a.uid }]);
  await kit.putAccount(env, { id: 'a1', label: '甲', uid: 'u-1' });

  // 模拟删除只清掉账号密文、索引因并发/最终一致残留
  await env.KV.delete('acct:a1');
  assert.equal(await kit.findByIndex(env, 'uid', 'u-1'), null);
});

test('索引写入失败不阻断 putAccount，但会记 warn 日志与 account_error 指标', async () => {
  const env = makeEnv();
  const points = [];
  env.METRICS = { writeDataPoint(p) { points.push(p); } };
  const kit = makeKit(env, (a) => [{ kind: 'uid', value: a.uid }]);
  const put = env.KV.put.bind(env.KV);
  env.KV.put = async (k, v, o) => {
    if (String(k).startsWith('idx:')) throw new Error('kv write quota exceeded');
    return put(k, v, o);
  };

  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  try {
    const ok = await kit.putAccount(env, { id: 'a1', label: '甲', uid: 'u-1' });
    assert.equal(ok, true, '索引是旁路，账号本身仍应写入成功');
  } finally {
    console.warn = origWarn;
  }
  assert.equal((await kit.getAccount(env, 'a1')).label, '甲');
  const line = warns.map((w) => JSON.parse(w)).find((l) => l.event === 'account.index_put_failed');
  assert.ok(line, '应输出 account.index_put_failed 警告日志');
  assert.equal(line.level, 'warn');
  assert.equal(line.platform, 'dedup');
  assert.equal(line.kind, 'uid');
  assert.equal(line.account, 'a1');
  assert.match(line.error, /kv write quota exceeded/);
  const metric = points.find((p) => p.indexes && p.indexes[0] === 'account_error');
  assert.ok(metric, '应记录 account_error 指标');
  assert.deepEqual(metric.blobs.slice(0, 3), ['account_error', 'dedup', 'index_put']);
  assert.deepEqual(metric.doubles, [1]);
});
