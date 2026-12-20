/**
 * 并发池 / 时间预算 / KV 锁 / 带超时 fetch
 */
import { _dec, b64urlDecode, randomHex } from './encoding.js';

/** 从 JWT 里取过期时间（秒）。兼容自定义声明 TokenExpireAt（秒/毫秒都可能） */
function jwtExp(token) {
  try {
    const json = JSON.parse(_dec.decode(b64urlDecode(String(token).split('.')[1])));
    let v = Number(json.exp || json.TokenExpireAt || 0) || 0;
    if (v > 1e12) v = Math.floor(v / 1000); // 毫秒归一化
    return v;
  } catch {
    return 0;
  }
}

/** 并发池：限制同时在跑的 Promise 数，避免一次打满子请求配额 */
async function runPool(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  let next = 0;
  const n = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const runners = Array.from({ length: n }, async () => {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await worker(list[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

/** 单次批量运行的时间预算：到点不再启动新账号，已启动的跑完，剩余留给下一轮 */
function runBudgetMs(env) {
  const n = Number(env && env.RUN_BUDGET_MS);
  return Number.isFinite(n) && n >= 5000 ? Math.min(n, 840000) : 240000;
}

/** 平台运行锁的 TTL：必须覆盖「整轮运行预算 + 30s 余量」。
 *  之前封顶 600s，但 RUN_BUDGET_MS 允许到 840s：预算调大后锁会在整轮结束前过期，
 *  另一个 run 就能进来并发处理同一批账号（子分片 skipAcctLock=true，没有账号锁兜底）。 */
function runLockTtlMs(env) {
  return Math.max(runBudgetMs(env) + 30000, 60000);
}

/**
 * 批量签到每个分片包含几个账号：
 *   Trae 单账号最多 12 次 HTTP/KV 操作，默认 4 个；
 *   WorkBuddy 国际版与 MiniMax 国内版单账号请求较多，默认 3 个；
 *   Qoder / 豆包保持 6 个。
 * 父调用只为每个分片花 1 个子请求，账号多时不会把父调用的配额打满。
 * 可用 RUN_BATCH_SIZE（全局）或 RUN_BATCH_SIZE_BY_PLATFORM='{"trae":4,"wb":3}' 覆盖。
 */
const RUN_BATCH_SIZE = 6;
const RUN_BATCH_SIZE_DEFAULT = { trae: 4, wb: 3, mm: 3 };
function runBatchSize(env, platform) {
  let n = Number(env && env.RUN_BATCH_SIZE);
  if (platform && env && env.RUN_BATCH_SIZE_BY_PLATFORM) {
    try {
      const map = JSON.parse(env.RUN_BATCH_SIZE_BY_PLATFORM);
      const v = Number(map && map[platform]);
      if (Number.isFinite(v) && v >= 1) n = v;
    } catch {
      /* 解析失败就按全局值 */
    }
  }
  if (!Number.isFinite(n) || n < 1) n = (platform && RUN_BATCH_SIZE_DEFAULT[platform]) || RUN_BATCH_SIZE;
  return Math.min(Math.floor(n), 20);
}

/** 分片自请求的等待上限：至少要覆盖分片内账号串行执行的最坏耗时 */
function runBatchTimeoutMs(env) {
  return Math.max(90000, Math.min(runBudgetMs(env), 240000));
}

/**
 * 父调用一次运行最多发多少个分片自请求。
 * 免费版单次调用只有 50 个子请求：每个分片 1 个，通知最多 4 渠道 × 重试 1 次 = 8 个，
 * 还要给统计与兜底留余量，所以默认 40。超过后剩余分片标记为 busy，留到下一轮，
 * 而不是让父调用在「Too many subrequests」里整片失败。
 */
const RUN_PARENT_SUBREQ_BUDGET = 40;
function runParentSubreqBudget(env) {
  const n = Number(env && env.RUN_PARENT_SUBREQ_BUDGET);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 200) : RUN_PARENT_SUBREQ_BUDGET;
}

/** 带超时的 fetch：自请求这一跳也要有上限，否则一个账号卡住会拖死整批 */
async function fetchWithTimeout(url, init = {}, timeoutMs = 30000, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 自请求优先走绑定到自身的 Service Binding（env.SELF）：
 * 不依赖 WORKER_URL / KV 学到的 origin，也不会被同 zone 路由或 1042 影响。
 * 没绑定时回落到普通 fetch。
 */
function selfFetchImpl(env) {
  if (env && env.SELF && typeof env.SELF.fetch === 'function') {
    return (url, init) => env.SELF.fetch(url, init);
  }
  return fetch;
}

/** KV 账号锁：best-effort（KV 最终一致，不能当强一致锁），用来降低并发轮换令牌的概率。
 *  KV TTL 比锁 exp 多 30 秒：防止时钟偏移导致锁还没过期键就先被回收。
 *  释放路径用 read-then-delete，有竞态但最坏情况只是锁提前过期，不会丢数据。
 *  真正的强一致需要 Durable Object，当前架构有意不用（需付费计划）。 */
async function withKvLock(kv, name, fn, ttlMs = 45000) {
  if (!kv) return { ok: true, value: await fn() };
  const key = 'lock:' + name;
  const token = randomHex(8);
  const now = Date.now();
  try {
    const raw = await kv.get(key);
    if (raw) {
      const cur = JSON.parse(raw);
      if (Number(cur.exp || 0) > now) return { ok: false, busy: true };
    }
  } catch {
    // 读不到不能假设没锁：宁可本次返回 busy，也不要和并发写者同时进临界区。
    return { ok: false, busy: true };
  }
  try {
    await kv.put(key, JSON.stringify({ token, exp: now + ttlMs }), {
      expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000) + 30),
    });
  } catch {
    // 写失败同样按 busy 处理：之前「写失败就继续」会让两个调用方都以为拿到了锁。
    return { ok: false, busy: true };
  }
  // 回读确认：KV 是最终一致的，put 之后立刻 get 可能仍返回旧的 null（缓存未刷新），
  // 这是正常现象，不能因此判成 busy —— 否则线上会误报「另一个任务正在处理该账号」，
  // 而且锁会残留到 TTL 过期（账号锁 5 分钟）。只有读回的值明确属于别的 token，
  // 才说明并发写者抢到了锁。
  try {
    const raw = await kv.get(key);
    if (raw) {
      let seen = '';
      try {
        seen = String((JSON.parse(raw) || {}).token || '');
      } catch {
        seen = '';
      }
      if (seen && seen !== token) return { ok: false, busy: true };
    }
  } catch {
    /* 读回失败按乐观成功处理：锁已经写入，让 finally 负责释放 */
  }
  try {
    return { ok: true, value: await fn() };
  } finally {
    try {
      const raw = await kv.get(key);
      let keep = false;
      if (raw) {
        try {
          keep = String((JSON.parse(raw) || {}).token || '') !== token;
        } catch {
          keep = false;
        }
      }
      // raw 为 null 很可能是缓存尚未刷新（刚 put 成功），直接尝试删除，避免锁残留 5 分钟
      if (!keep) await kv.delete(key);
    } catch { /* 释放失败等 TTL 过期 */ }
  }
}

export { RUN_BATCH_SIZE, RUN_BATCH_SIZE_DEFAULT, RUN_PARENT_SUBREQ_BUDGET, fetchWithTimeout, jwtExp, runBatchSize, runBatchTimeoutMs, runBudgetMs, runLockTtlMs, runParentSubreqBudget, runPool, selfFetchImpl, withKvLock };
