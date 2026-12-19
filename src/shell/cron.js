/**
 * Cron 调度
 */
import { SELF_ORIGIN_KEY, normalizeSelfOrigin, readSelfOriginValue } from '../core/self-origin.js';
import { logError, logEvent, recordMetric } from '../lib/log.js';
import { runBudgetMs } from '../lib/runtime.js';
import { runAll } from './run.js';

/**
 * Cron → 平台列表映射。
 * CRON_PLATFORMS='{"20 2 * * *":["qoder"]}'：只有列出的 Cron 才限定平台，
 * 没列到的 Cron 跑全部平台；显式给空数组表示这个 Cron 什么都不跑。
 * 未配置（或 JSON 写坏）时回退到历史硬编码规则：'20 2 * * *' 只跑 Qoder。
 * 返回 null 表示「全部平台」。
 */
function cronPlatforms(env, cron) {
  const raw = String((env && env.CRON_PLATFORMS) || '').trim();
  if (raw) {
    try {
      const map = JSON.parse(raw);
      const key = String(cron || '');
      if (map && typeof map === 'object' && Object.hasOwn(map, key)) {
        const v = map[key];
        return Array.isArray(v) ? v.filter((k) => typeof k === 'string') : null;
      }
      return null;
    } catch {
      /* JSON 写坏就按历史规则 */
    }
  }
  return String(cron || '') === '20 2 * * *' ? ['qoder'] : null;
}

/**
 * Cloudflare Cron Trigger 与外部 /cron 共用的一轮运行。
 * 结果写进 system:cron:last（/api/version 与统计页可见），调用方用 waitUntil 承接。
 */
async function runCronJob(env, cron, ctx = null, opts = {}) {
  const startedAt = Date.now();
  logEvent(env, 'info', 'cron.start', { cron });
  try {
    let origin = normalizeSelfOrigin(env.WORKER_URL);
    if (!origin && env.KV) {
      try {
        origin = readSelfOriginValue(await env.KV.get(SELF_ORIGIN_KEY));
      } catch {
        /* 读不到就让模块降级为直接执行 */
      }
    }
    // 北京 08:10（UTC 00:10）五个平台全跑；08:40（UTC 00:40）再补跑一轮，
    // 失败/待确认的账号会自动重试，已签的照旧跳过；北京 10:20（UTC 02:20）
    // 只补 Qoder，它的活动 10:00 后才下发。
    // 映射由 CRON_PLATFORMS 配置；没配时回退到「'20 2 * * *' 只跑 Qoder」。
    const keys = cronPlatforms(env, cron);
    const selfReady = !!(origin || (env.SELF && typeof env.SELF.fetch === 'function'));
    if (!selfReady) logEvent(env, 'warn', 'cron.no_self_origin', { cron });
    const rawDl = Number(opts && opts.deadline);
    const deadline = Number.isFinite(rawDl) && rawDl > 0 ? Math.min(startedAt + runBudgetMs(env), rawDl) : startedAt + runBudgetMs(env);
    const result = await runAll(env, origin, false, keys, { deadline, ctx });
    const elapsed = Date.now() - startedAt;
    const notifyErrors = (result.notifyError && result.notifyError.length) || 0;
    logEvent(env, 'info', 'cron.done', {
      cron,
      ms: elapsed,
      trae: result.trae && result.trae.count,
      wb: result.wb && result.wb.count,
      qoder: result.qoder && result.qoder.count,
      doubao: result.doubao && result.doubao.count,
      mm: result.mm && result.mm.count,
      notifyErrors,
    });
    recordMetric(env, 'cron', [cron, 'ok'], [elapsed, notifyErrors]);
    if (env.KV) {
      await env.KV.put('system:cron:last', JSON.stringify({
        at: startedAt,
        cron,
        ok: true,
        ...(selfReady ? {} : { warning: '未配置 WORKER_URL / SELF 且尚未学习到站点 origin：自请求可能不可用，仅本地处理首批账号' }),
        result: {
          trae: result.trae && result.trae.count,
          wb: result.wb && result.wb.count,
          qoder: result.qoder && result.qoder.count,
          doubao: result.doubao && result.doubao.count,
          mm: result.mm && result.mm.count,
        },
      }), { expirationTtl: 7 * 86400 }).catch(() => null);
    }
  } catch (e) {
    // 未预期的 rejection 不能只进 Cloudflare 日志：留一条 KV 状态，控制台可见
    logError(env, 'cron.error', e, { cron, ms: Date.now() - startedAt });
    recordMetric(env, 'cron', [cron, 'error'], [Date.now() - startedAt]);
    if (env.KV) {
      await env.KV.put('system:cron:last', JSON.stringify({
        at: startedAt,
        cron,
        ok: false,
        error: String((e && e.message) || e).slice(0, 300),
      }), { expirationTtl: 7 * 86400 }).catch(() => null);
    }
  }
}

export { cronPlatforms, runCronJob };
