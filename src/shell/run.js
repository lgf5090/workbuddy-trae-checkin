/**
 * 批量执行：单平台 / 全部平台
 */
import { collectFreshFailures, commitFailureMarks, notifyRun } from '../core/notify.js';
import { logEvent, recordMetric, redactNotifyError } from '../lib/log.js';
import { runBudgetMs, runPool } from '../lib/runtime.js';
import { platformModules } from './env.js';

/** 以内部请求的方式驱动某个平台的 /api/run，拿到它的汇总 */
async function runPlatform(mod, env, origin, force) {
  // origin 缺失（刚部署、还没人登录过）时用占位域名走模块内部逻辑；
  // 模块里的自请求会失败并降级为直接执行，不会因为拿不到域名整批失败。
  const base = String(origin || '').trim() || 'http://internal';
  const target = new URL('/api/run' + (force ? '?force=1' : ''), base);
  const req = new Request(target.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Token': String(env.ADMIN_TOKEN || '') },
    body: '{}',
  });
  const res = await mod.fetch(req, env, { waitUntil() {} });
  const data = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
  return data;
}
async function runAll(env, origin, force, keys = null) {
  const startedAt = Date.now();
  const out = {};
  const all = platformModules(env);
  const picked = keys ? all.filter(([k]) => keys.includes(k)) : all;
  const deadline = Date.now() + runBudgetMs(env);
  // 四平台并行（并发 2）：串行时最坏总时长会超过 Cron 的 15 分钟墙钟。
  const done = await runPool(picked, 2, async ([key, mod, e]) => {
    if (Date.now() >= deadline) {
      return [key, { error: '本次运行时间预算已到，留到下一轮' }];
    }
    try {
      return [key, await runPlatform(mod, e, origin, force)];
    } catch (err) {
      return [key, { error: err.message || String(err) }];
    }
  });
  for (const [key, value] of done) out[key] = value;
  const result = {
    at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    ...out,
  };
  // 一次运行的汇总：只看单账号日志很难回答「这轮到底跑了多少、失败了几个」
  const brief = {};
  for (const [key, value] of Object.entries(out)) {
    brief[key] = value && value.error
      ? { error: value.error }
      : {
          accounts: Number(value?.accounts ?? value?.count ?? 0) || 0,
          checked: Number(value?.checked ?? 0) || 0,
          failed: Number(value?.failed ?? 0) || 0,
          cooling: Number(value?.cooling ?? 0) || 0,
        };
  }
  const hasError = Object.values(out).some((v) => v && v.error);
  const totals = { accounts: 0, checked: 0, failed: 0 };
  for (const b of Object.values(brief)) {
    if (b.error) continue;
    totals.accounts += b.accounts || 0;
    totals.checked += b.checked || 0;
    totals.failed += b.failed || 0;
  }
  const elapsed = Date.now() - startedAt;
  logEvent(env, hasError ? 'warn' : 'info', 'run.summary', {
    scope: keys ? keys.join(',') : 'all',
    ms: elapsed,
    platforms: brief,
  });
  recordMetric(
    env,
    'run',
    [keys ? keys.join(',') : 'all', hasError ? 'error' : 'ok'],
    [elapsed, totals.accounts, totals.checked, totals.failed]
  );
  // 通知放在最后：失败只记一笔，不能影响签到结果
  try {
    // 同一账号当天只推一次失败：08:40 补跑又失败时不再重复推送。
    // 标记要等至少一个渠道真正发出去之后才写，避免渠道抖动把当天的提醒永久吃掉。
    let pending = { fresh: 0, keys: [] };
    try {
      pending = await collectFreshFailures(env, result);
    } catch {
      // 去重读取失败：按「都是新的」处理，最多多推一次；没有 key 可落盘，下一轮仍会重试
      pending = { fresh: 1, keys: [] };
    }
    const n = await notifyRun(env, result, null, { failuresFresh: pending.fresh > 0 });
    if (n && n.errors) result.notifyError = n.errors;
    if (n && n.sent > 0) await commitFailureMarks(env, pending.keys);
  } catch (err) {
    result.notifyError = [redactNotifyError(env, String(err.message || err))];
  }
  if (result.notifyError && result.notifyError.length) {
    logEvent(env, 'warn', 'notify.failed', {
      count: result.notifyError.length,
      error: result.notifyError.join('；'),
    });
    recordMetric(env, 'notify', ['failed'], [result.notifyError.length]);
  }
  return result;
}

export { runAll, runPlatform };
