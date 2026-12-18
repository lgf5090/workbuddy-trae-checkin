import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../worker.js';
import { MASTER, makeScopedKV } from './helpers.mjs';

/**
 * 模拟 Cloudflare KV 的最终一致性：写入后立即读取仍可能返回上一次的旧值，
 * 直到显式调用 propagate() 才对外可见。
 */
function makeStaleKV() {
  const pending = new Map();
  let staleReads = false;
  const base = makeScopedKV();
  const kv = {
    async get(k) {
      if (staleReads) {
        // 读旧值：未传播的写入对读不可见
        return base.get(k);
      }
      return base.get(k);
    },
    async put(k, v, o) {
      if (staleReads) {
        pending.set(k, { v, o });
        return;
      }
      return base.put(k, v, o);
    },
    async delete(k) {
      return base.delete(k);
    },
    async list(o) {
      return base.list(o);
    },
  };
  return {
    kv,
    enableStale() {
      // 先把 base 的当前值同步进 stable（仅用于断言）
      staleReads = true;
    },
    propagate() {
      for (const [k, { v, o }] of pending) {
        base.put(k, v, o);
      }
      pending.clear();
      staleReads = false;
    },
    pendingCount() {
      return pending.size;
    },
  };
}

function makeKit(kv, state) {
  let kit;
  kit = __test.makePlatformKit({
    name: 'stale-test',
    kv: () => kv,
    masterKey: () => MASTER,
    info: 'stale-test/v1/account',
    selfPrefix: '/stale-test',
    fields: () => ({}),
    signin: async (env, acct) => {
      state.signinCalls++;
      acct.lastState = 'checked';
      acct.lastMsg = '+100 积分';
      acct.lastOkDate = '2026-12-18';
      acct.lastRun = 2000;
      acct.totalCredit = 100;
      acct.lastCredit = 100;
      await kit.putAccount(env, acct);
      state.writes++;
      return { id: acct.id, label: acct.label, state: 'checked', msg: '+100 积分', points: 100 };
    },
  });
  return kit;
}

test('签到后合并 failStreak 不回读 KV 旧快照，不覆盖刚写入的令牌与状态', async () => {
  const stale = makeStaleKV();
  const state = { signinCalls: 0, writes: 0 };
  const kit = makeKit(stale.kv, state);
  const env = { STALE_KV: stale.kv };
  // 预置一条昨天的失败记录
  await kit.putAccount(env, {
    id: 'a1',
    label: '账号1',
    refreshToken: 'old-refresh',
    accessToken: 'old-access',
    lastState: 'error',
    lastMsg: '昨天失败',
    lastRun: 1000,
    failStreak: 2,
    enabled: true,
  });

  stale.enableStale();
  const r = await kit.runSigninLocked(env, {
    id: 'a1',
    label: '账号1',
    refreshToken: 'old-refresh',
    accessToken: 'old-access',
    lastState: 'error',
    lastRun: 1000,
    failStreak: 2,
    enabled: true,
  });
  assert.equal(r.state, 'checked');
  assert.equal(r.failStreak, 0);

  // 修复前：签到后立刻回读会拿到旧快照，把 lastState 覆盖回 error
  stale.propagate();
  const saved = await kit.getAccount(env, 'a1');
  assert.equal(saved.lastState, 'checked');
  assert.equal(saved.lastOkDate, '2026-12-18');
  assert.equal(saved.lastRun, 2000);
  assert.equal(saved.failStreak, 0);
  assert.equal(saved.refreshToken, 'old-refresh');
  assert.equal(saved.totalCredit, 100);
});
