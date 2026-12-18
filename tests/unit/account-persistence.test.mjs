import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
import { MASTER, makeScopedKV } from './helpers.mjs';

function makeKit(kv, signin) {
  return __test.makePlatformKit({
    name: 'persist-test',
    kv: () => kv,
    masterKey: () => MASTER,
    info: 'persist-test/v1/account',
    selfPrefix: '/persist-test',
    fields: () => ({}),
    signin: signin || (async () => ({ id: 'a1', label: '账号', state: 'checked' })),
  });
}

function wrapKV(base, onGet) {
  return {
    async get(k) {
      if (onGet) await onGet(k);
      return base.get(k);
    },
    async put(k, v, o) { return base.put(k, v, o); },
    async delete(k) { return base.delete(k); },
    async list(o) { return base.list(o); },
  };
}

test('putAccount：tombstone 读取瞬时失败重试后仍可正常写入', async () => {
  const base = makeScopedKV();
  let deletedReads = 0;
  const kv = wrapKV(base, async (k) => {
    if (k.startsWith('deleted:')) {
      deletedReads++;
      if (deletedReads === 1) throw new Error('kv get transient');
    }
  });
  const kit = makeKit(kv);
  const env = { KV: kv };
  const ok = await kit.putAccount(env, { id: 'a1', label: '账号', refreshToken: 'fresh-token' });
  assert.equal(ok, true);
  // 第一次 tombstone 读失败后重试成功（2 次），封印后写回前再做一次确认（+1）
  assert.equal(deletedReads, 3, '第一次读 tombstone 失败后应重试，且写回前再确认一次');
  const saved = await kit.getAccount(env, 'a1');
  assert.equal(saved.refreshToken, 'fresh-token');
});

test('putAccount：tombstone 持续读取失败时抛错，而不是静默放弃写入', async () => {
  const base = makeScopedKV();
  let deletedReads = 0;
  const kv = wrapKV(base, async (k) => {
    if (k.startsWith('deleted:')) {
      deletedReads++;
      throw new Error('kv get down');
    }
  });
  const kit = makeKit(kv);
  const env = { KV: kv };
  await assert.rejects(
    () => kit.putAccount(env, { id: 'a1', label: '账号', refreshToken: 'fresh-token' }),
    /读取账号删除标记失败/
  );
  assert.equal(deletedReads, 3, '应重试 3 次后再抛错');
  assert.equal(await base.get('acct:a1'), null, '失败时不应写入账号');
});

test('putAccount：tombstone 存在时仍拒绝写入（防止删除后被复活）', async () => {
  const base = makeScopedKV();
  await base.put('deleted:a1', '1');
  const kv = wrapKV(base);
  const kit = makeKit(kv);
  const env = { KV: kv };
  const ok = await kit.putAccount(env, { id: 'a1', label: '账号', refreshToken: 'fresh-token' });
  assert.equal(ok, false);
  assert.equal(await base.get('acct:a1'), null);
});

test('上层传入的 RUN_DEADLINE 已过期时批量运行直接标记 busy，不再启动签到', async () => {
  const base = makeScopedKV();
  const kv = wrapKV(base);
  let signinCalls = 0;
  const kit = makeKit(kv, async () => { signinCalls++; return { id: 'a1', label: 'A', state: 'checked' }; });
  const env = { KV: kv, RUN_DEADLINE: Date.now() - 1000 };
  await kit.putAccount(env, { id: 'a1', label: 'A', enabled: true, lastState: 'new' });

  const req = new Request('https://x.test/api/run', { method: 'POST', body: '{}' });
  const res = await kit.handleRun(req, env, false);
  const data = await res.json();
  assert.equal(signinCalls, 0, '预算已过不应启动签到');
  assert.ok(data.results.length >= 1);
  assert.equal(data.results[0].state, 'busy');
  assert.match(data.results[0].msg, /时间预算已到/);
  assert.equal(data.busy, data.results.filter((r) => r.state === 'busy').length);
});

test('批量与单账号路径签到抛异常时都会把 error 状态与失败计数落盘', async () => {
  const base = makeScopedKV();
  const kv = wrapKV(base);
  const kit = makeKit(kv, async () => { throw new Error('mock boom'); });
  const env = { KV: kv };
  await kit.putAccount(env, { id: 'a1', label: '账号', enabled: true, lastState: 'new' });

  const batchReq = new Request('https://x.test/api/run-batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['a1'], stats: false }),
  });
  const batchRes = await kit.handleRunBatch(batchReq, env);
  const batchData = await batchRes.json();
  assert.equal(batchData.results[0].state, 'error');
  let saved = await kit.getAccount(env, 'a1');
  assert.equal(saved.lastState, 'error');
  assert.match(saved.lastMsg, /mock boom/);
  assert.equal(saved.failStreak, 1);

  // 再用单账号路径触发一次，失败计数应在原值上继续累加
  await kit.putAccount(env, { ...saved, failStreak: 1 });
  const oneReq = new Request('https://x.test/api/run-one', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'a1' }),
  });
  const oneRes = await kit.handleRunOne(oneReq, env);
  const oneData = await oneRes.json();
  assert.equal(oneData.state, 'error');
  saved = await kit.getAccount(env, 'a1');
  assert.equal(saved.lastState, 'error');
  assert.equal(saved.failStreak, 2);
});
