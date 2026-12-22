import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
import { makeKV } from './helpers.mjs';

test('runPool 限制并发且保持顺序', async () => {
  let active = 0, max = 0;
  const items = Array.from({ length: 10 }, (_, i) => i);
  const out = await __test.runPool(items, 3, async (n) => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 2;
  });
  assert.equal(max <= 3, true);
  assert.equal(max > 1, true);
  assert.deepEqual(out, items.map((n) => n * 2));
});

test('withKvLock 同一 key 并发时第二个返回 busy', async () => {
  const kv = makeKV();
  let release;
  const first = __test.withKvLock(kv, 'acct:a1', () => new Promise((r) => { release = r; }), 10000);
  await new Promise((r) => setTimeout(r, 0));
  const second = await __test.withKvLock(kv, 'acct:a1', async () => 'second', 10000);
  assert.equal(second.busy, true);
  release('first');
  const done = await first;
  assert.equal(done.value, 'first');
});

test('withKvLock 写入后 KV 回读仍为 null（最终一致延迟）不误判 busy，且释放能删锁', async () => {
  const store = new Map();
  let puts = 0;
  let staleAfterPut = 3;
  const kv = {
    async get(k) {
      if (puts > 0 && staleAfterPut > 0) {
        staleAfterPut--;
        return null; // 模拟 Cloudflare KV put 后缓存尚未刷新
      }
      return store.has(k) ? store.get(k) : null;
    },
    async put(k, v) { puts++; store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
  };
  const r = await __test.withKvLock(kv, 'acct:a2', async () => 'ok', 10000);
  assert.equal(r.busy, undefined, '回读 null 是缓存延迟，不应判成 busy');
  assert.equal(r.value, 'ok');
  assert.equal(store.size, 0, '回读为 null 时也要释放锁，避免残留 5 分钟');
});

test('runBudgetMs 读取环境变量并限制在安全区间', () => {
  assert.equal(__test.runBudgetMs({}), 240000);
  assert.equal(__test.runBudgetMs({ RUN_BUDGET_MS: '9000' }), 9000);
  assert.equal(__test.runBudgetMs({ RUN_BUDGET_MS: '1' }), 240000);
  assert.equal(__test.runBudgetMs({ RUN_BUDGET_MS: '9999999' }), 840000);
  assert.equal(__test.runBudgetMs({ RUN_BUDGET_MS: 'abc' }), 240000);
});

test('runLockTtlMs 覆盖整轮运行预算 + 30s 余量，不再被 600s 封顶截断', () => {
  assert.equal(__test.runLockTtlMs({}), 270000);
  assert.equal(__test.runLockTtlMs({ RUN_BUDGET_MS: '30000' }), 60000);
  assert.equal(__test.runLockTtlMs({ RUN_BUDGET_MS: '840000' }), 870000);
  const maxBudget = __test.runBudgetMs({ RUN_BUDGET_MS: '9999999' });
  assert.ok(__test.runLockTtlMs({ RUN_BUDGET_MS: '9999999' }) > maxBudget, '锁 TTL 必须大于整轮预算，否则锁会提前过期');
});

test('runBatchSize 可配置并限制在安全区间', () => {
  assert.equal(__test.runBatchSize({}), 6);
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE: '4' }), 4);
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE: '0' }), 6);
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE: 'abc' }), 6);
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE: '999' }), 20);
});

test('runBatchSize 支持按平台覆盖，Trae 默认更小', () => {
  // Trae/WorkBuddy/MiniMax 每账号上游请求较多，默认分片更小，避免单分片超过 50 个子请求
  assert.equal(__test.runBatchSize({}, 'trae'), 4);
  assert.equal(__test.runBatchSize({}, 'wb'), 3);
  assert.equal(__test.runBatchSize({}, 'mm'), 3);
  assert.equal(__test.runBatchSize({}, 'qoder'), 6);
  // 显式的全局值优先于平台默认值
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE: '8' }, 'trae'), 8);
  // 按平台覆盖优先于全局值
  assert.equal(__test.runBatchSize({
    RUN_BATCH_SIZE: '8',
    RUN_BATCH_SIZE_BY_PLATFORM: '{"trae":3,"wb":10}',
  }, 'trae'), 3);
  assert.equal(__test.runBatchSize({
    RUN_BATCH_SIZE: '8',
    RUN_BATCH_SIZE_BY_PLATFORM: '{"trae":3,"wb":10}',
  }, 'wb'), 10);
  // 没列到的平台回落到全局值；JSON 写坏了也回落到全局值
  assert.equal(__test.runBatchSize({
    RUN_BATCH_SIZE: '8',
    RUN_BATCH_SIZE_BY_PLATFORM: '{"trae":3}',
  }, 'qoder'), 8);
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE_BY_PLATFORM: 'not-json' }, 'wb'), 3);
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE_BY_PLATFORM: 'not-json' }, 'qoder'), 6);
  // 覆盖值同样受上限约束
  assert.equal(__test.runBatchSize({ RUN_BATCH_SIZE_BY_PLATFORM: '{"trae":999}' }, 'trae'), 20);
});

test('runBatchTimeoutMs 覆盖分片串行耗时且不短于 90 秒', () => {
  assert.equal(__test.runBatchTimeoutMs({}), 240000);
  assert.equal(__test.runBatchTimeoutMs({ RUN_BUDGET_MS: '30000' }), 90000);
  assert.equal(__test.runBatchTimeoutMs({ RUN_BUDGET_MS: '120000' }), 120000);
  assert.equal(__test.runBatchTimeoutMs({ RUN_BUDGET_MS: '9999999' }), 240000);
});

test('mergeFailStreak 先应用状态补丁再累计失败次数', () => {
  const latest = { id: 'a1', failStreak: 2, lastState: 'checked', lastMsg: '旧消息' };
  const r = __test.mergeFailStreak(latest, 'error', {
    lastState: 'error',
    lastMsg: '新错误',
    lastRun: 123,
  });
  assert.equal(r.was, 2);
  assert.equal(r.next, 3);
  assert.equal(latest.failStreak, 3);
  assert.equal(latest.lastState, 'error');
  assert.equal(latest.lastMsg, '新错误');
  assert.equal(latest.lastRun, 123);

  const ok = __test.mergeFailStreak({ failStreak: 5 }, 'checked', null);
  assert.equal(ok.next, 0);

  const middle = __test.mergeFailStreak({ failStreak: 4 }, 'rate', null);
  assert.equal(middle.next, 4, '限流/待确认不改变失败计数');
});

test('runJobStepBudgetMs：分步任务每步预算默认 20s，可配置但限制在 5s~25s', () => {
  assert.equal(__test.runJobStepBudgetMs({}), 20000);
  assert.equal(__test.runJobStepBudgetMs({ JOB_STEP_BUDGET_MS: '8000' }), 8000);
  assert.equal(__test.runJobStepBudgetMs({ JOB_STEP_BUDGET_MS: '1000' }), 20000, '太小的值不生效（至少 5s 才够一次上游往返）');
  assert.equal(__test.runJobStepBudgetMs({ JOB_STEP_BUDGET_MS: '999999' }), 25000, '不能超过 waitUntil 墙钟允许的上限');
  assert.equal(__test.runJobStepBudgetMs({ JOB_STEP_BUDGET_MS: 'abc' }), 20000);
});

test('normalizeJobKeys：只保留合法平台 key，未知/空按全部平台处理', () => {
  assert.equal(__test.normalizeJobKeys(null), null);
  assert.equal(__test.normalizeJobKeys(undefined), null);
  assert.equal(__test.normalizeJobKeys([]), null);
  assert.equal(__test.normalizeJobKeys(['nope']), null);
  assert.deepEqual(__test.normalizeJobKeys(['qoder']), ['qoder']);
  assert.deepEqual(__test.normalizeJobKeys(['mm', 'trae', 'bogus']), ['trae', 'mm']);
});

test('mergeJobRow：busy 只是占位不能盖掉真实结果，真实结果按状态优先级合并', () => {
  const checked = { id: 'a', state: 'checked' };
  const busy = { id: 'a', state: 'busy' };
  const error = { id: 'a', state: 'error' };
  assert.equal(__test.mergeJobRow(checked, busy), checked, '后续步骤的 busy 不能覆盖已拿到的 checked');
  assert.equal(__test.mergeJobRow(busy, checked), checked, 'busy 占位应被后面的真实结果替换');
  assert.equal(__test.mergeJobRow(error, checked), checked, '先失败后成功以成功为准');
  assert.equal(__test.mergeJobRow(checked, error), checked, '成功结果不被后续失败覆盖');
  assert.equal(__test.mergeJobRow(null, checked), checked);
});

test('cronPlatforms：按 CRON_PLATFORMS 映射，未配置时回退历史规则', () => {
  // 未配置：保持历史行为（10:20 只补 Qoder），改 Cron 表达式会全跑
  assert.deepEqual(__test.cronPlatforms({}, '20 2 * * *'), ['qoder']);
  assert.equal(__test.cronPlatforms({}, '25 2 * * *'), null);
  assert.equal(__test.cronPlatforms({}, '10 0 * * *'), null);

  // 配置后：只有列出的 Cron 限定平台
  const env = { CRON_PLATFORMS: '{"25 2 * * *":["qoder"],"0 3 * * 1":["trae","wb"]}' };
  assert.deepEqual(__test.cronPlatforms(env, '25 2 * * *'), ['qoder']);
  assert.deepEqual(__test.cronPlatforms(env, '0 3 * * 1'), ['trae', 'wb']);
  assert.equal(__test.cronPlatforms(env, '10 0 * * *'), null, '没列到的 Cron 跑全部平台');

  // 显式空数组：这个 Cron 什么都不跑
  assert.deepEqual(__test.cronPlatforms({ CRON_PLATFORMS: '{"20 2 * * *":[]}' }, '20 2 * * *'), []);

  // JSON 写坏：回退历史规则
  assert.deepEqual(__test.cronPlatforms({ CRON_PLATFORMS: 'not-json' }, '20 2 * * *'), ['qoder']);
});
