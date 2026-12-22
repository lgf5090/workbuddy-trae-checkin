/**
 * 全部签到分步任务：把一轮全部签到拆成多个 ~20s 的小步，任务状态存 KV，
 * 由控制台轮询或 /cron 自请求链继续推进，直到所有启用账号都拿到最终结果后才定稿并发通知。
 */
import { PLATFORM_KEYS } from '../config/platforms.js';
import { signSelfToken } from '../core/auth.js';
import { SELF_ORIGIN_KEY, normalizeSelfOrigin, readSelfOriginValue } from '../core/self-origin.js';
import { FAIL_STATES } from '../core/state.js';
import { randomHex } from '../lib/encoding.js';
import { friendlyError, logEvent } from '../lib/log.js';
import { fetchWithTimeout, selfFetchImpl, withKvLock } from '../lib/runtime.js';
import { finalizeRunNotifications, runAll } from './run.js';

/* ------------------------------------------------------------------ */
/* 全部签到分步任务                                                     */
/*                                                                     */
/* HTTP 触发的 waitUntil 在 Cloudflare 上只有约 30s 墙钟：以前 /api/run-all  */
/* 把整轮 5 平台截断在 25s，排在后面的账号全被标成 busy（不写 lastRun），   */
/* 手点「全部签到」永远只签完最前面几个账号。现在把一轮全部签到拆成多个     */
/* ~20s 的小步，任务状态存 KV，由控制台轮询或 /cron 自请求链继续推进，      */
/* 直到所有启用账号都拿到最终结果后才定稿并发通知。                        */
/* ------------------------------------------------------------------ */

const JOB_STEP_BUDGET_MS = 20000;
const RUN_JOB_ACTIVE_KEY = 'system:job:active';
const RUN_JOB_TTL_SEC = 6 * 3600;

/** 每一步的预算：默认 20s（给 waitUntil 的 ~30s 墙钟留出收尾 + 自请求续跑的余量）；可用环境变量微调 */
function runJobStepBudgetMs(env) {
  const v = Number(env && env.JOB_STEP_BUDGET_MS);
  if (Number.isFinite(v) && v >= 5000) return Math.min(Math.floor(v), 25000);
  return JOB_STEP_BUDGET_MS;
}
const JOB_ROW_RANK = {
  checked: 6, already: 5, skipped: 4,
  available: 3, wait: 3, pending: 3, confirming: 3, blocked: 3,
  inactive: 2, rate: 2, cooldown: 2,
  error: 1, token_dead: 1,
  busy: 0,
};

/** 合并同一账号在不同步骤里的结果：成功/已处理优先，busy 只是占位，不能盖掉真实结果 */
function mergeJobRow(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  if (next.state === 'busy') return prev;
  if (prev.state === 'busy') return next;
  const rp = JOB_ROW_RANK[String(prev.state || '')] ?? 0;
  const rn = JOB_ROW_RANK[String(next.state || '')] ?? 0;
  return rp > rn ? prev : next;
}

function summarizeJobPlatform(rows, at) {
  const results = rows;
  return {
    at,
    accounts: results.length,
    count: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => r.state === 'already' || r.state === 'skipped').length,
    failed: results.filter((r) => FAIL_STATES.has(String(r.state || ''))).length,
    cooling: results.filter((r) => ['rate', 'cooldown'].includes(r.state)).length,
    pending: results.filter((r) => r.state === 'pending' || r.state === 'confirming').length,
    skipped: results.filter((r) => r.state === 'skipped').length,
    busy: results.filter((r) => r.state === 'busy').length,
    results,
  };
}

async function resolveSelfOrigin(env) {
  let origin = normalizeSelfOrigin(env && env.WORKER_URL);
  if (!origin && env && env.KV) {
    try {
      origin = readSelfOriginValue(await env.KV.get(SELF_ORIGIN_KEY));
    } catch { /* 读不到按未学习处理 */ }
  }
  return origin || '';
}

/** 自请求链使用的 origin：绑定了 SELF Service Binding 时，用占位域名也能直达本 Worker */
function chainOriginFor(env, origin) {
  const o = String(origin || '').trim();
  if (o) return o;
  return env && env.SELF && typeof env.SELF.fetch === 'function' ? 'http://internal' : '';
}

/** 只保留合法的平台 key；null/空数组表示全部平台 */
function normalizeJobKeys(keys) {
  if (!Array.isArray(keys)) return null;
  const picked = PLATFORM_KEYS.filter((k) => keys.includes(k));
  return picked.length ? picked : null;
}

/** 创建（或复用正在运行的）分步签到任务，返回 jobId */
async function startRunAllJob(env, { force = false, source = 'ui', keys = null, cron = '' } = {}) {
  if (!env || !env.KV) return '';
  const startedAt = Date.now();
  const jobKeys = normalizeJobKeys(keys);
  try {
    const active = String((await env.KV.get(RUN_JOB_ACTIVE_KEY)) || '');
    if (active) {
      const raw = await env.KV.get('system:job:' + active);
      if (raw) {
        const j = JSON.parse(raw);
        const sameKeys = JSON.stringify(normalizeJobKeys(j && j.keys)) === JSON.stringify(jobKeys);
        const sameForce = !!j.force === !!force;
        if (j && j.status === 'running' && Date.now() - Number(j.updatedAt || j.at || 0) < 15 * 60 * 1000
          && sameKeys && sameForce) {
          return active;
        }
      }
    }
  } catch { /* 读不到就新建 */ }
  const jobId = randomHex(8);
  const job = {
    id: jobId,
    status: 'running',
    at: startedAt,
    startedAt,
    updatedAt: startedAt,
    force: !!force,
    source,
    ...(cron ? { cron: String(cron).slice(0, 64) } : {}),
    ...(jobKeys ? { keys: jobKeys } : {}),
    rounds: 0,
    stalls: 0,
    platforms: {},
    platformErrors: {},
    progress: { done: 0, total: 0 },
  };
  await env.KV.put('system:job:' + jobId, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC });
  await env.KV.put(RUN_JOB_ACTIVE_KEY, jobId, { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
  return jobId;
}

async function clearActiveJob(env, jobId) {
  try {
    if (!env.KV) return;
    if (String((await env.KV.get(RUN_JOB_ACTIVE_KEY)) || '') === String(jobId)) {
      await env.KV.delete(RUN_JOB_ACTIVE_KEY);
    }
  } catch { /* 清不掉等 TTL 过期 */ }
}

/**
 * 推进分步签到任务一小步（最多约 budgetMs 毫秒）。
 * - 每一步复用 runAll（平台内部分片自请求、按 metadata 提前跳过已签账号），天然幂等可续跑；
 * - 每个账号结果按优先级合并进任务状态；所有启用账号都有非 busy 结果才算完成，最后统一发一次通知；
 * - 同一 job 用 KV 租约锁保证同一时刻只有一步在跑（轮询与自请求链同时到达也不会重复执行）。
 */
async function advanceRunAllJob(env, origin, jobId, ctx, { budgetMs = 0 } = {}) {
  if (!env || !env.KV || !jobId) return null;
  const jobKey = 'system:job:' + jobId;
  const stepBudget = Math.max(5000, Math.min(Number(budgetMs) || runJobStepBudgetMs(env), 25000));
  const leaseTtl = stepBudget + 15000;
  const locked = await withKvLock(env.KV, 'job:' + jobId, async () => {
    const raw = await env.KV.get(jobKey);
    if (!raw) return null;
    let job;
    try { job = JSON.parse(raw); } catch { return null; }
    if (!job || job.status !== 'running') return job;
    if (!job.platforms || typeof job.platforms !== 'object') job.platforms = {};
    if (!job.platformErrors || typeof job.platformErrors !== 'object') job.platformErrors = {};
    const jobKeys = normalizeJobKeys(job.keys) || PLATFORM_KEYS;
    const keysArg = jobKeys.length === PLATFORM_KEYS.length ? null : jobKeys;
    const startedAt = Date.now();
    const deadline = startedAt + stepBudget;
    let stepRes;
    try {
      stepRes = await runAll(env, origin, !!job.force, keysArg, {
        deadline,
        ctx,
        notify: false,
        rotate: Number(job.rounds || 0),
      });
    } catch (e) {
      job.stalls = Number(job.stalls || 0) + 1;
      job.error = friendlyError(e) || String(e);
      job.updatedAt = Date.now();
      if (job.stalls >= 3) {
        job.status = 'error';
        await clearActiveJob(env, jobId);
      }
      await env.KV.put(jobKey, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
      return job;
    }

    job.rounds = Number(job.rounds || 0) + 1;
    const beforeDone = new Set();
    for (const rows of Object.values(job.platforms)) {
      for (const r of rows || []) if (r && r.state !== 'busy') beforeDone.add(String(r.id));
    }
    let lockedBusy = false;
    for (const key of jobKeys) {
      const pr = stepRes[key];
      if (!pr) continue;
      if (pr.locked === true) { lockedBusy = true; continue; }
      if (pr.error) {
        if (pr.deferred === true) continue; // 这轮预算没轮到该平台，留到下一步继续
        job.platformErrors[key] = String(pr.error).slice(0, 200);
        continue;
      }
      delete job.platformErrors[key];
      const map = new Map((job.platforms[key] || []).map((r) => [String(r.id), r]));
      for (const r of pr.results || []) {
        const id = String((r && r.id) || '');
        if (!id) continue;
        map.set(id, mergeJobRow(map.get(id), r));
      }
      job.platforms[key] = Array.from(map.values());
    }

    let done = 0, total = 0, busy = 0, progressed = false;
    for (const key of jobKeys) {
      for (const r of job.platforms[key] || []) {
        total++;
        if (r.state === 'busy') busy++;
        else {
          done++;
          if (!beforeDone.has(String(r.id))) progressed = true;
        }
      }
    }
    job.progress = { done, total };
    job.updatedAt = Date.now();
    if (progressed) job.stalls = 0;
    else if (!lockedBusy) job.stalls = Number(job.stalls || 0) + 1;
    delete job.error;

    const allHaveData = jobKeys.every((key) => Array.isArray(job.platforms[key]) || job.platformErrors[key]);
    const finished = (allHaveData && busy === 0) || Number(job.stalls || 0) >= 3 || job.rounds >= 30;
    if (finished) {
      const at = new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00');
      const result = { at };
      for (const key of jobKeys) {
        if (job.platformErrors[key]) result[key] = { error: job.platformErrors[key] };
        else if (Array.isArray(job.platforms[key])) result[key] = summarizeJobPlatform(job.platforms[key], at);
      }
      if (busy > 0) {
        job.warning = '有 ' + busy + ' 个账号本次未能处理完（上游响应慢或暂时不可用），已保留已有结果，稍后会自动重试';
        result.warning = job.warning;
      }
      job.status = 'done';
      job.result = result;
      job.updatedAt = Date.now();
      // 先把「已完成」状态落盘、释放 active 指针，再做通知这类慢操作：
      // 通知渠道超时不会把已完成的任务拖回 running（否则下一轮轮询会重复跑、重复通知）。
      await env.KV.put(jobKey, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
      await clearActiveJob(env, jobId);
      if (job.source === 'cron') {
        const counts = {};
        for (const key of jobKeys) {
          const v = result[key];
          counts[key] = v && !v.error ? v.count : undefined;
        }
        await env.KV.put('system:cron:last', JSON.stringify({
          at: job.startedAt || job.at || Date.now(),
          cron: job.cron || 'external',
          ok: true,
          ...(job.warning ? { warning: job.warning } : {}),
          result: counts,
        }), { expirationTtl: 7 * 86400 }).catch(() => null);
      }
      try { await finalizeRunNotifications(env, result); } catch { /* 通知失败不影响任务结果 */ }
      if (result.notifyError && result.notifyError.length) {
        job.updatedAt = Date.now();
        await env.KV.put(jobKey, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
      }
      return job;
    }
    await env.KV.put(jobKey, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
    return job;
  }, leaseTtl);
  return locked.busy ? null : locked.value;
}

/** 外部 /cron 的分步续跑：一步跑完后通过自请求唤起下一个 invocation 继续，直到任务完成 */
async function runCronJobChain(env, origin, jobId, ctx) {
  const job = await advanceRunAllJob(env, origin, jobId, ctx);
  if (!job || job.status !== 'running') return;
  // 没有可用 origin（没配 WORKER_URL 且还没学习到站点域名）时无法自请求续跑：
  // 本次先推进一步，下一次 /cron 调用会复用同一个 active 任务继续。
  if (!origin) return;
  const path = '/api/jobs/' + encodeURIComponent(jobId) + '/advance';
  try {
    const token = await signSelfToken(env, 'POST', path, '', 60000, origin);
    if (!token) return;
    const res = await fetchWithTimeout(origin + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': token },
      body: '',
    }, 8000, selfFetchImpl(env));
    await res.text().catch(() => null);
  } catch (e) {
    logEvent(env, 'warn', 'cron.chain_failed', { jobId, error: friendlyError(e) });
  }
}

export {
  RUN_JOB_ACTIVE_KEY,
  RUN_JOB_TTL_SEC,
  advanceRunAllJob,
  chainOriginFor,
  mergeJobRow,
  normalizeJobKeys,
  resolveSelfOrigin,
  runCronJobChain,
  runJobStepBudgetMs,
  startRunAllJob,
};