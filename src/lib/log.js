/**
 * 结构化日志 / 运行指标 / 敏感信息脱敏
 */
import { oldMasterKeys } from './crypto.js';

function friendlyError(e) {
  const msg = String((e && e.message) || e || '').trim();
  if (/Too many subrequests/i.test(msg)) {
    return 'Worker 子请求数超限（单次调用限制），已停止本次运行；请减少单次账号数或稍后重试';
  }
  if (/1102|Worker exceeded resource limits/i.test(msg)) {
    return 'Worker 资源超限，已停止本次运行；请减少单次账号数或稍后重试';
  }
  return msg;
}

/**
 * 是否是「本次 invocation 级资源限制」错误（子请求数 / CPU / 循环调用 / 公网回环被拒），
 * 而不是账号或上游业务错误。
 * 这类异常不能写成账号的 lastState=error / lastRun / failStreak：
 * 否则一次调用资源耗尽会污染所有还没处理的账号，让它们看起来像「签到失败」，
 * 并把它们排进 failedToday 的单独重试队列，之后每轮都继续失败。
 */
function isRuntimeLimitError(e) {
  if (!e) return false;
  if (e.budgetTimeout === true) return true;
  const msg = String((e && e.message) || e || '');
  if (/Too many subrequests|Worker 子请求数超限|Worker exceeded resource limits|Worker 资源超限|worker tried to fetch|error code: 1042|Error 1102|Error 1019/i.test(msg)) return true;
  // 平台错误码 1102（CPU）/ 1019（循环调用）通常是附在 "Worker ..." 文案里的，单独数字不认，避免和上游业务码撞车
  return /\b(1102|1019)\b/.test(msg) && /worker|exceeded|invocation/i.test(msg);
}

/* ------------------------------------------------------------------ */
/* 结构化日志                                                          */
/*                                                                     */
/* 默认 info；LOG_LEVEL=silent 可整体关闭，debug/warn/error 按需调高。  */
/* 输出单行 JSON，Cloudflare Workers Logs 可直接按 event/platform 检索； */
/* 文本统一走 redactNotifyError，避免把令牌、Cookie、密钥打进日志。      */
/* ------------------------------------------------------------------ */

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function logLevelOf(env) {
  const v = String((env && env.LOG_LEVEL) || 'info').toLowerCase();
  return LOG_LEVELS[v] ? v : 'info';
}

/** 日志文本脱敏：环境密钥 + 常见认证头/Cookie/查询参数/JSON 字段，再截断 */
function logText(env, value) {
  let s = redactNotifyError(env, String(value ?? ''));
  s = s.replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>');
  s = s.replace(/\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\n]+/gi, '$1=<redacted>');
  s = s.replace(/\b(sessionid_ss|sessionid|access_token|refresh_token|clientsecret|device_key|token|password)=[^&\s;]+/gi, '$1=<redacted>');
  s = s.replace(/("(?:access_?token|refresh_?token|client_?secret|device_?key|api_?token|password|secret|authorization|cookie)"\s*:\s*")[^"]*(")/gi, '$1<redacted>$2');
  return s.slice(0, 500);
}

function logEvent(env, level, event, fields = {}) {
  const lv = LOG_LEVELS[level] ? level : 'info';
  if (LOG_LEVELS[lv] < LOG_LEVELS[logLevelOf(env)]) return;
  const line = { ts: new Date().toISOString(), level: lv, event: String(event || 'event') };
  const redact = (v) => logText(env, v);
  for (const [k, v] of Object.entries(fields || {})) {
    if (v == null) continue;
    // 字段名本身就是敏感字段（token/cookie/password…）时整条丢弃
    if (INSPECT_SENSITIVE.test(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean') line[k] = v;
    else if (typeof v === 'string') line[k] = redact(v);
    else line[k] = sanitizeInspect(v, 0, redact);
  }
  try {
    const text = JSON.stringify(line);
    if (lv === 'error') console.error(text);
    else if (lv === 'warn') console.warn(text);
    else console.log(text);
  } catch { /* 日志不能影响业务 */ }
}

function logError(env, event, err, fields = {}) {
  logEvent(env, 'error', event, {
    ...fields,
    error: String((err && (err.stack || err.message)) || err || ''),
  });
}

/* ------------------------------------------------------------------ */
/* 运行指标（可选）                                                    */
/*                                                                     */
/* 绑定 Analytics Engine 后，每次签到/运行/Cron 写一个数据点：          */
/*   index  = 事件名                                                   */
/*   blob1  = 事件名，blob2 = 平台/范围，blob3 = 状态                  */
/*   double1 = 耗时 ms，double2 = 账号数，double3 = 成功数，           */
/*   double4 = 失败数（不同事件按调用方约定使用）                       */
/* 没绑定 METRICS 时自动 no-op，不占 KV 写配额。                       */
/* ------------------------------------------------------------------ */

function recordMetric(env, name, blobs = [], doubles = []) {
  const ae = env && env.METRICS;
  if (!ae || typeof ae.writeDataPoint !== 'function') return;
  try {
    ae.writeDataPoint({
      indexes: [String(name).slice(0, 96)],
      blobs: [String(name), ...blobs.map((x) => String(x ?? '').slice(0, 96))].slice(0, 20),
      doubles: doubles
        .map((x) => {
          const n = Number(x);
          return Number.isFinite(n) ? n : 0;
        })
        .slice(0, 20),
    });
  } catch { /* 指标是旁路，失败不影响签到 */ }
}

/**
 * 诊断接口回显上游 JSON 前先裁剪：
 *   - 不返回 token/cookie/secret 一类字段；
 *   - 字符串截断、数组限量、层级限深，避免一次诊断把整包原始数据吐出来。
 * 保留结构足够定位字段问题，又不至于把敏感内容或超大响应带到页面。
 */
const INSPECT_SENSITIVE = /authorization|cookie|token|secret|password|credential|privatekey|session|csrf|open_?id|email|uid|phone|machinecode|machineid|machinetype|verifier|nonce|api_?key|accesskey|signature|\bjwt\b|bearer/i;
function sanitizeInspect(value, depth = 0, redactFn = null) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = redactFn ? redactFn(value) : value;
    return s.length > 300 ? s.slice(0, 298) + '…' : s;
  }
  if (depth >= 5) return '[深度截断]';
  if (Array.isArray(value)) {
    const out = value.slice(0, 20).map((v) => sanitizeInspect(v, depth + 1, redactFn));
    if (value.length > 20) out.push('[还有 ' + (value.length - 20) + ' 条]');
    return out;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (INSPECT_SENSITIVE.test(k)) continue;
      out[k] = sanitizeInspect(v, depth + 1, redactFn);
    }
    return out;
  }
  return String(value);
}
/** 通知错误脱敏：Telegram Bot Token、环境密钥与渠道运行期密钥（如 Bark Key / Email Token） */
function redactNotifyError(env, raw, ch = null) {
  let s = String(raw || '');
  s = s.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>');
  s = s.replace(/([?&](?:key|token|secret|api[_-]?token|client[_-]?secret)=)[^&\s]+/gi, '$1<redacted>');
  for (const name of [
    'ADMIN_TOKEN', 'CRON_SECRET', 'INTERNAL_SECRET', 'MASTER_KEY', 'SESSION_SECRET',
    'TG_BOT_TOKEN', 'QQ_APP_SECRET', 'BARK_KEY', 'CF_EMAIL_API_TOKEN',
  ]) {
    const v = String((env && env[name]) || '');
    if (v.length >= 6) s = s.split(v).join('<redacted>');
  }
  for (const oldKey of oldMasterKeys(env)) {
    if (oldKey.length >= 6) s = s.split(oldKey).join('<redacted>');
  }
  if (ch) {
    for (const v of [ch.telegram?.token, ch.qq?.secret, ch.bark?.key, ch.email?.apiToken]) {
      const sv = String(v || '');
      if (sv.length >= 6) s = s.split(sv).join('<redacted>');
    }
  }
  return s.slice(0, 500);
}

export { INSPECT_SENSITIVE, LOG_LEVELS, friendlyError, isRuntimeLimitError, logError, logEvent, logLevelOf, logText, recordMetric, redactNotifyError, sanitizeInspect };
