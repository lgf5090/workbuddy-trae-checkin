/**
 * 外壳：绑定适配（KV 前缀隔离）/ 平台模块清单 / 全局启停
 */
import { trustedCtx } from '../core/auth.js';
import { PLATFORM_KEYS } from '../config/platforms.js';
import { friendlyError } from '../lib/log.js';
import { Doubao } from '../platforms/doubao.js';
import { MiniMax } from '../platforms/minimax.js';
import { Qoder } from '../platforms/qoder.js';
import { Trae } from '../platforms/trae.js';
import { WorkBuddy } from '../platforms/workbuddy.js';

/* ================================================================== */
/* 模块五：外壳 —— 绑定适配 / 路由分发 / 控制台 */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* 外壳                                                                */
/*                                                                     */
/* 只做三件事：                                                        */
/*   1. 把共享绑定翻译成两个模块各自认识的 env（KV 按前缀隔离）          */
/*   2. 按路径前缀把请求分发给对应模块                                  */
/*   3. 渲染控制台页面，并提供跨平台的汇总与批量签到                    */
/* ------------------------------------------------------------------ */

/* ---------------- 绑定适配 ---------------- */

/** KV 操作偶尔会瞬时失败（Cloudflare 边缘节点抖动 / 单键写频率限制），给一次重试机会 */
async function kvRetry(fn) {
  try {
    return await fn();
  } catch (e) {
    const msg = String(e.message || e);
    // 大小写不敏感，并覆盖 429/限流措辞；同一个键每秒只能写一次，等 1 秒再重试
    if (/too many requests|rate.?limit|429|internal error/i.test(msg)) {
      await new Promise((r) => setTimeout(r, 1000));
      return await fn();
    }
    throw e;
  }
}

/** 把共享 KV 包装成带前缀的视图，各平台互不越界 */
function kvScope(kv, prefix) {
  const strip = (keys) => (keys || []).map((x) => ({ ...x, name: String(x.name).slice(prefix.length) }));
  return {
    async get(k, o) {
      return kvRetry(() => kv.get(prefix + k, o));
    },
    async put(k, v, o) {
      return kvRetry(() => kv.put(prefix + k, v, o));
    },
    async delete(k) {
      return kvRetry(() => kv.delete(prefix + k));
    },
    async list(o = {}) {
      return kvRetry(async () => {
        const r = await kv.list({ ...o, prefix: prefix + (o.prefix || '') });
        return { ...r, keys: strip(r.keys) };
      });
    },
  };
}

/** 没绑 KV 时给出一个会说话的桩，而不是 undefined 引发的 TypeError */
function missingKV(hint) {
  const boom = () => {
    throw new Error(hint);
  };
  return { get: boom, put: boom, delete: boom, list: boom };
}

function kvFor(env, prefix) {
  if (env.KV) return kvScope(env.KV, prefix);
  return missingKV('未绑定 KV：请给 Worker 添加一个 KV 命名空间，变量名填 KV');
}

function traeEnv(env) {
  return {
    TRAE_KV: kvFor(env, 'trae:'),
    TRAE_MASTER_KEY: env.MASTER_KEY,
    MASTER_KEY_OLD: env.MASTER_KEY_OLD,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    INTERNAL_SECRET: env.INTERNAL_SECRET,
    // 与外壳保持同一套签名/预算配置：父调用用 SESSION_SECRET 签的内部令牌，
    // 模块也要能用它验签，否则只配 SESSION_SECRET 的部署分片自请求全部 401。
    SESSION_SECRET: env.SESSION_SECRET,
    RUN_BUDGET_MS: env.RUN_BUDGET_MS,
    RUN_BATCH_SIZE: env.RUN_BATCH_SIZE,
    RUN_BATCH_SIZE_BY_PLATFORM: env.RUN_BATCH_SIZE_BY_PLATFORM,
    RUN_PARENT_SUBREQ_BUDGET: env.RUN_PARENT_SUBREQ_BUDGET,
    LOG_LEVEL: env.LOG_LEVEL,
    METRICS: env.METRICS,
    SELF: env.SELF,
  };
}

function wbEnv(env) {
  return {
    WB_KV: kvFor(env, 'wb:'),
    WB_MASTER_KEY: env.MASTER_KEY,
    MASTER_KEY_OLD: env.MASTER_KEY_OLD,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    INTERNAL_SECRET: env.INTERNAL_SECRET,
    SESSION_SECRET: env.SESSION_SECRET,
    RUN_BUDGET_MS: env.RUN_BUDGET_MS,
    RUN_BATCH_SIZE: env.RUN_BATCH_SIZE,
    RUN_BATCH_SIZE_BY_PLATFORM: env.RUN_BATCH_SIZE_BY_PLATFORM,
    RUN_PARENT_SUBREQ_BUDGET: env.RUN_PARENT_SUBREQ_BUDGET,
    LOG_LEVEL: env.LOG_LEVEL,
    METRICS: env.METRICS,
    SELF: env.SELF,
  };
}

function qoderEnv(env) {
  return {
    QODER_KV: kvFor(env, 'qoder:'),
    QODER_MASTER_KEY: env.MASTER_KEY,
    MASTER_KEY_OLD: env.MASTER_KEY_OLD,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    INTERNAL_SECRET: env.INTERNAL_SECRET,
    SESSION_SECRET: env.SESSION_SECRET,
    RUN_BUDGET_MS: env.RUN_BUDGET_MS,
    RUN_BATCH_SIZE: env.RUN_BATCH_SIZE,
    RUN_BATCH_SIZE_BY_PLATFORM: env.RUN_BATCH_SIZE_BY_PLATFORM,
    RUN_PARENT_SUBREQ_BUDGET: env.RUN_PARENT_SUBREQ_BUDGET,
    LOG_LEVEL: env.LOG_LEVEL,
    METRICS: env.METRICS,
    SELF: env.SELF,
    // 设备身份（可选）：让请求来自一台真实客户端。国际版必需，国内版不校验。
    // 由本机 Qoder 客户端 / qodercli 的 runtime-info 组件生成，Worker 造不出来。
    // 两个地区用各自客户端生成的身份；带 _INTL / _CN 的优先，未配置时回落到通用名。
    QODER_MACHINE_TOKEN: env.QODER_MACHINE_TOKEN,
    QODER_MACHINE_CODE: env.QODER_MACHINE_CODE,
    QODER_MACHINE_TYPE: env.QODER_MACHINE_TYPE,
    QODER_MACHINE_ID: env.QODER_MACHINE_ID,
    QODER_MACHINE_TOKEN_CN: env.QODER_MACHINE_TOKEN_CN,
    QODER_MACHINE_CODE_CN: env.QODER_MACHINE_CODE_CN,
    QODER_MACHINE_TYPE_CN: env.QODER_MACHINE_TYPE_CN,
    QODER_MACHINE_ID_CN: env.QODER_MACHINE_ID_CN,
    QODER_MACHINE_TOKEN_INTL: env.QODER_MACHINE_TOKEN_INTL,
    QODER_MACHINE_CODE_INTL: env.QODER_MACHINE_CODE_INTL,
    QODER_MACHINE_TYPE_INTL: env.QODER_MACHINE_TYPE_INTL,
    QODER_MACHINE_ID_INTL: env.QODER_MACHINE_ID_INTL,
    // 客户端版本（可选）：不配时用 CLIENT_VERSION；客户端升级后活动被门控时再覆盖。
    QODER_CLIENT_VERSION: env.QODER_CLIENT_VERSION,
    QODER_CLIENT_VERSION_CN: env.QODER_CLIENT_VERSION_CN,
    QODER_CLIENT_VERSION_INTL: env.QODER_CLIENT_VERSION_INTL,
    // 只把变量名带进模块，用来在控制台里排查「名字拼错 / 加到别的 Worker 上了」。
    QODER_ENV_KEYS: Object.keys(env || {}).filter((k) => k.startsWith('QODER_')).sort(),
  };
}

/* ---------------- 通用响应与鉴权 ---------------- */

function doubaoEnv(env) {
  return {
    DOUBAO_KV: kvFor(env, 'doubao:'),
    DOUBAO_MASTER_KEY: env.MASTER_KEY,
    MASTER_KEY_OLD: env.MASTER_KEY_OLD,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    INTERNAL_SECRET: env.INTERNAL_SECRET,
    SESSION_SECRET: env.SESSION_SECRET,
    RUN_BUDGET_MS: env.RUN_BUDGET_MS,
    RUN_BATCH_SIZE: env.RUN_BATCH_SIZE,
    RUN_BATCH_SIZE_BY_PLATFORM: env.RUN_BATCH_SIZE_BY_PLATFORM,
    RUN_PARENT_SUBREQ_BUDGET: env.RUN_PARENT_SUBREQ_BUDGET,
    LOG_LEVEL: env.LOG_LEVEL,
    METRICS: env.METRICS,
    SELF: env.SELF,
  };
}
const PLATFORM_RUNTIME = {
  trae: [Trae, traeEnv],
  wb: [WorkBuddy, wbEnv],
  qoder: [Qoder, qoderEnv],
  doubao: [Doubao, doubaoEnv],
  mm: [MiniMax, mmEnv],
};

function mmEnv(env) {
  return {
    MM_KV: kvFor(env, 'mm:'),
    MM_MASTER_KEY: env.MASTER_KEY,
    MASTER_KEY_OLD: env.MASTER_KEY_OLD,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    INTERNAL_SECRET: env.INTERNAL_SECRET,
    SESSION_SECRET: env.SESSION_SECRET,
    RUN_BUDGET_MS: env.RUN_BUDGET_MS,
    RUN_BATCH_SIZE: env.RUN_BATCH_SIZE,
    RUN_BATCH_SIZE_BY_PLATFORM: env.RUN_BATCH_SIZE_BY_PLATFORM,
    RUN_PARENT_SUBREQ_BUDGET: env.RUN_PARENT_SUBREQ_BUDGET,
    LOG_LEVEL: env.LOG_LEVEL,
    METRICS: env.METRICS,
    SELF: env.SELF,
    MINIMAX_DESKTOP_VERSION: env.MINIMAX_DESKTOP_VERSION,
  };
}

function platformModules(env) {
  return PLATFORM_KEYS.map((key) => [key, PLATFORM_RUNTIME[key][0], PLATFORM_RUNTIME[key][1](env)]);
}

/** 全局启停：依次调用各平台的 /api/enable（进程内受信调用） */
async function setAllAccountsEnabled(env, ctx, enabled) {
  const out = {};
  for (const [key, mod, e] of platformModules(env)) {
    try {
      const req = new Request('https://internal/api/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true, enabled }),
      });
      const res = await mod.fetch(req, e, trustedCtx(ctx));
      out[key] = await res.json();
    } catch (err) {
      out[key] = { error: friendlyError(err) };
    }
  }
  return out;
}

export { PLATFORM_RUNTIME, doubaoEnv, kvFor, kvRetry, kvScope, missingKV, mmEnv, platformModules, qoderEnv, setAllAccountsEnabled, traeEnv, wbEnv };
