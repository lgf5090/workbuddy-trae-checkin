/**
 * Trae + WorkBuddy + Qoder + 豆包 + MiniMax Code 每日签到 —— Cloudflare Worker（单文件）
 *
 * 一个 Worker 同时管理五个平台的每日签到：一套部署、一个控制台、一条定时任务。
 * 五个平台各自独立完成登录态维护与签到，账号数据存在同一个 KV 里，
 * 按 trae: / wb: / qoder: / doubao: / mm: 前缀隔离，互不干扰。
 *
 * 代码结构：
 *   0. 平台共用管道   账号存储（加密/AAD/metadata 摘要）、列表、改名删除、
 *                     单账号自请求、批量执行、每日统计、模块路由与鉴权
 *   1. Trae 模块      设备身份、抖音扫码授权、签到与积分查询（国内版）
 *   2. WorkBuddy 模块 扫码授权、令牌轮换、签到（国内版 / 国际版）
 *   3. Qoder 模块     设备授权（PKCE）、令牌续期、活动领取（国内版 / 国际版）
 *   4. 豆包模块       Cookie 登录、活动查询、可选领取（豆包 / 豆包工作）
 *   5. MiniMax 模块   OAuth 设备码（PKCE）、令牌轮换、MD5 签名签到（国内版 / 国际版）
 *   6. 外壳           绑定适配 + 路由分发 + 控制台页面 + 积分统计
 *
 * 五个平台只实现自己的签到业务（设备签名、令牌轮换、Cookie 等），
 * 外围管道由 makePlatformKit 统一提供，改一处五个平台一起生效。
 *
 * 签到策略：
 *   默认「先查后签」——本地记着今天已签、或服务端状态已是 checked，就直接跳过，
 *   不再提交 claim；只有「强制重签」才会忽略这些判断重新提交一次。
 *   每次运行的结果会按天写进 stat:YYYY-MM-DD（旧版整月键继续兼容读取），
 *   统计页只读这份记录，不额外打平台接口。
 *
 * 环境绑定（五个平台共用一个 KV，按 trae: / wb: / qoder: / doubao: / mm: 前缀隔离）：
 *
 *   KV 绑定    KV              （一个命名空间即可）
 *   Secret     MASTER_KEY      32 字节随机值的 base64，五个平台共用
 *   Secret     MASTER_KEY_OLD  （仅轮换期）旧主密钥，逗号分隔多个，只用于解密；
 *                              迁移完成后删除，见 POST /api/maintenance/rekey
 *   Secret     ADMIN_TOKEN     控制台登录密码
 *   Secret     CRON_SECRET     /cron 专用口令（必填，不再回退 ADMIN_TOKEN）
 *   Secret     INTERNAL_SECRET （可选）模块间自请求的独立口令；配置后网络上不再传 ADMIN_TOKEN
 *   Secret     SESSION_SECRET  （可选）会话令牌签名密钥；不配时用 ADMIN_TOKEN，换密码即失效
 *   Variable   WORKER_URL      （可选，推荐）部署后的完整地址，cron 自请求用它，避免从 KV 学 origin
 *   Variable   RUN_BUDGET_MS   （可选）单次批量/Cron 时间预算，默认 240000
 *   Variable   RUN_BATCH_SIZE  （可选）每个分片自请求处理的账号数，默认 6
 *   Variable   QQ_DAILY_LIMIT  （可选）QQ 主动消息每日上限，默认 3
 *   Variable   TG_* / QQ_* / BARK_* / CF_EMAIL_*   通知渠道默认值（也可以只在页面里配）
 *   Variable   QODER_MACHINE_* Qoder 设备身份（国际版需要，见 qoderEnv）
 *   Variable   MINIMAX_DESKTOP_VERSION MiniMax Code 客户端版本号（签到签名用，默认 3.1.19）
 *
 * 只认这几个名字，不需要按平台拆成多份绑定。
 *
 * 路由：
 *   /                     控制台（Trae / WorkBuddy / Qoder / 豆包 / MiniMax Code / 统计 六个标签页）
 *   /app.css /app.js      控制台静态资源（长缓存，内容哈希版本）
 *   /cron                 定时入口，五个平台依次签到（只接受 POST + X-Cron-Secret）
 *   /api/ping             密码校验；成功签发 12 小时 HttpOnly 会话 Cookie（按 IP 限流）
 *   /api/run-all          五个平台一起签
 *   /api/stats?days=30    积分统计（只读 KV，不触发平台请求）
 *   /trae/api/*           Trae 的管理接口（含 run-one 单账号签到）
 *   /wb/api/*             WorkBuddy 的管理接口（含 run-one）
 *   /qoder/api/*          Qoder 的管理接口（含 run-one）
 *   /doubao/api/*         豆包 / 豆包工作的管理接口（含 run-one）
 *   /mm/api/*             MiniMax Code 的管理接口（含 run-one）
 *   /oauth/callback       已移除（旧流程遗留的未鉴权入口，扫码登录只走 /trae/api/login/claim）
 *
 * Cron 配置（Cloudflare 的 cron 走 UTC，比北京时间慢 8 小时）：
 *   北京 08:10 = UTC 00:10    crons = ["10 0 * * *"]
 *   北京 08:40 = UTC 00:40    crons = ["40 0 * * *"]   ← 失败账号自动补跑一轮
 *   北京 10:20 = UTC 02:20    crons = ["20 2 * * *"]   ← 给 Qoder 补的一轮
 * 第一轮把五个平台各跑一遍；08:40 再把当天没签上的重试一次（已签的自动跳过）；
 * Qoder 的活动每天 10:00 后才下发，所以最后一轮只跑 Qoder（外壳按 event.cron 区分）。
 * 签到本身是幂等的（今天签过就跳过），想多兜几次只是在数组里多加一条时间。
 */


/* ================================================================== */
/* 共享工具：编码 / 加密 / KV / 认证（各模块复用，避免重复）            */
/* ================================================================== */

const _enc = new TextEncoder();
const _dec = new TextDecoder();

const B64_CHUNK = 8192;
function b64encode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  // 按 8KB 分块 String.fromCharCode.apply：远低于引擎参数上限，避免逐字节 += 拼出 cons string 再被 btoa 整段展平
  let s = '';
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + B64_CHUNK));
  }
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(String(str).replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncode(buf) {
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

function randomId(bytes = 12) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomHex(bytes = 16) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

const bjDay = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);

/* MD5：MiniMax Code 的签到签名需要 MD5，Web Crypto 不提供，这里用纯 JS 实现 */
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = (() => {
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  return k;
})();
function md5Hex(input) {
  const bytes = typeof input === 'string' ? _enc.encode(input) : new Uint8Array(input);
  const len = bytes.length;
  const totalLen = (((len + 8) >> 6) + 1) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  const bits = len * 8;
  dv.setUint32(totalLen - 8, bits >>> 0, true);
  dv.setUint32(totalLen - 4, Math.floor(bits / 0x100000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const s = MD5_S[i];
      B = (B + (((F << s) | (F >>> (32 - s))) >>> 0)) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  let hex = '';
  for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, '0');
  return hex;
}

/* ------------------------------------------------------------------ */
/* 上游客户端版本号                                                    */
/*                                                                     */
/* 这几个值都是从官方客户端抓包得到的，客户端一升级就可能失效：          */
/*   Trae   x-app-version / ClientVersion / IDEVersion / UA            */
/*   Qoder  cosy-version（活动是否下发按它门控）                        */
/*   豆包   pc_version / runtime_version                               */
/* 统一放在这里，改一处就够；Qoder 额外支持环境变量覆盖（见下）。        */
/* ------------------------------------------------------------------ */

const UPSTREAM_VERSIONS = {
  trae: { ide: '1.107.1', oauthApp: '3.3.100', oauthPlugin: '2.3.83560' },
  // WorkBuddy 国际版 v5.12.5 起上线签到领积分，请求需要带上客户端版本号；
  // UA 与 X-Client-Version 共用同一版本，客户端升级时改这里即可。
  wb: {
    client: '5.12.5',
    cli: '2.181.0',
    ua: 'workbuddy-ai/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0',
  },
  qoder: { client: '0.4.8', poll: '1.0.1', pollClientType: '5' },
  // 豆包电脑版 2.36.10 抓包：pc_version / runtime_version / chromium_version / aid
  // 必须与官方客户端一致；签到活动按 aid=582478 + 完整桌面 query 下发 daily_signin。
  doubao: {
    client: '2.36.10',
    runtime: '3.46.3',
    chromium: '147.0.7727.149',
    aid: '582478',
    channel: 'win',
    versionCode: '20800',
  },
  // MiniMax Code：桌面端版本号参与签到请求签名，可用 MINIMAX_DESKTOP_VERSION 覆盖
  minimax: { desktop: '3.1.19' },
};

/* 平台注册表：后端路由/统计/导出/通知与前端列表共用同一份清单，避免各处硬编码漂移 */
const PLATFORMS = [
  { key: 'trae', label: 'Trae', prefix: 'trae:', info: 'trae-signin/v1/account' },
  { key: 'wb', label: 'WorkBuddy', prefix: 'wb:', info: 'wb-signin/v1/account' },
  { key: 'qoder', label: 'Qoder', prefix: 'qoder:', info: 'qoder-signin/v1/account' },
  { key: 'doubao', label: '豆包', prefix: 'doubao:', info: 'doubao-signin/v1/account' },
  { key: 'mm', label: 'MiniMax Code', prefix: 'mm:', info: 'minimax-signin/v1/account' },
];
const PLATFORM_KEYS = PLATFORMS.map((p) => p.key);
const PLATFORM_LABEL = Object.fromEntries(PLATFORMS.map((p) => [p.key, p.label]));

/** MiniMax Code 桌面端版本：环境变量优先 */
function minimaxDesktopVersion(env) {
  return String((env && env.MINIMAX_DESKTOP_VERSION) || UPSTREAM_VERSIONS.minimax.desktop).trim();
}

/** Qoder 客户端自报版本：两个地区可能不同，环境变量优先（客户端升级后活动被门控时改这里） */
function clientVersionOf(env, region) {
  const sfx = region.key === 'intl' ? '_INTL' : '_CN';
  return String(
    (env && (env['QODER_CLIENT_VERSION' + sfx] || env.QODER_CLIENT_VERSION)) || UPSTREAM_VERSIONS.qoder.client
  ).trim();
}

/** 当前生效的上游版本：给 /api/version 用，方便和真实客户端比对 */
function effectiveVersions(env) {
  return {
    trae: {
      ide: UPSTREAM_VERSIONS.trae.ide,
      oauthApp: UPSTREAM_VERSIONS.trae.oauthApp,
      oauthPlugin: UPSTREAM_VERSIONS.trae.oauthPlugin,
    },
    wb: {
      ua: UPSTREAM_VERSIONS.wb.ua,
      client: UPSTREAM_VERSIONS.wb.client,
      cli: UPSTREAM_VERSIONS.wb.cli,
    },
    qoder: {
      cn: clientVersionOf(env, { key: 'cn' }),
      intl: clientVersionOf(env, { key: 'intl' }),
      poll: UPSTREAM_VERSIONS.qoder.poll,
      pollClientType: UPSTREAM_VERSIONS.qoder.pollClientType,
    },
    doubao: {
      client: UPSTREAM_VERSIONS.doubao.client,
      runtime: UPSTREAM_VERSIONS.doubao.runtime,
      chromium: UPSTREAM_VERSIONS.doubao.chromium,
      aid: UPSTREAM_VERSIONS.doubao.aid,
      // 账号记录里的旧 clientVersion 已不再使用，请求统一用上面的全局值。
    },
    minimax: {
      desktop: minimaxDesktopVersion(env),
    },
  };
}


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
 * 一次自请求最多处理几个账号。
 * 子调用各自拥有独立的 50 子请求配额，所以分片大小要看「每账号请求数 × 账号数」：
 *   Trae 走 checked 路径是 status → 签到前余额 → claim → status → 签到后余额
 *   （必要时再查一次）共 5~8 个，刷新令牌再加 1~3 个，5xx 还会重试一次，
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
 * 父调用一次运行最多发多少个分片自请求（也是单次调用里嵌套 Worker 调用的上限）。
 * - 免费版单次调用只有 50 个子请求；
 * - Service Binding / 自请求还有「单请求最多 32 次 Worker 调用」的平台硬上限（每个分片算 1 次，
 *   父调用自身占 1 次，通知与统计还要留余量），因此封顶 24，环境变量也不允许调高；
 * 超出预算的分片标记为 busy，交给下一步/下一轮继续，而不是在单个父调用里堆几十个子 Worker 调用。
 */
const RUN_PARENT_SUBREQ_BUDGET = 24;
function runParentSubreqBudget(env) {
  const n = Number(env && env.RUN_PARENT_SUBREQ_BUDGET);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 24) : RUN_PARENT_SUBREQ_BUDGET;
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

const QR_IMAGE_HOSTS = ['byteimg.com', 'douyinpic.com', 'bytedance.com', 'bytecdn.cn', 'doubao.com', 'pstatp.com', 'snssdk.com'];
const QR_ALLOWED_MIMES = /^image\/(png|jpeg|jpg|webp|gif)$/;

/** 按字节上限流式读取响应体，避免 OOM / 超大响应 */
async function readBytesBounded(res, maxBytes, tooBigMsg = '响应体过大') {
  const cl = Number(res.headers.get('content-length') || 0);
  if (cl > maxBytes) throw new Error(tooBigMsg);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(tooBigMsg);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => null);
        throw new Error(tooBigMsg);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** 有界读取响应文本，防止异常上游返回超大响应耗尽 Worker 内存 */
async function readResponseTextBounded(res, limit = 512 * 1024) {
  const cl = Number(res.headers && res.headers.get('content-length') || 0);
  if (cl > limit) {
    try { res.body?.cancel?.(); } catch {}
    throw new Error('响应体过大');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await readResponseTextBounded(res, 1024 * 1024);
    if (_enc.encode(text).length > limit) throw new Error('响应体过大');
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch {}
        throw new Error('响应体过大');
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return _dec.decode(buf);
}

/** 把上游二维码图片统一转成 data URL：避免外链图片被页面 CSP（img-src 'self' data:）拦截 */
async function normalizeQrImage(image) {
  const raw = String(image || '').trim();
  if (!raw) return '';
  if (/^data:image\//i.test(raw)) {
    const m = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
    if (!m || !QR_ALLOWED_MIMES.test(m[1].toLowerCase())) throw new Error('不支持的二维码图片格式');
    if (raw.length > 720 * 1024) throw new Error('二维码图片过大');
    return raw;
  }
  if (!/^https?:\/\//i.test(raw)) {
    if (raw.length > 700 * 1024 || !/^[A-Za-z0-9+/=\s_-]+$/.test(raw)) throw new Error('二维码图片格式不合法');
    return 'data:image/png;base64,' + raw.replace(/\s+/g, '');
  }
  let u;
  try { u = new URL(raw); } catch { throw new Error('二维码地址不合法'); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('二维码地址必须使用 HTTPS');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!QR_IMAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h))) {
    throw new Error('二维码图片域名不在白名单内');
  }
  const res = await fetchWithTimeout(raw, { redirect: 'manual' }, 8000);
  if (res.status >= 300 && res.status < 400) {
    try { res.body?.cancel?.(); } catch {}
    throw new Error('二维码图片不允许重定向');
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!QR_ALLOWED_MIMES.test(ct)) throw new Error('返回内容不是图片');
  const buf = await readBytesBounded(res, 512 * 1024, '二维码图片过大或为空');
  if (!buf.length) throw new Error('二维码图片过大或为空');
  return 'data:' + ct + ';base64,' + b64encode(buf);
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
    } catch (e) {
      // 释放失败会让锁残留到 TTL 过期（账号锁 5 分钟），必须留痕便于排查
      console.warn('[kv_lock] release_failed', name, String((e && e.message) || e));
    }
  }
}

/** 把运行时的英文限流错误翻成用户能看懂的话；其它错误原样返回 */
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
 * 是否属于「本次 invocation 的资源/平台限制」类异常（子请求数超限、1102 CPU、循环 fetch 等）。
 * 这类异常跟账号本身无关：不能写进账号的 lastState / failStreak / lastRun，
 * 只能把账号标成 busy 留到下一轮；否则 UI 会把正常账号显示成「签到失败」，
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

/* 节流的旁路告警：同一 tag 每 isolate 每分钟最多一条，避免日志风暴本身消耗 CPU */
const _warnThrottle = new Map();
function warnThrottled(env, tag, event, err, fields = {}) {
  const now = Date.now();
  if (now - (_warnThrottle.get(tag) || 0) < 60000) return;
  if (_warnThrottle.size > 64) _warnThrottle.clear();
  _warnThrottle.set(tag, now);
  logEvent(env, 'warn', event, { ...fields, error: String((err && err.message) || err || '') });
}

/** 稳定的短哈希：页面/静态资源 ETag 用 */
function hashHex(str) {
  let h = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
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

/* MASTER_KEY 的 importKey 结果按 key 字符串缓存：每个 isolate 只导入一次，避免每条记录都重复做 */
const _masterKeyCache = new Map();
async function _importMasterKey(masterKeyB64) {
  const cached = _masterKeyCache.get(masterKeyB64);
  if (cached) return cached;
  if (!masterKeyB64) throw new Error('缺少 MASTER_KEY');
  let master;
  try {
    master = b64decode(masterKeyB64.trim());
  } catch {
    throw new Error('MASTER_KEY 不是合法 base64');
  }
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节（base64 后 44 字符）');
  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  if (_masterKeyCache.size > 8) _masterKeyCache.clear();
  _masterKeyCache.set(masterKeyB64, base);
  return base;
}

async function _deriveKey(masterKeyB64, infoStr, salt) {
  const base = await _importMasterKey(masterKeyB64);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: _enc.encode(infoStr) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function _sealRecord(masterKeyB64, infoStr, obj, aad) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await _deriveKey(masterKeyB64, infoStr, salt);
  const algo = { name: 'AES-GCM', iv };
  // v2：把记录所在的 KV key 作为 AAD 绑进密文，防止有 KV 写权限的人在账号之间互换密文
  if (aad) algo.additionalData = _enc.encode(String(aad));
  const ct = await crypto.subtle.encrypt(algo, key, _enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: aad ? 2 : 1, s: b64encode(salt), i: b64encode(iv), d: b64encode(ct) });
}

async function _openRecord(masterKeyB64, infoStr, text, aad) {
  const box = JSON.parse(text);
  if (box.v !== 1 && box.v !== 2) throw new Error('不认识的记录版本');
  if (box.v === 2 && !aad) throw new Error('这条记录需要 AAD 才能解密');
  const algo = { name: 'AES-GCM', iv: b64decode(box.i) };
  if (box.v === 2) algo.additionalData = _enc.encode(String(aad));
  const key = await _deriveKey(masterKeyB64, infoStr, b64decode(box.s));
  const pt = await crypto.subtle.decrypt(algo, key, b64decode(box.d));
  return JSON.parse(_dec.decode(pt));
}

/** 历史密钥：MASTER_KEY_OLD，可用逗号/空白/分号分隔多个；只用于解密，不再用于新写入 */
function oldMasterKeys(env) {
  const raw = String((env && (env.MASTER_KEY_OLD || env.MASTER_KEYS_OLD)) || '');
  return raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

/** 当前密钥 + 历史密钥。第一个永远是当前密钥（加密只用它） */
function masterKeyCandidates(env) {
  const current = String((env && env.MASTER_KEY) || '').trim();
  return [...new Set([current, ...oldMasterKeys(env)].filter(Boolean))];
}

/** 依次尝试候选密钥解密；返回命中的密钥，迁移工具据此判断是否需要重写 */
async function _openRecordWithKeys(keys, infoStr, text, aad) {
  let lastErr;
  for (const key of keys) {
    if (!key) continue;
    try {
      return { obj: await _openRecord(key, infoStr, text, aad), key };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('缺少可用的 MASTER_KEY');
}


/* ------------------------------------------------------------------ */
/* 跨平台登录 / 持久化公共片段                                          */
/*                                                                     */
/* 「登录成功快照」和「添加账号查重锁」在多个平台协议里结构一致；集中到 */
/* 这里一份实现，避免改重试/TTL/报错文案时只改了一个平台。             */
/* ------------------------------------------------------------------ */

/** 读取登录成功快照（重复轮询幂等）；不存在或损坏时返回 null */
async function readLoginDoneSnapshot(kv, key) {
  const raw = await kv.get('login:done:' + key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 登录成功快照的统一响应体：完整账号快照供前端乐观插入 */
function loginDoneResponse(done) {
  return json({
    status: 'ok',
    id: done.id,
    label: done.label,
    region: done.region,
    ...(done.account ? { account: done.account } : {}),
  });
}

/** 写入 5 分钟登录成功快照；写失败不影响主流程 */
async function saveLoginDoneSnapshot(kv, key, acct, region, snapshot) {
  await kv.put(
    'login:done:' + key,
    JSON.stringify({ id: acct.id, label: acct.label, region, account: snapshot }),
    { expirationTtl: 300 },
  ).catch(() => null);
}

/** 「查重 + 写入」放同一把账号锁里，避免并发授权同一账号产生两条记录 */
async function withAddAccountLock(kv, identity, fn) {
  const locked = await withKvLock(kv, 'add:' + hashHex(identity), fn, 60000);
  if (locked.busy) throw new Error('正在添加同一个账号，请稍后重试');
  return locked.value;
}

/* ================================================================== */
/* 平台共用管道：账号存储 / 列表摘要 / 批量执行 / 统计 / 路由            */
/*                                                                     */
/* 五个平台的签到业务各不相同（设备签名、令牌轮换、PKCE、Cookie），但外围 */
/* 管道是同一套。这里只留一份实现，平台通过 spec 描述自己的差异项，       */
/* 改一处五个平台一起生效。                                            */
/* ================================================================== */

const STAT_TTL = 30 * 86400;
const FAIL_STATES = new Set(['error', 'token_dead']);
const OK_STATES = new Set(['checked', 'already']);
/* 统计里算「这天签到了」的状态：和外壳 STAT_OK 保持一致 */
const STAT_OK_STATES = new Set(['checked', 'already', 'skipped']);

/**
 * 同一天多轮运行时的状态优先级：签到成功不能被后续的失败/限流盖掉，
 * 否则「已签日」会因为补跑时的一次网络错误降级成失败日。
 */
const STAT_STATE_RANK = {
  checked: 5, already: 4, skipped: 4,
  available: 3, wait: 3, pending: 3, confirming: 3, blocked: 3,
  rate: 2, cooldown: 2,
  error: 1, token_dead: 1, inactive: 0,
};
function mergeStatState(prev, next) {
  const a = String(prev || '');
  const b = String(next || '');
  if (!a) return b;
  if (!b) return a;
  const ra = STAT_STATE_RANK[a] ?? 0;
  const rb = STAT_STATE_RANK[b] ?? 0;
  return rb >= ra ? b : a;
}

/**
 * 合并失败计数与本次状态补丁。
 * 调用方可能持有旧快照，补丁必须在「重读最新记录」之后应用，否则异常分支的
 * lastState/lastMsg/lastRun 会被最新记录覆盖掉。
 */
function mergeFailStreak(target, state, patch) {
  if (patch && typeof patch === 'object') Object.assign(target, patch);
  const was = Number(target.failStreak) || 0;
  const next = FAIL_STATES.has(state) ? was + 1 : OK_STATES.has(state) ? 0 : was;
  target.failStreak = next;
  return { was, next };
}

/**
 * 造一个平台的公共管道。spec 里只有真正的差异项：
 *   name       平台标识（日志用）
 *   kv         (env) => 带前缀的 KV 视图
 *   masterKey  (env) => 主密钥
 *   info       HKDF info 串：决定密文与平台绑定，换平台就解不开
 *   selfPrefix 自请求前缀（'/trae' / '/wb' / '/qoder' / '/doubao' / '/mm'）
 *   signin     (env, acct, { force }) => 签到结果
 *   skipFast   (acct) => 结果行 | null：今天已完成且无需任何维护时直接返回，省掉账号锁（可选）
 *   fields     (a, now, today) => 平台专属对外字段
 *   listHooks  { extra(env, ctx), patch(account, ctx, extra) } 列表附加信息（可选）
 */
function makePlatformKit(spec) {
  const { kv, masterKey, info, selfPrefix, signin, fields, listHooks } = spec;
  const indexOf = spec.indexOf || null;
  const platform = selfPrefix.replace(/^\//, '') || 'unknown';
  const acctKey = (id) => `acct:${id}`;
  const deletedKey = (id) => `deleted:${id}`;
  const ACCT_PREFIX = acctKey('');
  /* 签到期间记录最后一次成功写入的账号对象：签到结束合并 failStreak 时直接基于内存对象写回，
     不再做「写后立即回读 KV」——KV 最终一致下回读可能拿到旧快照，覆盖刚轮换的一次性令牌。 */
  const signinTrackers = new Map(); // acctId -> { last: object|null }

  const sealRecord = (env, obj, aad) => _sealRecord(masterKey(env), info, obj, aad);
  // 解密允许历史密钥：轮换 MASTER_KEY 后，旧记录仍能读，写入继续用当前密钥
  const openRecord = async (env, text, aad) =>
    (await _openRecordWithKeys([masterKey(env), ...oldMasterKeys(env)], info, text, aad)).obj;

  /* 去重索引：把稳定标识（uid / sessionid）哈希后映射到账号 id。
     新增/更新账号时维护；查重先查索引，未命中再回退全量解密（兼容老数据）。 */
  async function indexKey(kind, value) {
    const digest = await crypto.subtle.digest('SHA-256', _enc.encode(String(value)));
    return 'idx:' + kind + ':' + b64urlEncode(digest).slice(0, 32);
  }
  async function indexPut(env, kind, value, id) {
    if (!value) return;
    try {
      const key = await indexKey(kind, value);
      // 索引已经指向同一个账号就不重复写：签到会多次 putAccount，
      // 每次都写索引会让 KV 日写入配额成倍放大（免费版 1000 次/天）。
      if ((await kv(env).get(key)) === String(id)) return;
      await kv(env).put(key, String(id));
    } catch (e) {
      // 索引是旁路，失败不影响账号本身；但要留痕并计数，否则去重索引静默缺失很难排查
      logEvent(env, 'warn', 'account.index_put_failed', {
        platform,
        kind,
        account: id,
        error: String((e && e.message) || e),
      });
      recordMetric(env, 'account_error', [platform, 'index_put'], [1]);
    }
  }
  async function indexDelete(env, kind, value) {
    if (!value) return;
    await kv(env).delete(await indexKey(kind, value)).catch(() => null);
  }
  async function findByIndex(env, kind, value) {
    if (!value) return null;
    const id = await kv(env).get(await indexKey(kind, value)).catch(() => null);
    if (!id) return null;
    const acct = await getAccount(env, id).catch(() => null);
    return acct;
  }

  /** 以 KV.list 为准：索引键在并发写入下会丢账号，账号键本身不会 */
  async function listAccounts(env) {
    const out = [];
    let cursor;
    do {
      const r = await kv(env).list({ prefix: ACCT_PREFIX, cursor });
      for (const k of r.keys) {
        const id = String(k.name || '').slice(ACCT_PREFIX.length);
        // metadata 里存着这份记录的对外字段，列表页拿到就不用再逐条解密；老记录没有就是 null
        if (id) out.push({ id, metadata: k.metadata || null });
      }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return out;
  }

  async function getAccount(env, id) {
    const raw = await kv(env).get(acctKey(id));
    if (!raw) return null;
    // 记录与所在的 KV key 绑定（AAD）：换个键名解不开，防止密文在账号之间被挪用
    return openRecord(env, raw, acctKey(id));
  }

  /**
   * 单次调用最多解密多少条旧记录。
   * 每条解密都要一次 HKDF deriveKey + AES-GCM（旧密钥候选还会成倍放大），
   * 导入或升级后有 N 条旧记录时，一次性全解密很容易吃掉免费版 10ms CPU（1102）。
   */
  const LIST_DECRYPT_CAP = 20;
  // 轮换期配置了 MASTER_KEY_OLD：旧记录先用新 key 试解失败再逐把旧 key 尝试，CPU 成倍增加，
  // 自动把单次解密上限从 20 降到 8（宁多分几页渐进迁移，也别撞免费版 10ms CPU 1102）
  const listDecryptCap = (env) => (masterKeyCandidates(env).length > 1 ? 8 : LIST_DECRYPT_CAP);

  /** 只返回未停用的账号；老 metadata 没有 enabled 字段时退回解密确认 */
  async function listEnabledAccounts(env) {
    const list = await listAccounts(env);
    const out = [];
    let decrypted = 0;
    for (const m of list) {
      const fresh = m.metadata && typeof m.metadata === 'object' && m.metadata.v === META_VER;
      if (fresh) {
        if (m.metadata.enabled !== false) out.push(m);
        continue;
      }
      if (decrypted >= listDecryptCap(env)) {
        // 超出上限的旧记录先按「未停用」放行：签到路径会在账号锁内重读并复查
        // enabled，停用的账号在那里被跳过，不会被误签。
        out.push(m);
        continue;
      }
      decrypted++;
      const a = await getAccount(env, m.id).catch(() => null);
      if (a && a.enabled !== false) out.push(m);
    }
    return out;
  }

  // 记录当前 env 下每个账号被 withAccountLock 持有的深度：putAccount 在锁内只需要写前一次 tombstone 读
  const _acctLockHeld = new WeakMap();
  function acctLockMark(env, id, delta) {
    if (!env || typeof env !== 'object') return;
    let m = _acctLockHeld.get(env);
    if (!m) { m = new Map(); _acctLockHeld.set(env, m); }
    const n = (m.get(id) || 0) + delta;
    if (n > 0) m.set(id, n);
    else m.delete(id);
  }
  function acctLockHeld(env, id) {
    const m = env && typeof env === 'object' ? _acctLockHeld.get(env) : null;
    return !!(m && m.get(id));
  }

  /**
   * 账号级锁：所有“读整条记录 → 修改 → 写回”的入口都应在锁内重读，
   * 避免后写者用旧快照覆盖刚轮换的 refreshToken。
   * 默认先用 1 次便宜的读避让平台运行锁（手动单账号在批量运行期间直接返回 busy）；
   * ignoreRunLock=true 用于批量运行自己的分片（它本就是平台锁的持有者/子调用），
   * 只跳过这次读，账号锁本身绝不跳过——平台锁在超时后可能已被父调用释放。
   */
  async function withAccountLock(env, id, fn, ttlMs = 300000, { tolerateError = false, ignoreRunLock = false } = {}) {
    if (!ignoreRunLock) {
      try {
        const runRaw = await kv(env).get('lock:run:' + platform);
        if (runRaw) {
          const cur = JSON.parse(runRaw);
          if (Number(cur.exp || 0) > Date.now()) return { ok: false, busy: true };
        }
      } catch { /* 读不到按无平台锁继续由账号锁保护 */ }
    }
    return withKvLock(kv(env), 'acct:' + id, async () => {
      let fresh;
      if (tolerateError) {
        fresh = await getAccount(env, id).catch(() => null);
      } else {
        fresh = await getAccount(env, id);
      }
      acctLockMark(env, id, 1);
      try {
        return await fn(fresh);
      } finally {
        acctLockMark(env, id, -1);
      }
    }, ttlMs);
  }

  /** 锁内执行签到核心逻辑：供单账号锁与平台级批量锁共用 */
  async function execSigninCore(env, acct, fresh, opts = {}) {
    if (!fresh) return { id: acct.id, label: acct.label, state: 'error', msg: '账号不存在或已删除' };
    if (fresh.enabled === false) {
      return { id: fresh.id, label: fresh.label, state: 'disabled', msg: '账号已停用，本次签到已跳过' };
    }
    const tracker = { last: null };
    signinTrackers.set(acct.id, tracker);
    let r;
    try {
      r = await signin(env, fresh, opts);
      // 失败计数也在锁内合并：直接改签到时最后成功写出的内存对象再落盘，
      // 不做「写后回读 KV」——那会拿到旧快照并覆盖刚轮换的 refreshToken / 签到结果。
      if (r && r.state && r.state !== 'busy') {
        try {
          const target = tracker.last || fresh;
          const { was, next } = mergeFailStreak(target, r.state);
          r.failStreak = next;
          if (next !== was) await putAccount(env, target);
        } catch (e) {
          // failStreak 是旁路：签到结果已经由 signin() 自己落盘，这里写失败不能把成功结果吞掉
          if (!isRuntimeLimitError(e)) throw e;
          logEvent(env, 'warn', 'signin.fail_streak_skipped', {
            platform,
            account: acct.id,
            error: friendlyError(e),
          });
        }
      }
    } finally {
      if (signinTrackers.get(acct.id) === tracker) signinTrackers.delete(acct.id);
    }
    return r;
  }

  /**
   * 在账号锁内执行签到。无论是否处于平台批量运行（含容器孤儿分片），都保留账号级互斥：
   * ignoreRunLock 只跳过「平台运行锁预检」，避免把分片父调用的锁误判成他人占用；
   * 账号锁 TTL 取 2 分钟（足够单账号最坏耗时，崩溃后也不会长时间卡住该账号）。
   */
  async function runSigninLocked(env, acct, opts = {}) {
    const startedAt = Date.now();
    // 快路径：今天已经签过、且平台确认这次不需要任何维护工作时，不拿账号锁。
    const fast = !opts.force && acct && acct.enabled !== false && typeof spec.skipFast === 'function'
      ? spec.skipFast(acct)
      : null;
    let out = fast;
    if (!out) {
      const locked = await withAccountLock(
        env,
        acct.id,
        (fresh) => execSigninCore(env, acct, fresh, opts),
        120000,
        { ignoreRunLock: opts.ignoreRunLock === true }
      );
      out = locked.busy
        ? { id: acct.id, label: acct.label, state: 'busy', msg: '另一个任务正在处理该账号' }
        : locked.value;
    }
    if (out && out.state) {
      const level = FAIL_STATES.has(out.state)
        ? 'error'
        : ['rate', 'cooldown', 'pending', 'busy'].includes(out.state)
          ? 'warn'
          : 'info';
      const ms = Date.now() - startedAt;
      logEvent(env, level, 'signin.result', {
        platform,
        account: acct.id,
        state: out.state,
        ms,
        message: out.msg || '',
      });
      recordMetric(env, 'signin', [platform, out.state], [ms, Number(out.points ?? out.lastCredit ?? 0) || 0]);
    }
    return out;
  }

  /**
   * 刷新令牌失败后的兜底：别处的签到可能刚把新令牌写回 KV。
   * 只有 accessToken/refreshToken 确实变了才返回最新记录，避免拿旧快照重试。
   */
  async function reloadIfRotated(env, acct, before = {}) {
    const latest = await getAccount(env, acct.id).catch(() => null);
    if (!latest) return null;
    const a0 = String(before.accessToken ?? acct.accessToken ?? '');
    const r0 = String(before.refreshToken ?? acct.refreshToken ?? '');
    const a1 = String(latest.accessToken || '');
    const r1 = String(latest.refreshToken || '');
    return (a1 && a1 !== a0) || (r1 && r1 !== r0) ? latest : null;
  }

  /**
   * metadata 版本号：公开字段一改就要 +1。
   * 老记录的 metadata 里没有新字段（例如 WB 的 lastCredit），列表会退回去解密，
   * 否则页面上「本次」会一直显示成 “—”。
   */
  const META_VER = 2;

  /** 对外字段：只放页面要展示的；令牌 / 私钥这类能直接冒用身份的字段一律不出去 */
  function publicAccount(a, now, today) {
    return {
      v: META_VER,
      id: a.id,
      label: a.label,
      lastState: a.lastState,
      lastMsg: a.lastMsg,
      lastRun: a.lastRun ? new Date(a.lastRun + 8 * 3600e3).toISOString().replace('Z', ' +08:00') : null,
      lastOkDate: a.lastOkDate ?? null,
      totalSigned: a.totalSigned ?? 0,
      enabled: a.enabled !== false,
      cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
      failStreak: Number(a.failStreak) || 0,
      today,
      signedToday: a.lastOkDate === today,
      ranToday: a.lastRun ? bjDay(a.lastRun) === today : false,
      ...(fields ? fields(a, now, today) : {}),
    };
  }

  /**
   * 连续签到天数：旧格式读 3 个月的整月明细，新格式读月度成功位图。
   * 位图一个月一个键，recordStats 只改成功那一位，不再重写整月明细。
   * 结果缓存 5 分钟：连签天数不会频繁变化，列表页不必每次都打 7 次 KV。
   */
  /* 连签缓存按 KV 命名空间隔离（WeakMap），避免测试/多绑定环境之间串缓存 */
  const _streakCaches = new WeakMap();
  function streakCacheOf(env) {
    const key = env && (env.KV || env[ROOT_KV]);
    if (!key) return null;
    let c = _streakCaches.get(key);
    if (!c) {
      c = { at: 0, value: new Map() };
      _streakCaches.set(key, c);
    }
    return c;
  }
  async function statStreaks(env, now = Date.now()) {
    const streakCache = streakCacheOf(env);
    if (streakCache && Date.now() - streakCache.at < 300000) return streakCache.value;
    const today = bjDay(now);
    const months = [];
    const cur = new Date(now + 8 * 3600e3);
    for (let i = 0; i < 3; i++) {
      months.push(cur.toISOString().slice(0, 7));
      cur.setUTCDate(1);
      cur.setUTCMonth(cur.getUTCMonth() - 1);
    }
    const [boxes, bitmaps, todayBox] = await Promise.all([
      Promise.all(months.map((m) => kv(env).get('stat:' + m).catch(() => null))),
      Promise.all(months.map((m) => kv(env).get('statok:' + m).catch(() => null))),
      // 今天的日键是最新明细：位图写失败或尚未传播时用它兜底
      kv(env).get('stat:' + today).catch(() => null),
    ]);
    const okDays = new Map(); // id -> Set(YYYY-MM-DD)
    const mark = (id, day) => {
      let set = okDays.get(id);
      if (!set) okDays.set(id, (set = new Set()));
      set.add(day);
    };
    const markBox = (box, day) => {
      for (const [id, v] of Object.entries(box)) {
        if (id === '__at') continue;
        const st = String((Array.isArray(v) ? v[0] : '') || '');
        if (STAT_OK_STATES.has(st)) mark(id, day);
      }
    };
    // 旧格式：stat:YYYY-MM = { [day]: { [id]: [state, ...] } }
    for (const raw of boxes) {
      if (!raw) continue;
      let box;
      try {
        box = JSON.parse(raw) || {};
      } catch {
        continue;
      }
      for (const [day, bucket] of Object.entries(box)) {
        if (!bucket || typeof bucket !== 'object') continue;
        markBox(bucket, day);
      }
    }
    // 新格式：statok:YYYY-MM = { [id]: '0101...' }，下标 0 是 1 号
    bitmaps.forEach((raw, i) => {
      if (!raw) return;
      let box;
      try {
        box = JSON.parse(raw) || {};
      } catch {
        return;
      }
      for (const [id, bits] of Object.entries(box)) {
        if (id === '__at') continue;
        const s = String(bits || '');
        for (let d = 0; d < s.length && d < 31; d++) {
          if (s[d] === '1') mark(id, `${months[i]}-${String(d + 1).padStart(2, '0')}`);
        }
      }
    });
    if (todayBox) {
      try {
        markBox(JSON.parse(todayBox) || {}, today);
      } catch { /* 坏数据忽略 */ }
    }
    const out = new Map();
    for (const [id, set] of okDays) {
      const cursor = new Date(now + 8 * 3600e3);
      // 今天还没跑就从昨天起算，别把「今天没到点」算成断签
      if (!set.has(today)) cursor.setUTCDate(cursor.getUTCDate() - 1);
      let streak = 0;
      for (; streak < 400; streak++) {
        if (!set.has(cursor.toISOString().slice(0, 10))) break;
        cursor.setUTCDate(cursor.getUTCDate() - 1);
      }
      if (streak) out.set(id, streak);
    }
    if (streakCache) {
      streakCache.at = Date.now();
      streakCache.value = out;
    }
    return out;
  }

  /**
   * 删除 tombstone 检查：读失败先短暂重试；仍失败就抛错，不能把瞬时 KV 错误
   * 当成「账号已删除」而静默放弃写入（否则令牌轮换后的新 refreshToken 会丢）。
   */
  async function isDeleted(env, id) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return !!(await kv(env).get(deletedKey(id)));
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
      }
    }
    const reason = String((lastErr && lastErr.message) || lastErr || '未知错误');
    logEvent(env, 'error', 'account.tombstone_read_failed', { platform, account: id, error: reason });
    recordMetric(env, 'account_error', [platform, 'tombstone_read'], [1]);
    throw new Error('读取账号删除标记失败，已放弃本次写入：' + reason);
  }

  async function putAccount(env, acct) {
    const key = acctKey(acct.id);
    // 删除后的短 TTL tombstone：正在跑的签到不能把已删除账号重新写回来。
    // 删除也走同一把账号锁，所以锁内写只需在 put 前做一次 tombstone 读；
    // 只有绕开账号锁的调用（理论上不应存在）才保留封印前后双读兜底。
    const underLock = acctLockHeld(env, acct.id);
    if (!underLock && (await isDeleted(env, acct.id))) return false;
    const text = await sealRecord(env, acct, key);
    // metadata 供列表页免解密；KV 对 metadata 有 1KB 上限，按 UTF-8 字节数判断，
    // 超了先截短说明文字，还超就直接留空（宁可少显示一行，也不能写失败）
    let meta = publicAccount(acct, Date.now(), bjDay());
    const size = () => _enc.encode(JSON.stringify(meta)).length;
    if (size() > 1000) meta = { ...meta, lastMsg: String(meta.lastMsg ?? '').slice(0, 120) };
    if (size() > 1000) meta = { ...meta, lastMsg: '' };
    if (size() > 1000) meta = undefined;
    // 写回前确认一次 tombstone：锁内这是一次读即可，把删除与写回的窗口压到最小。
    if (await isDeleted(env, acct.id)) return false;
    try {
      await kv(env).put(key, text, meta ? { metadata: meta } : undefined);
    } catch (e) {
      logEvent(env, 'error', 'account.persist_failed', {
        platform,
        account: acct.id,
        error: String((e && e.message) || e),
      });
      recordMetric(env, 'account_error', [platform, 'persist'], [1]);
      throw e;
    }
    // 记录签到期间最后成功写出的对象（供 failStreak 合并复用同一份内存快照）
    const activeTracker = signinTrackers.get(acct.id);
    if (activeTracker) activeTracker.last = acct;
    // 维护去重索引：令牌轮换不影响稳定 uid / sessionid；失败不影响账号本身
    if (indexOf) {
      try {
        for (const it of indexOf(acct) || []) await indexPut(env, it.kind, it.value, acct.id);
      } catch (e) {
        // 索引是旁路（账号本身已写入），但失败会让按 uid/sessionid 查重失效，留一条节流告警
        warnThrottled(env, 'account.index_failed:' + platform, 'account.index_failed', e, { platform, account: acct.id });
        recordMetric(env, 'account_error', [platform, 'index'], [1]);
      }
    }
    return true;
  }

  /**
   * 备份导入单个账号：全程持有账号锁，默认与本地已有记录合并：
   *  - 凭证字段以备份为准（恢复登录态）；
   *  - 本地较新的运行状态 / 积分 / 备注 / 启停状态默认保留，避免用旧备份倒回签到结果；
   *  - overwriteMeta=true 时用备份里的元信息覆盖；
   *  - 已删除（tombstone）账号默认跳过，allowRestoreDeleted=true 才移除墓碑并恢复。
   * 返回 { ok, action: created|restored|overwritten|skipped|failed }。
   */
  async function importAccount(env, acct, opts = {}) {
    const id = String((acct && acct.id) || '').trim();
    if (!id) return { ok: false, action: 'failed' };
    const overwriteMeta = opts.overwriteMeta === true;
    const allowRestoreDeleted = opts.allowRestoreDeleted === true;
    const locked = await withAccountLock(env, id, async (fresh) => {
      if (!fresh) {
        let restored = false;
        if (await isDeleted(env, id)) {
          if (!allowRestoreDeleted) return { ok: false, action: 'skipped' };
          await kv(env).delete('deleted:' + id);
          restored = true;
        }
        const ok = await putAccount(env, { ...acct, id, enabled: acct.enabled !== false });
        return { ok, action: ok ? (restored ? 'restored' : 'created') : 'skipped' };
      }
      let merged;
      if (overwriteMeta) {
        merged = { ...acct, id };
      } else {
        const PRESERVE = [
          'lastState', 'lastMsg', 'lastRun', 'lastOkDate', 'lastCredit', 'totalCredit', 'credits',
          'balanceAt', 'creditSource', 'failStreak', 'cooldownUntil', 'streak', 'total', 'totalSigned', 'enabled',
        ];
        merged = { ...acct, id };
        for (const k of PRESERVE) if (fresh[k] !== undefined) merged[k] = fresh[k];
        if (String(acct.label || '').trim()) merged.label = acct.label;
      }
      const ok = await putAccount(env, merged);
      return { ok, action: ok ? 'overwritten' : 'skipped' };
    }, 30000, { ignoreRunLock: true, tolerateError: true });
    if (locked.busy) return { ok: false, action: 'busy' };
    return locked.value || { ok: false, action: 'failed' };
  }

  /**
   * 月度成功位图：只给连签用，记录「这一天成功过」。
   * 值形如 { [id]: '0101...' }（下标 0 是 1 号），一个月一个键，
   * 不会随着月份里的明细增长而变大。
   */
  async function recordStatOk(env, day, rows) {
    const ids = Array.from(
      new Set(
        rows
          .filter((r) => STAT_OK_STATES.has(String(r.state || '')))
          .map((r) => String(r.id))
      )
    );
    if (!ids.length) return;
    const index = Number(day.slice(8, 10)) - 1;
    if (!(index >= 0 && index <= 30)) return;
    const key = 'statok:' + day.slice(0, 7);
    // 先读后锁：全部位图已置 '1' 时直接返回，补跑/重跑 0 次 put + 0 次 delete
    try {
      const preRaw = await kv(env).get(key);
      if (preRaw) {
        const preBox = JSON.parse(preRaw) || {};
        const allSet = ids.every((id) => String(preBox[id] || '')[index] === '1');
        if (allSet) return;
      }
    } catch { /* 预读失败走正常加锁路径 */ }
    const apply = async () => {
      let box = {};
      const raw = await kv(env).get(key);
      if (raw) {
        try { box = JSON.parse(raw) || {}; } catch { box = {}; }
      }
      let changed = false;
      for (const id of ids) {
        let bits = String(box[id] || '');
        if (bits.length < 31) bits = bits.padEnd(31, '0');
        if (bits[index] === '1') continue;
        box[id] = bits.slice(0, index) + '1' + bits.slice(index + 1);
        changed = true;
      }
      if (!changed) return;
      box.__at = Date.now();
      await kv(env).put(key, JSON.stringify(box), { expirationTtl: STAT_TTL });
    };
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 200 * attempt));
        const locked = await withKvLock(kv(env), key, apply, 15000);
        if (!locked.busy) return;
      }
      // 位图抢不到锁也没关系：statStreaks 会直接读今天的日键兜底。
    } catch { /* 连签是旁路 */ }
  }

  /**
   * 每日统计埋点：只记结果不记令牌。
   * 新格式按天一条 stat:YYYY-MM-DD，值为 { [id]: [状态, 当日到账, 余额, 备注] }，
   * 写入只影响当天，不再重写整月明细；旧格式 stat:YYYY-MM 仍能读取。
   * 只有 Trae 拿得到真实余额（usage_summary），其它平台第 3 列留空，
   * 别把「本期累计 / 累计领取」当成余额写进来。
   */
  async function recordStats(env, results, day = bjDay()) {
    // busy 是占位不是结果；skipped/already 也要参与：已有一致记录时 0 次写（内容没变不 put、不更新 __at），
    // 但当日桶缺失（孤儿分片、超时、旧数据）时能自动把「今日已完成」补记回来。
    const rows = (results || []).filter((r) => r && r.id && r.state !== 'busy');
    if (!rows.length) return;
    const sc = streakCacheOf(env);
    if (sc) { sc.at = 0; sc.value = new Map(); }
    invalidateStatsCache(env);
    const key = 'stat:' + day;
    // 本次真正改动了日桶的行：只有它们需要再写位图与跨平台聚合，没变化就一个键都不写。
    let changedRows = [];
    // 只读改写当天：账号多时也只是一天的数据，不会随月份增长
    const apply = async () => {
      let box = {};
      const raw = await kv(env).get(key);
      if (raw) {
        try { box = JSON.parse(raw) || {}; } catch { box = {}; }
      }
      changedRows = [];
      for (const r of rows) {
        const pt = Number(r.points ?? r.lastCredit ?? 0) || 0;
        // 余额缺失（例如这一轮只是「已签跳过」）别当 0 记：Number(null) 会变成 0
        const bal = r.credits == null ? NaN : Number(r.credits);
        const label = String(r.label || '').slice(0, 40);
        const prev = box[r.id];
        const prevPt = prev ? Number(prev[1]) || 0 : 0;
        const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
        const balNow = Number.isFinite(bal) ? Math.round(bal * 100) / 100 : null;
        // 同一天可能跑好几轮：积分只取最大值（后面那轮多半是「已签跳过」，别把到账覆盖成 0）；
        // 状态经 mergeStatState 合并，同日已有成功状态不会被后续失败/限流降级。
        const next = [
          mergeStatState(prev ? prev[0] : '', r.state),
          Math.max(prevPt, pt),
          balNow == null ? prevBal : balNow,
          label || (prev ? prev[3] || '' : ''),
        ];
        // 与已有条目逐字段比对：完全一致就跳过，避免每轮重复 put（免费版 1000 put/天很紧张）
        const prevArr = Array.isArray(prev) ? prev : null;
        const same = !!prevArr
          && String(prevArr[0] ?? '') === String(next[0] ?? '')
          && Number(prevArr[1] ?? 0) === Number(next[1] ?? 0)
          && String(prevArr[2] ?? '') === String(next[2] ?? '')
          && String(prevArr[3] ?? '') === String(next[3] ?? '');
        if (same) continue;
        box[r.id] = next;
        changedRows.push(r);
      }
      if (!changedRows.length) return; // 内容完全没变：不写 KV、不刷新 __at
      box.__at = Date.now();
      await kv(env).put(key, JSON.stringify(box), { expirationTtl: STAT_TTL });
    };
    try {
      let locked = { busy: true };
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 100 * (1 << attempt) + Math.random() * 100));
        locked = await withKvLock(kv(env), key, apply, 15000);
        if (!locked.busy) break;
      }
      if (!locked.busy) {
        if (changedRows.length) {
          await recordStatOk(env, day, changedRows);
          await writeStatAllDay(env, platform, day, changedRows).catch(() => null);
        }
        return;
      }
      // 抢不到当天锁时不再直接丢弃：写一条按天的小 delta，由统计读取时合并。
      // 这样极端并发下最多多几个键，不会丢当天结果；delta 8 天后自动过期。
      const at = Date.now();
      const lines = rows.map((r) => {
        const pt = Math.max(0, Number(r.points ?? r.lastCredit ?? 0) || 0);
        const bal = r.credits == null ? null : Number(r.credits);
        return [
          String(r.id),
          String(r.state || ''),
          pt,
          Number.isFinite(bal) ? Math.round(bal * 100) / 100 : null,
          String(r.label || '').slice(0, 40),
        ];
      });
      await kv(env).put('statd:' + day + ':' + at.toString(36) + '-' + randomHex(3), JSON.stringify({ at, day, rows: lines }), {
        expirationTtl: 8 * 86400,
      });
      // 写脏标记：buildStats 先读 1 次便宜的 get，无冲突时彻底省掉 5 次 statd: list
      await kv(env).put('statd:dirty', '1', { expirationTtl: 8 * 86400 }).catch(() => null);
      await recordStatOk(env, day, rows);
      await writeStatAllDay(env, platform, day, rows).catch(() => null);
    } catch (e) {
      // 统计是旁路，坏了不影响签到；但不能再静默吞掉：记一条可检索的日志
      logEvent(env, 'warn', 'stats.record_failed', { platform, day, error: friendlyError(e) });
      recordMetric(env, 'stats_error', [platform, 'record'], [1]);
    }
  }

  /** 连续失败计数：失败 +1，成功清零，限流/待确认等中间状态不变；用来提醒"反复失败需要人工处理" */
  async function trackFailStreak(env, acct, state, forcePersist = false, patch = null) {
    // 异常落盘必须在账号锁内重读最新记录，避免并发写入覆盖新轮换的 refreshToken；
    // 若读取抛错或账号已删除，严禁用内存中的旧快照兜底写回。
    const locked = await withAccountLock(env, acct.id, async (latest) => {
      if (latest === null) {
        acct.failStreak = Number(acct.failStreak) || 0;
        return { skipped: true };
      }
      const { was, next } = mergeFailStreak(latest, state, patch);
      acct.failStreak = next;
      if (forcePersist || next !== was) await putAccount(env, latest);
      return { skipped: false, next };
    }, 30000);
    if (locked.busy) {
      logEvent(env, 'warn', 'signin.fail_streak_busy', { platform, account: acct.id });
    }
  }

  /**
   * 分片自请求：一次最多处理 RUN_BATCH_SIZE 个账号，让子调用各自拥有独立配额。
   * 父调用只为每个分片花 1 个子请求，账号数再多也不会先把自己的配额打满。
   */
  // 每个账号一次签到大致需要的外部 fetch 次数（保守上限），本地兜底按「父调用剩余外部子请求预算」限流
  const UPSTREAM_FETCH_COST = { trae: 12, wb: 8, qoder: 8, doubao: 6, mm: 12 };
  const LOCAL_EXTERNAL_SUBREQ_BUDGET = 46; // Free 50 次外部子请求，留 4 次给 KV/收尾
  async function selfRunBatch(origin, env, ids, force, deadline = 0) {
    const path = selfPrefix + '/api/run-batch';
    // deadline 是子调用自己的截止时间（handleRun 会传比父截止时间更早的值）。
    // 父调用在子截止时间之后再等 3 秒：给子调用留出收尾/落盘的时间，
    // 避免父调用提前 abort 后误判失败，而子请求仍在后台继续写（重复处理 / 令牌轮换竞态）。
    const remMs = deadline && Number.isFinite(deadline) ? Math.max(2000, deadline - Date.now()) : runBatchTimeoutMs(env);
    const timeoutMs = Math.min(runBatchTimeoutMs(env), remMs + 3000);
    // stats:true —— 分片自己记录当日统计（幂等）：父调用超时放弃后，孤儿分片签完的账号也不会漏记；
    // batchLocked:true —— 只跳过平台运行锁预检，账号锁仍由分片逐个获取。
    const bodyText = JSON.stringify({ ids, force, stats: true, batchLocked: true, ...(deadline ? { deadline } : {}) });
    // 令牌 TTL 30s（覆盖一次分片调用的排队 + 执行启动）：不再往 KV 写 self:used 防重放键（省 put 配额），
    // 重放窗口由「短 TTL + 请求体绑定 ids/deadline + 账号锁互斥」共同约束。
    const token = await signSelfToken(env, 'POST', path, bodyText, 30000, origin);
    if (!token) {
      const err = new Error('未配置 INTERNAL_SECRET / ADMIN_TOKEN，改用本地执行');
      err.selfRequestFailed = true;
      throw err;
    }
    let res;
    try {
      res = await fetchWithTimeout(
        origin + path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Internal-Token': token },
          body: bodyText,
        },
        timeoutMs,
        selfFetchImpl(env)
      );
    } catch (e) {
      // fetchWithTimeout 只能靠 AbortError 区分「到点主动放弃」；其余（1042/未绑定 SELF/网络拒绝）
      // 都算自请求通道不可用，调用方据此决定是否降级到本地兜底。
      const err = new Error((e && e.message) || '自请求失败');
      err.name = e && e.name ? e.name : 'Error';
      err.selfRequestFailed = true;
      // 传输层失败（1042/未绑定 SELF/连接被拒/超时）才说明自请求通道不可用；
      // HTTP 业务错误（4xx/5xx JSON error）只影响当前分片，不能污染其他平台的通道判断。
      err.transport = true;
      err.timedOut = !!(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))));
      throw err;
    }
    let data = null;
    try {
      const text = await readResponseTextBounded(res, 1024 * 1024);
      data = text ? JSON.parse(text) : null;
    } catch {
      logEvent(env, 'warn', 'self_request.bad_json', { platform, status: res.status });
    }
    if (!data) {
      const err = new Error('自请求失败 HTTP ' + res.status);
      err.selfRequestFailed = true;
      err.transport = res.status >= 500 || res.status === 429;
      throw err;
    }
    if (data.error) {
      const err = new Error(data.error);
      err.selfRequestFailed = true;
      err.transport = false;
      err.status = res.status;
      throw err;
    }
    if (!Array.isArray(data.results)) {
      const err = new Error('自请求返回格式不正确');
      err.selfRequestFailed = true;
      throw err;
    }
    return data.results;
  }

  /** 签到抛异常时把 error 状态与失败计数落盘；单账号与批量路径共用同一口径 */
  async function persistSigninException(env, acct, e) {
    // invocation 级限制（子请求/CPU 超限）不是账号错误：不改账号记录与 failStreak，只标 busy 留到下一轮
    if (isRuntimeLimitError(e)) {
      logEvent(env, 'warn', 'signin.runtime_limit', {
        platform,
        account: acct && acct.id,
        error: friendlyError(e),
      });
      return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    }
    const msg = friendlyError(e) || String(e);
    acct.lastState = 'error';
    acct.lastMsg = msg;
    acct.lastRun = Date.now();
    try {
      await trackFailStreak(env, acct, 'error', true, {
        lastState: acct.lastState,
        lastMsg: acct.lastMsg,
        lastRun: acct.lastRun,
      });
    } catch (err) {
      logEvent(env, 'error', 'signin.exception_persist_failed', {
        platform,
        account: acct.id,
        error: String((err && err.message) || err),
      });
    }
    return { id: acct.id, label: acct.label, state: 'error', msg };
  }

  /** 本地兜底：只在一个分片内执行，避免父调用把所有账号的上游请求都揽下来 */
  async function runIdsLocally(env, ids, force, deadline = 0, opts = {}) {
    const results = [];
    const ignoreRunLock = opts && opts.ignoreRunLock === true;
    // 至少留 2.5 秒才值得启动一个账号：否则上游请求刚发出就到点，账号会被误记成
    // error（写 lastRun / failStreak），而不是像 busy 一样干净地留到下一轮。
    const MIN_START_MS = 2500;
    // 一旦本 invocation 已经触到平台限制（Too many subrequests / 1102），后面的每个子请求都会立刻失败：
    // 剩余账号直接记 busy，不再继续读 KV、更不能再把异常写成账号失败。
    let capacityExhausted = false;
    for (const id of ids) {
      let label = id;
      if (capacityExhausted) {
        results.push({ id, label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮' });
        continue;
      }
      // 兜底路径同样要守预算：分片超时后父调用会本地重跑同一批账号，
      // 没有 deadline 的话这条路径可以无限超出 runBudgetMs / runBatchTimeoutMs。
      if (deadline && Date.now() >= deadline - MIN_START_MS) {
        results.push({ id, label, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' });
        continue;
      }
      let acct = null;
      try {
        acct = await getAccount(env, id);
        if (!acct) {
          results.push({ id, label, state: 'error', msg: '账号不存在' });
          continue;
        }
        label = acct.label || id;
        // 把本轮截止时间透传给平台签到逻辑：单账号内的每个上游请求都受它约束，
        // 时间不够时及时中止并返回，而不是让一个慢账号拖到被运行时强杀。
        const r = await runSigninLocked(env, acct, { force, ignoreRunLock, deadline });
        results.push(r);
      } catch (e) {
        if (isRuntimeLimitError(e)) {
          capacityExhausted = true;
          logEvent(env, 'warn', 'signin.runtime_limit', {
            platform,
            account: acct ? acct.id : id,
            error: friendlyError(e),
          });
          results.push({
            id: acct ? acct.id : id,
            label: acct ? (acct.label || id) : id,
            state: 'busy',
            msg: '本次调用资源已耗尽，留到下一轮重试',
          });
          continue;
        }
        if (acct) {
          results.push(await persistSigninException(env, acct, e));
        } else {
          results.push({ id, label, state: 'error', msg: friendlyError(e) });
        }
      }
    }
    return results;
  }

  /**
   * 内部批量签到：只接受父调用的分片请求。
   * batchLocked=true 只表示「调用方是平台锁持有者」，仅跳过平台运行锁预检；
   * 账号锁始终保留（父调用超时后平台锁会被释放，而本分片可能还在后台跑）。
   * stats 默认由分片自己记录：即使父调用已超时放弃，孤儿分片签完的账号也能进当日统计。
   */
  async function handleRunBatch(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const all = (Array.isArray(body.ids) ? body.ids : [])
      .map((x) => String(x ?? '').trim())
      .filter(Boolean);
    const limit = runBatchSize(env, platform);
    const ids = all.slice(0, limit);
    const ignoredIds = all.slice(limit);
    if (!ids.length) return json({ error: '缺少 ids' }, 400);
    const force = body.force === true || body.force === 1 || body.force === '1';
    const ignoreRunLock = body.batchLocked === true;
    const bodyDeadline = Number(body.deadline);
    const localDeadline = Date.now() + runBatchTimeoutMs(env);
    const effectiveDeadline = Number.isFinite(bodyDeadline) && bodyDeadline > 0
      ? Math.min(localDeadline, bodyDeadline)
      : localDeadline;
    const results = await runIdsLocally(env, ids, force, effectiveDeadline, { ignoreRunLock });
    if (body.stats !== false) await recordStats(env, results);
    return json({ results, ...(ignoredIds.length ? { ignoredIds } : {}) });
  }

  /** 基于 metadata 在派发分片前提前跳过已完成账号：省掉无用的 selfRunBatch 与 self:used:* 写入 */
  function metaSkipRow(m) {
    const meta = m && m.metadata && typeof m.metadata === 'object' ? m.metadata : null;
    if (!meta || meta.v !== META_VER || meta.enabled === false) return null;
    const today = bjDay(Date.now());
    if (platform === 'trae') {
      if (
        meta.lastOkDate === today &&
        meta.ranToday === true &&
        meta.creditVerified === true &&
        !(Number(meta.cooldownUntil || 0) > Date.now()) &&
        (meta.lastState === 'checked' || meta.lastState === 'already')
      ) {
        return {
          id: m.id,
          label: meta.label || m.id,
          state: 'skipped',
          msg: '今日已完成',
          points: meta.lastCredit ?? null,
          credits: meta.credits ?? null,
        };
      }
      return null;
    }
    return typeof spec.skipFast === 'function' ? spec.skipFast(meta) : null;
  }

  /** 批量签到：派发前基于 metadata 跳过已完成账号；用 1 把平台级运行锁替代逐账号锁 */
  async function handleRun(request, env, force) {
    const list = await listEnabledAccounts(env);
    const origin = new URL(request.url).origin;
    // 与上层共享整轮截止时间（runAll / cron 传入），避免每层各自重新计 240s 导致总时长超标
    const rawDeadline = Number(env.RUN_DEADLINE);
    const sharedDeadline = Number.isFinite(rawDeadline) && rawDeadline > 0 ? rawDeadline : Infinity;
    const deadline = Math.min(Date.now() + runBudgetMs(env), sharedDeadline);
    const preSkipped = [];
    const pendingList = [];
    for (const m of list) {
      const fast = !force ? metaSkipRow(m) : null;
      if (fast) preSkipped.push(fast);
      else pendingList.push(m);
    }

    let executed = [];
    let selfSkipped = false;
    let lockedBusy = false;
    if (pendingList.length) {
      const chunks = [];
      const batch = runBatchSize(env, platform);
      // 排序：今天还没跑过的账号优先；今天已经失败过的账号排到最后，并且每个单独成片。
      // 之前固定按 KV 列表顺序切片，只要排在前面的一个账号持续超时/挂起，它所在分片
      // 后面的账号每一轮都跟着被截成 busy，永远轮不到（批量时大量账号“今日未签”的根因之一）。
      const failedToday = (m) => {
        const md = m && m.metadata;
        return !!(md && typeof md === 'object' && md.ranToday === true
          && ['error', 'token_dead', 'rate', 'cooldown'].includes(String(md.lastState || '')));
      };
      const freshPending = pendingList.filter((m) => !failedToday(m));
      const retryPending = pendingList.filter((m) => failedToday(m));
      for (let i = 0; i < freshPending.length; i += batch) chunks.push(freshPending.slice(i, i + batch));
      for (const m of retryPending) chunks.push([m]);
      let fallbackUsed = false;
      const sharedBudget = env && env.RUN_PARENT_BUDGET && typeof env.RUN_PARENT_BUDGET === 'object'
        ? env.RUN_PARENT_BUDGET
        : null;
      const parentBudget = sharedBudget ? (Number(sharedBudget.total) || runParentSubreqBudget(env)) : runParentSubreqBudget(env);
      let dispatched = 0;
      // 本地兜底配额：每次 invocation 最多只在本地接住 1 个分片。
      // 分步任务里 5 个平台共享同一个 invocation 的 50 个外部子请求额度，如果每个平台都回退本地，
      // 上游请求叠加起来必然 Too many subrequests（还会把正常账号误记成失败）。
      const claimLocalFallback = () => {
        if (fallbackUsed) return false;
        if (sharedBudget && Number(sharedBudget.localFallbackUsed || 0) >= 1) return false;
        fallbackUsed = true;
        if (sharedBudget) sharedBudget.localFallbackUsed = Number(sharedBudget.localFallbackUsed || 0) + 1;
        return true;
      };
      // 本地兜底不按「整分片」硬吃：按父 invocation 剩余外部子请求预算估算本批最多能安全容纳几个账号，
      // 超出的账号直接标 busy 留到下一轮（账号锁与 deadline 仍由 runIdsLocally 负责）。
      const fallbackSplit = (chunk) => {
        const ids = chunk.map((meta) => meta.id);
        const cost = UPSTREAM_FETCH_COST[platform] || 12;
        const selfUsed = sharedBudget ? Math.max(0, parentBudget - Number(sharedBudget.remaining || 0)) : dispatched;
        const extLeft = sharedBudget ? Math.max(0, LOCAL_EXTERNAL_SUBREQ_BUDGET - selfUsed) : 44;
        const safe = Math.max(1, Math.floor(extLeft / cost));
        const take = Math.min(ids.length, safe);
        return { takeIds: ids.slice(0, take), rest: chunk.slice(take), safe };
      };
      const runLocalFallback = async (chunk) => {
        const split = fallbackSplit(chunk);
        const dlLocal = Math.max(Date.now() + 1500, deadline - 500);
        const got = await runIdsLocally(env, split.takeIds, force, dlLocal, { ignoreRunLock: true });
        if (split.rest.length) {
          logEvent(env, 'warn', 'self_request.fallback_trimmed', {
            platform, accounts: chunk.length, take: split.takeIds.length, rest: split.rest.length,
          });
          recordMetric(env, 'self_request', [platform, 'fallback_trimmed'], [split.rest.length]);
          for (const meta of split.rest) {
            got.push({
              id: meta.id,
              label: (meta.metadata && meta.metadata.label) || meta.id,
              state: 'busy',
              msg: '父调用剩余子请求预算不足，本分片仅本地兜底 ' + split.takeIds.length + ' 个账号，其余留到下一轮',
            });
          }
        }
        return got;
      };
      const chunkBusy = (chunk, msg) => chunk.map((meta) => ({
        id: meta.id,
        label: (meta.metadata && meta.metadata.label) || meta.id,
        state: 'busy',
        msg,
      }));

      // 平台锁 TTL 跟本轮实际截止时间走：分步任务每步 ~20s，只锁 ~40s。
      // 之前固定用「RUN_BUDGET_MS + 30s = 270s」，一旦 invocation 被运行时强杀
      // 没走到 finally 释放，接下来 4 分多钟内手动单账号签到/下一轮任务全被锁成 busy。
      const runLockTtl = Math.max(20000, Math.min(runLockTtlMs(env), Math.max(0, deadline - Date.now()) + 20000));
      const locked = await withKvLock(kv(env), 'run:' + platform, async () => {
        const grouped = await runPool(chunks, 2, async (chunk) => {
          if (Date.now() >= deadline) {
            return chunkBusy(chunk, '本次运行时间预算已到，留到下一轮');
          }
          // 预算尾巴分片不再派发：剩余时间不够跑完最慢一个账号时，发出去也只会被父调用 abort，
          // 既浪费一次子请求，又可能留下父调用已放弃、子分片仍在后台跑的孤儿执行。
          const minChunkMs = Math.min(6000, Math.max(2500, Math.floor(runJobStepBudgetMs(env) / 2)));
          if (Date.now() >= deadline - minChunkMs) {
            return chunkBusy(chunk, '本次运行时间预算不足，留到下一轮');
          }
          const exhausted = sharedBudget ? sharedBudget.remaining <= 0 : dispatched >= parentBudget;
          if (exhausted) {
            logEvent(env, 'warn', 'self_request.budget', { platform, accounts: chunk.length, budget: parentBudget });
            recordMetric(env, 'self_request', [platform, 'budget'], [chunk.length]);
            return chunkBusy(chunk, '本次运行的子请求预算已到，留到下一轮');
          }
          const ids = chunk.map((meta) => meta.id);
          // 子请求比父截止时间提前 1.2s 收尾，父调用在 selfRunBatch 里再多等 3s：
          // 子请求能正常返回结果并落盘，不会出现「父已放弃、子还在后台写」的双跑竞态。
          const childDeadline = Math.max(Date.now() + 1200, deadline - 1200);
          // 本次 invocation 已确认自请求通道不可用（例如没绑 SELF 且公网回环被 1042 拒绝）：
          // 不再为每个分片重复撞一次必然失败的请求，本地最多接住 1 个分片，其余留到下一轮。
          const channelDown = !!sharedBudget && (
            sharedBudget.selfUnavailable === true
            || !!(sharedBudget.selfUnavailable && sharedBudget.selfUnavailable[platform])
          );
          if (channelDown) {
            if (claimLocalFallback()) {
              logEvent(env, 'warn', 'self_request.fallback', { platform, accounts: chunk.length, error: 'selfUnavailable' });
              recordMetric(env, 'self_request', [platform, 'fallback'], [chunk.length]);
              return await runLocalFallback(chunk);
            }
            selfSkipped = true;
            return chunkBusy(chunk, '分片自请求不可用，留到下一轮重试');
          }
          if (sharedBudget) sharedBudget.remaining--;
          dispatched++;
          try {
            const got = await selfRunBatch(origin, env, ids, force, childDeadline);
            const byId = new Map(got.map((r) => [String(r && r.id), r]));
            return chunk.map((meta) => byId.get(meta.id) || {
              id: meta.id,
              label: (meta.metadata && meta.metadata.label) || meta.id,
              state: 'error',
              msg: '自请求没有返回这个账号的结果',
            });
          } catch (e) {
            if (e && e.timedOut) {
              // 子调用只是慢（可能仍在后台收尾）：父调用立刻本地重跑同一批会双跑并引发令牌轮换竞态，
              // 直接留到下一轮，由 metadata / 已落盘结果去重。
              logEvent(env, 'warn', 'self_request.timeout', { platform, accounts: chunk.length, error: friendlyError(e) });
              recordMetric(env, 'self_request', [platform, 'timeout'], [chunk.length]);
              return chunkBusy(chunk, '分片处理超时，留到下一轮');
            }
            if (sharedBudget) {
              // 只有传输层/网络类失败才标记该平台的远程分片通道不可用；HTTP 业务错误不跨平台污染
              if (e && e.transport) {
                if (!sharedBudget.selfUnavailable || typeof sharedBudget.selfUnavailable !== 'object') sharedBudget.selfUnavailable = {};
                sharedBudget.selfUnavailable[platform] = true;
              } else {
                logEvent(env, 'warn', 'self_request.business_error', {
                  platform, accounts: chunk.length, status: e && e.status, error: friendlyError(e),
                });
              }
            }
            // 本地兜底前必须确认还有配额：每个 invocation 只允许 1 个分片回退到本地，
            // 且 runIdsLocally 自己会守 deadline，时间不够返回 busy，不会误记成 error。
            if (claimLocalFallback()) {
              logEvent(env, 'warn', 'self_request.fallback', {
                platform,
                accounts: chunk.length,
                error: friendlyError(e),
              });
              recordMetric(env, 'self_request', [platform, 'fallback'], [chunk.length]);
              return await runLocalFallback(chunk);
            }
            selfSkipped = true;
            logEvent(env, 'warn', 'self_request.skipped', {
              platform,
              accounts: chunk.length,
              error: friendlyError(e),
            });
            recordMetric(env, 'self_request', [platform, 'skipped'], [chunk.length]);
            return chunkBusy(chunk, '分片自请求不可用，本次未执行：' + friendlyError(e));
          }
        });
        return grouped.flat();
      }, runLockTtl);
      if (locked.busy) {
        lockedBusy = true;
        executed = pendingList.map((meta) => ({
          id: meta.id,
          label: (meta.metadata && meta.metadata.label) || meta.id,
          state: 'busy',
          msg: '本平台正在批量签到中，请稍后重试',
        }));
      } else {
        executed = locked.value || [];
      }
    }

    const results = [...preSkipped, ...executed];
    // 把提前跳过（skipped/already）的行也交给 recordStats：已有一致记录的账号 0 次写，
    // 但若之前因孤儿分片/超时漏记了当日统计，这里会自动把缺失的日桶补回来。
    await recordStats(env, results);
    return json({
      at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
      accounts: results.length,
      count: results.length,
      checked: results.filter((r) => r.state === 'checked').length,
      already: results.filter((r) => r.state === 'already' || r.state === 'skipped').length,
      failed: results.filter((r) => FAIL_STATES.has(String(r.state || ''))).length,
      cooling: results.filter((r) => ['rate', 'cooldown'].includes(r.state)).length,
      pending: results.filter((r) => r.state === 'pending' || r.state === 'confirming').length,
      skipped: results.filter((r) => r.state === 'skipped').length,
      busy: results.filter((r) => r.state === 'busy').length,
      // locked=true 表示本平台被另一轮运行占着，整批 busy 只是“等一会儿再试”，
      // 分步任务据此避免把它当成停滞或最终结果。
      ...(lockedBusy ? { locked: true } : {}),
      ...(selfSkipped ? { warning: '分片自请求不可用，本次只本地处理了 1 个分片，剩余账号留到下一轮（请确认部署已启用 SELF Service Binding）' } : {}),
      results,
    });
  }

  /** 单账号签到：控制台每一行的「签到 / 重签」按钮走这里 */
  async function handleRunOne(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const id = String(body.id ?? '').trim();
    const force = body.force === true || body.force === 1 || body.force === '1';
    // 批量签到由外层 handleRun 统一记统计，自请求带 stats:false，别把同一次运行记两遍
    const withStats = body.stats !== false;
    if (!id) return json({ error: '缺少 id' }, 400);

    let acct;
    try {
      acct = await getAccount(env, id);
    } catch (e) {
      logEvent(env, 'error', 'account.decrypt_failed', { platform, account: id, error: String((e && e.message) || e) });
      recordMetric(env, 'account_error', [platform, 'decrypt'], [1]);
      // 解密失败（记录损坏 / 换了 MASTER_KEY）不该让接口 500，给个能指导用户处理的提示
      return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
    }
    if (!acct) return json({ error: '账号不存在' }, 404);

    let r;
    try {
      r = await runSigninLocked(env, acct, { force });
    } catch (e) {
      logEvent(env, 'error', 'signin.exception', { platform, account: id, error: String((e && e.message) || e) });
      r = await persistSigninException(env, acct, e);
    }
    if (r.failStreak == null) r.failStreak = Number(acct.failStreak) || 0;
    if (withStats) await recordStats(env, [r]);
    return json(r);
  }

  async function handleList(request, env) {
    const list = await listAccounts(env);
    const now = Date.now();
    const today = bjDay(now);

    // 优先用 KV 里的 metadata：多数情况下整个列表一次解密都不用做。
    // 没带 metadata、或 metadata 是旧版本（缺新字段）的老记录才真读一遍密文，
    // 且单条失败只标记出来，不让整个列表 500。
    const need = list.filter((m) => !m.metadata || typeof m.metadata !== 'object' || m.metadata.v !== META_VER);
    // 单次只解密前 LIST_DECRYPT_CAP 条：其余的这次先不显示，等渐进迁移把它们
    // 带到新 metadata 之后自然就出现在列表里，避免一次性全量解密触发 1102。
    const decryptCap = listDecryptCap(env);
    const needHead = need.slice(0, decryptCap);
    const pendingIds = need.slice(decryptCap).map((m) => m.id);
    const pendingSet = new Set(pendingIds);
    const loaded = new Map();
    const brokenIds = [];
    const brokenSet = new Set();
    const needMigrate = [];
    if (needHead.length) {
      const settled = await Promise.allSettled(needHead.map((m) => getAccount(env, m.id)));
      settled.forEach((s, i) => {
        if (s.status === 'fulfilled' && s.value) {
          loaded.set(needHead[i].id, publicAccount(s.value, now, today));
          needMigrate.push(needHead[i].id);
        } else {
          if (!brokenSet.has(needHead[i].id)) {
            brokenSet.add(needHead[i].id);
            brokenIds.push(needHead[i].id);
          }
        }
      });
    }

    // 渐进迁移旧记录：旧 metadata 补全 + v1 密文重写为带 AAD 的 v2。
    // 必须在账号锁内重读后再写，避免列表快照覆盖并发签到刚更新的令牌；
    // 每次最多处理 10 条，剩下的下次打开列表继续。
    if (needMigrate.length) {
      const migrateCap = masterKeyCandidates(env).length > 1 ? 5 : 10;
      await Promise.allSettled(needMigrate.slice(0, migrateCap).map((id) =>
        withAccountLock(env, id, async (fresh) => {
          if (fresh) await putAccount(env, fresh);
        })
      ));
    }

    const extra = listHooks && listHooks.extra ? await listHooks.extra(env, { now, today }) : null;
    // 连签来自本地统计键，读 3 个月足够；失败就当没有，不影响列表
    const streaks = await statStreaks(env, now).catch(() => new Map());
    const accounts = [];
    for (const m of list) {
      // 旧版本 metadata 可能缺新字段，这种情况用刚解密出来的那份，别为了省一次解密让页面少显示
      const metaOk = m.metadata && typeof m.metadata === 'object' && m.metadata.v === META_VER;
      const a = metaOk ? m.metadata : loaded.get(m.id);
      if (!a) {
        // 还没轮到解密的旧记录不算损坏，别把它们误报成「无法解密」
        if (!pendingSet.has(m.id) && !brokenSet.has(m.id)) {
          brokenSet.add(m.id);
          brokenIds.push(m.id);
        }
        continue;
      }
      // today / signedToday / ranToday 跨天会过期，按当前时间重新判定
      const item = {
        ...a,
        enabled: a.enabled !== false,
        today,
        signedToday: a.lastOkDate === today,
        ranToday: !!a.lastRun && String(a.lastRun).slice(0, 10) === today,
        cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
        // 令牌与私钥永不下发
      };
      if (streaks.has(m.id)) item.statStreak = streaks.get(m.id);
      if (listHooks && listHooks.patch) Object.assign(item, listHooks.patch(item, { now, today }, extra));
      accounts.push(item);
    }
    return json({
      count: accounts.length,
      today,
      accounts,
      ...(extra || {}),
      broken: brokenIds.length,
      brokenIds: brokenIds.slice(0, 20),
      // 旧记录超过单次解密上限：这次先不显示，刷新几次后随渐进迁移出现
      pending: pendingIds.length,
      pendingIds: pendingIds.slice(0, 20),
    });
  }

  async function handleRemove(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const id = String(body.id ?? '').trim();
    if (!id) return json({ error: '缺少 id' }, 400);
    // 删除必须与签到共用账号锁：否则在途签到会在 tombstone 读与写回之间把记录复活。
    const locked = await withAccountLock(env, id, async (old) => {
      // 删除前先读旧记录：去重索引要靠它清理，否则下次用同一 uid 添加会被索引误导。
      // 解不开或损坏也照常删除，清索引失败只是旁路。
      // 先写短 TTL tombstone，再删记录；正在跑的签到写回时会被 putAccount 拒绝。
      await kv(env).put(deletedKey(id), '1', { expirationTtl: 86400 });
      await kv(env).delete(acctKey(id));
      if (indexOf && old) {
        for (const it of indexOf(old) || []) await indexDelete(env, it.kind, it.value);
      }
      return true;
    });
    if (locked.busy) return json({ error: '账号正在处理中，请稍后重试' }, 409);
    invalidateStatsCache(env);
    logEvent(env, 'info', 'accounts.remove', { platform, account: id });
    return json({ ok: true, removed: id });
  }

  /** 批量删除：一次请求删多条，逐条独立 try/catch，单条失败不影响其它条 */
  async function handleBulkRemove(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const allIds = Array.from(new Set(
      (Array.isArray(body.ids) ? body.ids : [])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean)
    ));
    if (!allIds.length) return json({ error: '缺少 ids' }, 400);
    // 单次请求最多处理 100 条：超出的 ID 明确放进 ignoredIds 交还前端分批，绝不静默截断
    const ids = allIds.slice(0, 100);
    const ignoredIds = allIds.slice(100);
    const removed = [];
    const failed = [];
    await runPool(ids, 4, async (id) => {
      try {
        const locked = await withAccountLock(env, id, async (old) => {
          await kv(env).put(deletedKey(id), '1', { expirationTtl: 86400 });
          await kv(env).delete(acctKey(id));
          if (indexOf && old) {
            for (const it of indexOf(old) || []) await indexDelete(env, it.kind, it.value);
          }
          return true;
        }, 300000, { tolerateError: true });
        if (locked.busy) failed.push(id);
        else removed.push(id);
      } catch {
        failed.push(id);
      }
    });
    logEvent(env, 'info', 'accounts.bulk_remove', { platform, removed: removed.length, failed: failed.length, ignored: ignoredIds.length });
    if (removed.length) invalidateStatsCache(env);
    return json({ ok: true, removed, failed, ignoredIds, partial: failed.length > 0 || ignoredIds.length > 0 });
  }

  /** 改备注：昵称取不到时就靠这个，改成什么由用户定 */
  async function handleRename(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const id = String(body.id ?? '').trim();
    const label = String(body.label ?? '').trim().slice(0, 40);
    if (!id) return json({ error: '缺少 id' }, 400);
    if (!label) return json({ error: '备注不能为空' }, 400);

    let locked;
    try {
      locked = await withAccountLock(env, id, async (acct) => {
        if (!acct) return null;
        acct.label = label;
        if (!(await putAccount(env, acct))) return null;
        return acct;
      });
    } catch {
      return json({ error: '读取或写入账号失败，请稍后重试' }, 503);
    }
    if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
    if (!locked.value) return json({ error: '账号不存在' }, 404);
    invalidateStatsCache(env);
    return json({ ok: true, id, label });
  }

  /**
   * 启停账号：
   *   { id, enabled }     只改一个账号
   *   { all: true, enabled } 改这个平台的全部账号
   * 停用只影响后续批量/Cron 签到；手动单账号签到也会被跳过。
   */
  async function handleEnable(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    if (typeof body.enabled !== 'boolean') return json({ error: '缺少 enabled（true/false）' }, 400);
    const enabled = body.enabled;

    if (body.all === true) {
      const list = await listAccounts(env);
      // 游标分批：单次请求约 10 次 KV 操作/账号，50 个账号约 500 次；避免一次调用撞上 1,000 次内部服务操作上限
      const cursor = Math.max(0, Math.floor(Number(body.cursor) || 0));
      const limit = Math.max(1, Math.min(50, Math.floor(Number(body.limit) || 50)));
      const slice = list.slice(cursor, cursor + limit);
      const next = cursor + limit < list.length ? cursor + limit : null;
      let updated = 0;
      let unchanged = 0;
      let busy = 0;
      let failed = 0;
      await runPool(slice, 4, async (m) => {
        // metadata 里已有当前版本 enabled：状态没变的账号直接跳过，省掉整把锁的 KV 开销
        const meta = m.metadata && typeof m.metadata === 'object' ? m.metadata : null;
        if (meta && meta.v === META_VER && typeof meta.enabled === 'boolean' && meta.enabled === enabled) {
          unchanged++;
          return;
        }
        try {
          const r = await withAccountLock(env, m.id, async (acct) => {
            if (!acct) return 'gone';
            if ((acct.enabled !== false) === enabled) return 'unchanged';
            acct.enabled = enabled;
            if (!(await putAccount(env, acct))) return 'gone';
            return 'updated';
          });
          if (r.busy) busy++;
          else if (r.value === 'updated') updated++;
          else unchanged++;
        } catch {
          failed++;
        }
      });
      const partial = busy > 0 || failed > 0;
      return json({ ok: true, all: true, enabled, total: list.length, updated, unchanged, busy, failed, cursor, next, partial, hasMore: next != null });
    }

    const id = String(body.id ?? '').trim();
    if (!id) return json({ error: '缺少 id' }, 400);
    let locked;
    try {
      locked = await withAccountLock(env, id, async (acct) => {
        if (!acct) return null;
        acct.enabled = enabled;
        if (!(await putAccount(env, acct))) return null;
        return acct;
      });
    } catch {
      return json({ error: '读取或写入账号失败，请稍后重试' }, 503);
    }
    if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
    if (!locked.value) return json({ error: '账号不存在' }, 404);
    return json({ ok: true, id, enabled });
  }

  /** 原生 Cron Trigger 没有 request、拿不到自己的域名，域名由外壳缓存在 env.SELF_ORIGIN */
  return {
    acctKey,
    sealRecord,
    openRecord,
    listAccounts,
    listEnabledAccounts,
    getAccount,
    putAccount,
    importAccount,
    findByIndex,
    publicAccount,
    recordStats,
    statStreaks,
    trackFailStreak,
    withAccountLock,
    runSigninLocked,
    reloadIfRotated,
    selfRunBatch,
    handleRun,
    handleRunOne,
    handleRunBatch,
    handleList,
    handleRemove,
    handleBulkRemove,
    handleRename,
    handleEnable,
  };
}

/* 模块入口只接受经外壳派发的内部请求：用一个进程内 Symbol 标记，不再把 ADMIN_TOKEN 明文塞进 Request 头后模块二次鉴权 */
const MODULE_AUTH = Symbol('module-auth');
function trustedCtx(ctx) {
  return {
    [MODULE_AUTH]: true,
    waitUntil: (p) => (ctx && typeof ctx.waitUntil === 'function' ? ctx.waitUntil(p) : Promise.resolve(p)),
    passThroughOnException: () => { if (ctx && typeof ctx.passThroughOnException === 'function') ctx.passThroughOnException(); },
  };
}

/**
 * 模块入口：统一处理路径归一、内部调用鉴权与异常兜底，
 * 各平台只交一张「方法 + 路径 → 处理函数」的路由表。
 */
function makeModuleFetch({ routes }) {
  return async function fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();
    try {
      if (!path.startsWith('/api/')) return json({ error: 'not found' }, 404);
      if (!(ctx && ctx[MODULE_AUTH] === true)) return json({ error: 'forbidden' }, 403);
      const hit = routes[method + ' ' + path];
      if (!hit) return json({ error: 'not found' }, 404);
      return await hit(request, env, url);
    } catch (e) {
      if (e && e.expose && e.status && e.status < 500) return json({ error: e.message }, e.status);
      // 与顶层 500 保持一致：不把内部错误回显给调用方，详细原因只写进结构化日志
      logEvent(env, 'error', 'module.exception', { path, method, error: String(e && e.message || e) });
      return json({ error: '服务器内部错误' }, 500);
    }
  };
}


/* ================================================================== */
/* 模块一：Trae —— 设备身份 / 扫码授权 / 签到 */
/* ================================================================== */

const Trae = (() => {
const API = 'https://api.trae.cn';

const EP = {
  claim: '/trae/api/v2/ug/checkin_credits/claim',
  status: '/trae/api/v2/ug/checkin_credits/status',
  // 客户端「可用积分」来源：usage_summary.total_amount - consumed_amount
  balance: '/trae/api/v2/pay/ide_user_ent_usage',
  entitle: '/trae/api/v2/pay/user_current_entitlement_list',
  exchange: '/trae/api/v3/oauth/ExchangeToken',
  exchangeLegacy: 'https://api.trae.com.cn/cloudide/api/v3/trae/oauth/ExchangeToken',
};

const CLIENT_ID_IDE = 'ono9krqynydwx5';
const CLIENT_ID_OLD = 'en1oxy7wnw8j9n';
const IDE_VERSION = UPSTREAM_VERSIONS.trae.ide;
const UA = 'Trae/' + IDE_VERSION;

/* 扫码登录（网页授权）用到的固定参数，随官网版本更新而变 */
const AUTHORIZE_BASE = 'https://www.trae.cn';
const OAUTH_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
const OAUTH_APP_VERSION = UPSTREAM_VERSIONS.trae.oauthApp;
const OAUTH_PLUGIN_VERSION = UPSTREAM_VERSIONS.trae.oauthPlugin;

/* 回调地址：官网只认 http://127.0.0.1:<端口>，换成域名（包括 localhost、https、无端口）
   都会让登录页立刻显示「登录失败 · 网络错误」，与扫码无关。
   所以固定指向本机一个没有服务的端口：登录完成后浏览器会停在一个打不开的页面，
   用户把地址栏里的整段链接粘回控制台即可完成绑定。 */
const CALLBACK_LOCAL = 'http://127.0.0.1:17388/authorize';
/* Trae 产品线的授权参数：client_id 与 platform 必须成对，随官网版本更新而变 */
const TRAE_LINE = { authFrom: 'trae', clientId: 'ono9krqynydwx5', platform: 'IDE_PC', label: 'Trae' };
const LOGIN_TTL = 900; // 登录会话 15 分钟
const LOGIN_LATEST = 'login:latest';

const REQ_BODY = '{"req_source": 1}';
const CODE_OK = 0;
const CODE_ALREADY = 9095;
const CODE_RATE = 9074;
const AUTH_FAIL_CODES = [1001, 1002, 401, 403];
const COOLDOWN_MIN = 55;

/* ------------------------------------------------------------------ */
/* 编码工具（复用共享 _enc/_dec，模块内仍用 enc/dec 短名）             */
/* ------------------------------------------------------------------ */

const enc = _enc;
const dec = _dec;

/* ------------------------------------------------------------------ */
/* 加密：委托共享函数，只传入模块特有的参数                              */
/* ------------------------------------------------------------------ */

const TRAE_INFO = 'trae-signin/v1/account';

/* ------------------------------------------------------------------ */
/* ECDSA：P-256 / SHA-256，输出 base64(DER)，低 s 归一化               */
/* ------------------------------------------------------------------ */

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function pemToDer(pem) {
  const body = String(pem)
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s+/g, '');
  return b64decode(body);
}

function bytesToBig(bytes) {
  let h = '';
  for (const b of bytes) h += b.toString(16).padStart(2, '0');
  return h ? BigInt('0x' + h) : 0n;
}

function bigToBytes(x) {
  let h = x.toString(16);
  if (h.length % 2) h = '0' + h;
  const out = [];
  for (let i = 0; i < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2), 16));
  return Uint8Array.from(out);
}

/** DER INTEGER：去前导零，最高位为 1 时补 0x00 保证正整数 */
function derInt(bytes) {
  const arr = Array.from(bytes);
  let i = 0;
  while (i < arr.length - 1 && arr[i] === 0) i++;
  let v = arr.slice(i);
  if (v.length === 0 || (v[0] & 0x80)) v = [0, ...v];
  return [0x02, v.length, ...v];
}

/** DER SEQUENCE { INTEGER r, INTEGER s } —— 长度均 < 128，单字节长度即可 */
function derSig(rBytes, sBytes) {
  const body = derInt(rBytes).concat(derInt(sBytes));
  return Uint8Array.from([0x30, body.length, ...body]);
}

/** 简易 DER TLV 读取，只解决本文件需要的结构 */
function derNext(buf, i) {
  const tag = buf[i++];
  let len = buf[i++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let k = 0; k < n; k++) len = len * 256 + buf[i++];
  }
  return { tag, val: buf.subarray(i, i + len), next: i + len };
}

/** 从 SEC1（BEGIN EC PRIVATE KEY）里取私钥标量 */
function sec1Scalar(pem) {
  const der = pemToDer(pem);
  const outer = derNext(der, 0);
  if (outer.tag !== 0x30) throw new Error('SEC1 私钥结构异常');
  let i = 0;
  let d = null;
  while (i < outer.val.length) {
    const node = derNext(outer.val, i);
    if (node.tag === 0x04 && !d) d = node.val;
    i = node.next;
  }
  if (!d) throw new Error('SEC1 私钥里没找到私钥标量');
  return d;
}

/** 从 SPKI 公钥里取 P-256 的 x / y */
function spkiPoint(pem) {
  const der = pemToDer(pem);
  const outer = derNext(der, 0);
  if (outer.tag !== 0x30) throw new Error('公钥结构异常');
  const alg = derNext(outer.val, 0);
  const bits = derNext(outer.val, alg.next);
  if (bits.tag !== 0x03 || bits.val[0] !== 0 || bits.val[1] !== 0x04) {
    throw new Error('公钥不是未压缩的 P-256 点');
  }
  return { x: bits.val.subarray(2, 34), y: bits.val.subarray(34, 66) };
}

const ecdsaAlg = { name: 'ECDSA', namedCurve: 'P-256' };

/* 设备私钥导入结果按 PEM 缓存：一次签到会构造多次 DeviceProof，
   每次都 importKey 在免费版 10ms CPU 预算里很贵；isolate 内复用即可。 */
const _privKeyCache = new Map();
const PRIV_KEY_CACHE_MAX = 32;

/** 导入设备私钥：优先 PKCS#8，失败则按 SEC1 + 公钥补 x/y 走 JWK */
function importPrivateKey(pem, pubPem) {
  if (!pem) return Promise.reject(new Error('缺少设备私钥'));
  const cacheKey = pem + '\n' + (pubPem || '');
  const cached = _privKeyCache.get(cacheKey);
  if (cached) return cached;
  const task = (async () => {
    try {
      return await crypto.subtle.importKey('pkcs8', pemToDer(pem), ecdsaAlg, false, ['sign']);
    } catch (e) {
      if (!pubPem) throw new Error('私钥不是 PKCS#8，且没有公钥可用于 SEC1 转换');
      const d = sec1Scalar(pem);
      const { x, y } = spkiPoint(pubPem);
      return crypto.subtle.importKey(
        'jwk',
        { kty: 'EC', crv: 'P-256', d: b64urlEncode(d), x: b64urlEncode(x), y: b64urlEncode(y), ext: true },
        ecdsaAlg,
        false,
        ['sign']
      );
    }
  })();
  _privKeyCache.set(cacheKey, task);
  // 只保留最近导入的少量账号；超限时丢掉最早的一条
  if (_privKeyCache.size > PRIV_KEY_CACHE_MAX) {
    _privKeyCache.delete(_privKeyCache.keys().next().value);
  }
  // 导入失败不要把失败结果永久缓存，下次换了公钥/私钥还能重试
  task.catch(() => {
    if (_privKeyCache.get(cacheKey) === task) _privKeyCache.delete(cacheKey);
  });
  return task;
}

/** 签名 canonical 串，返回 base64(DER)。低 s 归一化，与官方客户端的算法对齐。 */
async function ecSign(pem, data, pubPem) {
  const key = await importPrivateKey(pem, pubPem);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data));
  const r = bytesToBig(raw.subarray(0, 32));
  let s = bytesToBig(raw.subarray(32));
  if (s > P256_N >> 1n) s = P256_N - s; // 低 s 归一化
  return b64encode(derSig(bigToBytes(r), bigToBytes(s)));
}

/* ------------------------------------------------------------------ */
/* 与 Trae 服务端交互                                                   */
/* ------------------------------------------------------------------ */

async function traeFetch(path, { method = 'POST', headers = {}, body = '{}', timeout = 20000, retries = 1 } = {}) {
  const url = path.startsWith('http') ? path : API + path;
  let lastErr = null;
  // 网络抖动/对端 5xx 多是临时性的，重试一次再判定失败，减少「偶发一次就被记成签到失败」
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: method === 'GET' ? undefined : body,
        signal: ctrl.signal,
      });
      const text = await readResponseTextBounded(res, 1024 * 1024);
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON 响应留给调用方从 text 里看 */
      }
      if (res.status < 500 || attempt >= retries) return { status: res.status, json, text };
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      lastErr = e;
      if (attempt >= retries) throw e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  throw lastErr || new Error('请求失败');
}

/** 签到/积分接口通用头：缺设备头会被服务端拒成 9074 */
function ugHeaders(token, acct) {
  const h = {
    Authorization: 'Cloud-IDE-JWT ' + token,
    'X-User-Region': 'CN',
    'User-Agent': UA,
    'Content-Type': 'application/json',
  };
  const did = String(acct?.deviceId ?? '').trim();
  if (did) h['x-device-id'] = did;
  h['x-device-type'] = String(acct?.deviceType || 'Windows');
  h['x-os-version'] = String(acct?.osVersion || '10.0.19045');
  h['x-app-version'] = IDE_VERSION;
  const brand = String(acct?.deviceBrand ?? '').trim();
  if (brand) h['x-device-brand'] = brand;
  return h;
}

/** 构造设备证明 (DeviceProof, DeviceInfo) */
async function buildProof(acct, path, clientId, platformCode, refreshToken) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = randomHex(16);
  const canonical = ['POST', path, clientId, refreshToken, String(ts), nonce].join('\n');
  const signature = await ecSign(acct.privateKeyPem, enc.encode(canonical), acct.publicKeyPem);
  return {
    proof: { Timestamp: ts, Nonce: nonce, Signature: signature },
    info: {
      DeviceID: String(acct.deviceId || ''),
      MachineID: String(acct.machineId || ''),
      PlatformCode: platformCode,
      DeviceType: 'PC',
      DeviceName: String(acct.deviceName || 'PC'),
      DeviceModel: String(acct.deviceModel || ''),
      ClientVersion: IDE_VERSION,
      DevicePublicKey: String(acct.publicKeyPem || ''),
      DeviceBrand: String(acct.deviceBrand || ''),
      DeviceCPU: '',
      OSInfo: String(acct.osInfo || 'Windows'),
      OSVersion: String(acct.osVersion || '10.0.19045'),
    },
  };
}

function explainRefreshErr(json, text) {
  const err = (json?.ResponseMetadata?.Error) || {};
  const code = err.Code;
  const msg = (err.Data && err.Data['__Message.error']) || err.Message || String(text).slice(0, 200);
  const hint =
    {
      20101: 'refreshToken 已失效或被别处轮换，请删掉该账号重新扫码登录',
      10101: 'refreshToken 与当前产品线不匹配，请用对应按钮重新扫码登录',
      20405: '服务端要求设备证明，但该账号缺少设备密钥，请删掉后重新扫码登录',
      20403: '设备密钥与令牌不匹配，请删掉该账号重新扫码登录',
    }[code] || '';
  return `code=${code ?? '?'} ${msg}${hint ? '（' + hint + '）' : ''}`;
}

/** 只有明确的鉴权类错误才应把账号标成 token_dead；网络/5xx 应保留重试机会。 */
function isAuthRefreshError(e) {
  const msg = String(e?.message || e || '');
  return /20101|20403|10101|20405|HTTP\s*401|HTTP\s*403|invalid_grant|refreshToken.*(失效|不匹配)/i.test(msg);
}

/**
 * 用 refreshToken 换新的双令牌。
 * 主接口要求设备证明，按「钥匙 × 产品线」三组组合依次尝试；
 * 账号没有设备材料时只能走备用端点（大概率失败，但报错更具体）。
 */
async function refreshTokens(acct) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) throw new Error('账号没有 refreshToken');

  const hasKeys = !!(acct.privateKeyPem && acct.publicKeyPem);

  if (!hasKeys) {
    const body = JSON.stringify({
      ClientID: CLIENT_ID_OLD,
      RefreshToken: rt,
      ClientSecret: '-',
      UserID: '',
    });
    const r = await traeFetch(EP.exchangeLegacy, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      body,
      retries: 0,
    });
    const token = r.json?.Result?.Token;
    if (r.status >= 400 || !token) throw new Error('刷新令牌失败: ' + explainRefreshErr(r.json, r.text));
    return {
      accessToken: token,
      refreshToken: r.json.Result.RefreshToken || rt,
    };
  }

  const combos = [
    [acct.clientId || CLIENT_ID_IDE, acct.platformCode || 'IDE_PC'],
    [CLIENT_ID_OLD, 'IDE_PC'],
    [CLIENT_ID_OLD, 'SOLO_PC'],
  ].filter((v, i, arr) => arr.findIndex((x) => x[0] === v[0] && x[1] === v[1]) === i);

  let lastErr = null;
  for (const [clientId, platformCode] of combos) {
    let built;
    try {
      built = await buildProof(acct, EP.exchange, clientId, platformCode, rt);
    } catch (e) {
      throw new Error('设备签名失败（检查设备私钥）: ' + e.message);
    }
    const body = JSON.stringify({
      ClientID: clientId,
      ClientSecret: '',
      RefreshToken: rt,
      DeviceInfo: built.info,
      DeviceProof: built.proof,
      IDEVersion: IDE_VERSION,
    });
    const r = await traeFetch(EP.exchange, {
      headers: { 'x-cloudide-token': '' },
      body,
      retries: 0,
    });
    const token = r.json?.Result?.Token;
    if (r.status < 400 && token) {
      return { accessToken: token, refreshToken: r.json.Result.RefreshToken || rt };
    }
    lastErr = explainRefreshErr(r.json, r.text);
    // 只有「不匹配」类错误才值得换一组钥匙，其它错误直接抛
    const raw = String(r.text || '');
    if (!raw.includes('10101') && !raw.includes('20403')) break;
  }
  throw new Error('刷新令牌失败: ' + (lastErr || '未知错误'));
}

/** 提交签到：0 成功 / 9095 今日已签 / 9074 限流 */
async function claim(token, acct) {
  const r = await traeFetch(EP.claim, { headers: ugHeaders(token, acct), body: REQ_BODY, retries: 0 });
  if (!r.json) return { status: r.status, code: '?', msg: String(r.text).slice(0, 160), points: null };
  const data = r.json.data;
  const rawPoints = data && typeof data === 'object' ? data.points ?? null : null;
  const n = Number(rawPoints);
  const points = rawPoints == null || !Number.isFinite(n) ? null : n;
  return {
    status: r.status,
    code: r.json.code ?? -1,
    msg: r.json.message || String(r.text).slice(0, 160),
    points,
  };
}

/** 查询今日签到状态：checked_in / 当日奖励额度（不是余额） */
async function statusOf(token, acct) {
  const r = await traeFetch(EP.status, { headers: ugHeaders(token, acct), body: REQ_BODY });
  if (!r.json) return { ok: false, code: '?', raw: String(r.text).slice(0, 160) };
  if (r.status >= 400) return { ok: false, code: r.json.code ?? -1, raw: String(r.text).slice(0, 160) };
  const base = Number(r.json.credits);
  const extra = Number(r.json.extra_credits);
  return {
    ok: true,
    checked: r.json.checked_in === true,
    // status 里的 credits/extra_credits 是「活动奖励额度」的展示值，不一定是本账号
    // 实际到账（免费号 100、会员 200，实测这个字段不随套餐变化），只做诊断，不拿来记账。
    credits: Number.isFinite(base) ? base : null,
    extraCredits: Number.isFinite(extra) ? extra : null,
    enable: r.json.enable ?? null,
    code: r.json.code ?? -1,
  };
}

/** 从 usage_summary / entitlement 包里算可用余额，保持和客户端一致 */
function balanceFrom(json) {
  if (!json || typeof json !== 'object') return null;
  const root = json.data && typeof json.data === 'object' ? json.data : json;
  const us = root.usage_summary || {};
  if (us.total_amount != null) {
    const total = Number(us.total_amount);
    const used = Number(us.consumed_amount || 0);
    if (Number.isFinite(total) && Number.isFinite(used)) return Math.max(total - used, 0);
  }
  const packs = root.user_entitlement_pack_list || [];
  let sum = 0;
  let found = false;
  for (const p of packs) {
    const limit = Number(p?.entitlement_base_info?.quota?.credits_limit || 0);
    const consumed = Number(p?.usage?.credits_amount || 0);
    if (limit > 0) {
      found = true;
      sum += Math.max(limit - consumed, 0);
    }
  }
  return found ? sum : null;
}

/** 查可用积分余额：优先客户端同源的 ide_user_ent_usage，失败再退回 entitlement 列表 */
async function creditsOf(token, acct, { fallback = true } = {}) {
  try {
    const r = await traeFetch(EP.balance, {
      headers: ugHeaders(token, acct),
      body: '{"require_usage":true,"req_source":1}',
    });
    const bal = balanceFrom(r.json);
    if (bal != null) return bal;
  } catch {
    /* 新接口失败时走旧接口兜底 */
  }
  // 算「今日到账差额」时只认同源余额接口：退回 entitlement 求和会掩盖接口失败，
  // 还可能把多个包的额度混进来，所以调用方可以要求不兜底。
  if (!fallback) return null;
  const r = await traeFetch(EP.entitle, { headers: ugHeaders(token, acct), body: '{"require_usage": true}' });
  return balanceFrom(r.json);
}

/** 余额差额 = 本次实际到账；超出 0~500 的差额按异常处理，不记账 */
function creditedFrom(before, after) {
  if (before == null || after == null) return null;
  const d = Math.round((Number(after) - Number(before)) * 100) / 100;
  return d > 0 && d <= 500 ? d : null;
}

/* ------------------------------------------------------------------ */
/* KV 读写                                                             */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 账号存储 / 列表 / 批量执行 / 统计：全部委托共享管道                   */
/* ------------------------------------------------------------------ */

const TRAE_BALANCE_CAL_MS = 6 * 3600e3;
const kit = makePlatformKit({
  kv: (env) => env.TRAE_KV,
  masterKey: (env) => env.TRAE_MASTER_KEY,
  info: TRAE_INFO,
  selfPrefix: '/trae',
  signin: (env, acct, opts) => signinOne(env, acct, opts),
  // 今天已完成、且既不需要作废旧到账值也不需要校准余额时直接跳过（省掉账号锁的两次 KV 写）
  skipFast: (acct) => {
    const now = Date.now();
    if (acct.lastOkDate !== bjDay(now)) return null;
    if (Number(acct.cooldownUntil || 0) > now) return null;
    const staleCredit = acct.lastCredit != null && !['balance', 'claim'].includes(String(acct.creditSource || ''));
    // 与 signinOne 的只读余额校准周期保持同一常量（之前一边 24h 一边 6h，导致 6h 校准分支几乎不可达）
    const staleBalance = !acct.balanceAt || now - Number(acct.balanceAt) > TRAE_BALANCE_CAL_MS;
    if (staleCredit || staleBalance) return null;
    return {
      id: acct.id,
      label: acct.label,
      state: 'skipped',
      msg: '今日已完成',
      points: acct.lastCredit ?? null,
      credits: acct.credits ?? null,
    };
  },
  // 稳定用户 id：重复扫码先查索引，未命中再回退全量解密（兼容没写索引的老记录）
  indexOf: (a) => [{ kind: 'uid', value: a.uid }],
  fields: (a) => ({
    lastCredit: a.lastCredit ?? null,
    // 只有用余额差额（或旧版 claim points）记下的到账才算可信；
    // 旧版本按 status 推算的 200 要显示成「待核对」，不能当真。
    creditVerified: ['balance', 'claim'].includes(String(a.creditSource || '')),
    plan: a.plan === 'member' || a.plan === 'free' ? a.plan : null,
    credits: typeof a.credits === 'number' ? Math.round(a.credits * 100) / 100 : null,
    totalCredit: a.totalCredit ?? 0,
    // 私钥只报"有没有配"这个布尔，内容永不出门
    hasKeys: !!(a.privateKeyPem && a.publicKeyPem),
    hasDevice: !!String(a.deviceId || '').trim(),
    // 令牌到期时间戳（秒）：前端据此提示「即将过期」，不泄露令牌内容
    tokenExpiresAt: jwtExp(a.accessToken) || 0,
  }),
});

const {
  sealRecord, openRecord, listAccounts, getAccount, putAccount, findByIndex,
  handleList, handleRemove, handleBulkRemove, handleRename, handleEnable, handleRun, handleRunOne, handleRunBatch,
} = kit;

/* ------------------------------------------------------------------ */
/* 时间与账号状态辅助                                                   */
/* ------------------------------------------------------------------ */

/** 9074 限流后按账号冷却，等下轮再补 */
function cooldownMinutes() {
  return COOLDOWN_MIN;
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false, retried = false, deadline = 0 } = {}) {
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  const now = Date.now();
  const today = bjDay(now);
  const base = { id: acct.id, label: acct.label };
  // 本轮时间预算已到：不再启动新的上游调用，干净地留到下一轮（不写 lastRun / failStreak）
  const outOfTime = () => ({ ...base, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' });
  if (dl && now >= dl) return outOfTime();

  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.ceil((acct.cooldownUntil - now) / 60000);
    return { ...base, state: 'cooldown', msg: `限流冷却中，约 ${left} 分钟` };
  }

  if (!force && acct.lastOkDate === today) {
    let changed = false;
    // 旧版本把 status.credits + extra_credits（150+50）当成「本次到账」，
    // 但那是活动展示值，免费号实际只到账 100。没有余额差额凭证的旧值一律作废，
    // 累计里如果加过这一笔也一起退回，避免把会员额度算到免费号头上。
    if (acct.lastCredit != null && !['balance', 'claim'].includes(String(acct.creditSource || ''))) {
      const old = Number(acct.lastCredit) || 0;
      if (old > 0 && Number(acct.totalCredit || 0) >= old) {
        acct.totalCredit = Math.max(0, Math.round((Number(acct.totalCredit) - old) * 100) / 100);
      }
      acct.lastCredit = null;
      acct.lastMsg = '今日已完成';
      acct.creditSource = 'unknown';
      changed = true;
    }
    // 余额每 6 小时最多校准一次，避免老版本把 status.credits 当余额写错后一直不纠正
    if (!acct.balanceAt || now - Number(acct.balanceAt) > TRAE_BALANCE_CAL_MS) {
      const bal = await creditsOf(String(acct.accessToken || ''), acct).catch(() => null);
      if (bal != null) {
        acct.credits = bal;
        acct.balanceAt = now;
        changed = true;
      }
    }
    if (changed) {
      acct.lastRun = now;
      await putAccount(env, acct);
    }
    return { ...base, state: 'skipped', msg: '今日已完成', points: acct.lastCredit ?? null, credits: acct.credits ?? null };
  }

  // 没有设备身份时，签到接口会直接按 9074 拒绝，且这个状态会自锁成冷却循环：
  // 提前判定成明确的错误，让用户去重新扫码，而不是每 55 分钟重试一次。
  if (!String(acct.deviceId || '').trim()) {
    acct.lastState = 'error';
    acct.lastMsg = '缺少设备身份（x-device-id），请删掉这个账号重新扫码';
    acct.lastRun = now;
    await putAccount(env, acct);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }

  // 1) 拿一个可用的 accessToken：还没过期就直接用，避免无谓轮换
  let token = String(acct.accessToken || '');
  let rtBefore = String(acct.refreshToken || '');
  const exp = jwtExp(token);
  const usable = token && (!exp || exp * 1000 - now > 120000);

  if (!usable) {
    try {
      rtBefore = String(acct.refreshToken || '');
      const t = await refreshTokens(acct);
      token = t.accessToken;
      acct.refreshToken = t.refreshToken;
      acct.accessToken = token;
      acct.tokenRefreshedAt = now;
      await putAccount(env, acct); // 先落盘：令牌链不能断
    } catch (e) {
      if (isRuntimeLimitError(e)) return { ...base, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      // 并发轮换：别处的调用可能刚把 refreshToken 换掉，KV 里的已不是本次用的旧令牌
      if (!retried) {
        const latest = await getAccount(env, acct.id).catch(() => null);
        if (latest && latest.refreshToken && latest.refreshToken !== rtBefore) {
          return signinOne(env, latest, { force, retried: true, deadline: dl });
        }
      }
      const dead = isAuthRefreshError(e);
      acct.lastState = dead ? 'token_dead' : 'error';
      acct.lastMsg = friendlyError(e);
      acct.lastRun = now;
      await putAccount(env, acct);
      return { ...base, state: acct.lastState, msg: acct.lastMsg };
    }
  }

  // 2) 先只读查一次今日状态：服务端说已签就直接收工，不再提交 claim。
  //    既省掉一次无用的写入请求，也避免把「今天已经签过」当成失败去重试。
  if (!force) {
    const st0 = await statusOf(token, acct).catch(() => null);
    if (st0 && st0.ok && st0.checked) {
      acct.lastState = 'already';
      acct.lastMsg = '今日已签（状态查询确认）';
      acct.lastOkDate = today;
      acct.cooldownUntil = 0;
      // status 的 credits 不能当到账金额：这里没有余额差额凭证，不猜数字
      if (acct.lastCredit != null && !['balance', 'claim'].includes(String(acct.creditSource || ''))) {
        acct.lastCredit = null;
        acct.creditSource = 'unknown';
      }
      const bal = await creditsOf(token, acct).catch(() => null);
      if (bal != null) { acct.credits = bal; acct.balanceAt = now; }
      acct.lastRun = now;
      await putAccount(env, acct);
      return { ...base, state: 'already', msg: '今日已签', credits: acct.credits ?? null };
    }
  }

  // 3) 提交签到（鉴权类错误刷新一次再试）
  // 时间预算不够开新的写入请求时直接留到下一轮（已刷新的令牌已在上面落盘，不会丢）
  if (dl && Date.now() >= dl - 1500) return outOfTime();
  // 先记下签到前余额：签完用差额算「本次实际到账」。status 里的 150+50 只是活动
  // 展示值（免费号实际 100、会员 200），不能拿来记账。
  const balBefore = await creditsOf(token, acct, { fallback: false }).catch(() => null);
  let res = await claim(token, acct);

  // 业务 code 缺失时，HTTP 401/403 本身也足以判定凭证失效（上游偶发只回状态码）。
  let effBalBefore = balBefore;
  if (AUTH_FAIL_CODES.includes(res.code) || res.status === 401 || res.status === 403) {
    try {
      rtBefore = String(acct.refreshToken || '');
      const t = await refreshTokens(acct);
      token = t.accessToken;
      acct.refreshToken = t.refreshToken;
      acct.accessToken = token;
      acct.tokenRefreshedAt = Date.now();
      await putAccount(env, acct);
      // 刷新后重新拉一次签到前余额，避免差额丢失
      if (effBalBefore == null) effBalBefore = await creditsOf(token, acct, { fallback: false }).catch(() => null);
      res = await claim(token, acct);
    } catch (e) {
      if (isRuntimeLimitError(e)) return { ...base, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      if (!retried) {
        const latest = await getAccount(env, acct.id).catch(() => null);
        if (latest && latest.refreshToken && latest.refreshToken !== rtBefore) {
          return signinOne(env, latest, { force, retried: true, deadline: dl });
        }
      }
      const dead = isAuthRefreshError(e);
      acct.lastState = dead ? 'token_dead' : 'error';
      acct.lastMsg = friendlyError(e);
      acct.lastRun = now;
      await putAccount(env, acct);
      return { ...base, state: acct.lastState, msg: acct.lastMsg };
    }
  }

  acct.lastRun = now;

  // 4) 限流：9074/429 才按账号长冷却；5xx 是上游故障，不能伪装成限流 55 分钟
  if (res.status >= 500) {
    acct.cooldownUntil = now + 10 * 60000;
    acct.lastState = 'error';
    acct.lastMsg = `上游 5xx（HTTP ${res.status}），10 分钟后重试`;
    await putAccount(env, acct);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }
  if (res.code === CODE_RATE || res.status === 429) {
    const mins = cooldownMinutes();
    acct.cooldownUntil = now + mins * 60000;
    acct.lastState = 'rate';
    acct.lastMsg = `限流 9074，冷却 ${mins} 分钟`;
    await putAccount(env, acct);
    return { ...base, state: 'rate', msg: acct.lastMsg };
  }

  // 5) 今日已签
  if (res.code === CODE_ALREADY) {
    acct.lastState = 'already';
    acct.lastMsg = '今日已签';
    acct.lastOkDate = today;
    acct.cooldownUntil = 0;
    // 没有余额差额凭证时不要用 status 的展示值补数字
    if (acct.lastCredit != null && !['balance', 'claim'].includes(String(acct.creditSource || ''))) {
      acct.lastCredit = null;
      acct.creditSource = 'unknown';
    }
    const bal = await creditsOf(token, acct).catch(() => null);
    if (bal != null) { acct.credits = bal; acct.balanceAt = now; }
    await putAccount(env, acct);
    return { ...base, state: 'already', msg: '今日已签', credits: acct.credits ?? null };
  }

  // 6) 其它失败
  if (res.code !== CODE_OK) {
    acct.lastState = 'error';
    acct.lastMsg = `签到失败 code=${res.code} ${res.msg ?? ''}`.trim();
    await putAccount(env, acct);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }

  // 7) code=0 未必真到账：回查 checked_in 翻转，并用「签到前后余额差额」算实际到账。
  //    status 里的 credits + extra_credits 是活动展示值（免费号 100、会员 200），
  //    实测不随套餐变化，不能拿来记账。
  let confirmed = false;
  try {
    const st = await statusOf(token, acct);
    if (st.ok) confirmed = st.checked === true;
  } catch {
    /* 回查失败按未确认处理，交给下轮 cron */
  }

  if (!confirmed) {
    const bal = await creditsOf(token, acct).catch(() => null);
    acct.lastState = 'pending';
    acct.lastMsg = '已提交，但回查未确认，等下轮再试';
    acct.credits = bal ?? acct.credits ?? null;
    if (bal != null) acct.balanceAt = now;
    acct.cooldownUntil = now + 12 * 60000;
    await putAccount(env, acct);
    return { ...base, state: 'pending', msg: acct.lastMsg, credits: acct.credits ?? null };
  }

  let bal = null;
  let amount = null;
  let source = '';
  if (effBalBefore != null) {
    bal = await creditsOf(token, acct, { fallback: false }).catch(() => null);
    amount = creditedFrom(effBalBefore, bal);
    if (amount == null) {
      // 余额更新可能比 checked_in 晚一拍，等 1.2 秒再补一次；等待时间不超过本轮剩余预算
      const waitMs = dl ? Math.max(0, Math.min(1200, dl - Date.now())) : 1200;
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const b2 = await creditsOf(token, acct, { fallback: false }).catch(() => null);
      if (b2 != null) bal = b2;
      amount = creditedFrom(effBalBefore, bal);
    }
    if (amount != null) source = 'balance';
  }
  // 极少数版本 claim 会带回 points；有就兼容，但标记来源，不和余额差额混淆
  if (amount == null) {
    const fp = Number(res.points);
    if (Number.isFinite(fp) && fp > 0) {
      amount = fp;
      source = 'claim';
    }
  }
  acct.lastState = 'checked';
  acct.lastMsg = amount != null ? `+${amount} 积分` : '签到成功（未能确认到账金额）';
  acct.lastOkDate = today;
  acct.lastCredit = amount;
  acct.creditSource = source || 'unknown';
  // 按实际到账推断套餐：200 及以上按会员，100/150 按免费
  if (amount != null) acct.plan = amount >= 200 ? 'member' : 'free';
  acct.totalCredit = Math.round(((acct.totalCredit ?? 0) + (Number(amount) || 0)) * 100) / 100;
  acct.totalSigned = (acct.totalSigned ?? 0) + 1;
  acct.credits = bal ?? effBalBefore ?? acct.credits ?? null;
  if (bal != null) acct.balanceAt = now;
  acct.cooldownUntil = 0;
  await putAccount(env, acct);

  return {
    ...base,
    state: 'checked',
    msg: acct.lastMsg,
    credits: acct.credits ?? null,
    points: amount,
    plan: acct.plan ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 页面与鉴权辅助                                                       */
/* ------------------------------------------------------------------ */

/** 实时查询余额/签到状态：只读，不提交 claim，不影响当天签到判定 */
async function handleInfo(request, env) {
  const url = new URL(request.url);
  const id = String(url.searchParams.get('id') ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  let acct;
  try {
    acct = await getAccount(env, id);
  } catch {
    return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
  }
  if (!acct) return json({ error: '账号不存在' }, 404);

  // 刷新令牌会轮换 refreshToken：放在账号锁内重读后再写，避免和正在跑的签到互相覆盖。
  let locked;
  try {
    locked = await kit.withAccountLock(env, id, async (fresh) => {
      if (!fresh) return null;
      let token = String(fresh.accessToken || '');
      const usable = token && (!jwtExp(token) || jwtExp(token) * 1000 - Date.now() > 120000);
      if (!usable) {
        const before = { accessToken: token, refreshToken: fresh.refreshToken };
        let t;
        try {
          t = await refreshTokens(fresh);
        } catch (e) {
          // 并发签到可能刚换过令牌：重读后只有确实变了才采用，避免用旧令牌继续请求
          const newer = await kit.reloadIfRotated(env, fresh, before);
          if (newer && newer.accessToken) return newer;
          throw e;
        }
        token = t.accessToken;
        fresh.refreshToken = t.refreshToken;
        fresh.accessToken = token;
        fresh.tokenRefreshedAt = Date.now();
        if (!(await putAccount(env, fresh))) return null;
      }
      return fresh;
    });
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 502);
  }
  if (locked.busy) return json({ ok: false, error: '账号正在处理，请稍后重试' }, 409);
  if (!locked.value) return json({ error: '账号不存在' }, 404);
  acct = locked.value;
  const token = String(acct.accessToken || '');

  try {
    const st = await statusOf(token, acct);
    const bal = await creditsOf(token, acct).catch(() => null);
    // 把最新余额写回记录：刷新页面/重新拉列表后仍是这个值。锁内重读，避免覆盖并发签到。
    if (bal != null) {
      await kit.withAccountLock(env, id, async (fresh) => {
        if (!fresh) return null;
        fresh.credits = bal;
        fresh.balanceAt = Date.now();
        await putAccount(env, fresh);
        return fresh;
      }).catch(() => null);
    }
    return json({
      ok: true,
      id,
      label: acct.label,
      // 状态查询失败时给 null（未知），前端不要把它当成「今日未签」
      checkedToday: st && st.ok ? st.checked === true : null,
      credits: bal ?? acct.credits ?? null,
      // 当日到账只能由「签到前后余额差额」得到，status 不提供；这里不回显估算值
      todayCredit: acct.lastOkDate === bjDay() && ['balance', 'claim'].includes(String(acct.creditSource || ''))
        ? (acct.lastCredit ?? null)
        : null,
      plan: acct.plan ?? null,
      creditVerified: ['balance', 'claim'].includes(String(acct.creditSource || '')),
      fetchedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    });
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 502);
  }
}


/* ------------------------------------------------------------------ */
/* 扫码登录（网页授权 → 换令牌）                                        */
/*                                                                     */
/* 账号只能通过扫码添加，不涉及任何本地客户端：                         */
/*   1. 现场生成 P-256 设备密钥对 + 随机 deviceId                       */
/*   2. 拼 /authorization 链接，回调地址固定为 127.0.0.1:<端口>          */
/*   3. 用户用抖音扫码；官网只往本机地址回送 AuthCode                    */
/*   4. 把那段回调链接粘回控制台，用 AuthCode + PKCE + 设备公钥换令牌    */
/*                                                                     */
/* 设备身份由 Worker 自己生成，续期时的设备证明也由自己签名。            */
/* ------------------------------------------------------------------ */

const b64std = (buf) => b64encode(buf);

function toPem(der, label) {
  const b = b64std(der);
  const lines = b.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

/** 生成一套全新的设备身份（私钥 PKCS#8、公钥 SPKI） */
async function genDeviceIdentity() {
  const kp = await crypto.subtle.generateKey(ecdsaAlg, true, ['sign', 'verify']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', kp.privateKey);
  const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
  return {
    privateKeyPem: toPem(pkcs8, 'PRIVATE KEY'),
    publicKeyPem: toPem(spki, 'PUBLIC KEY'),
  };
}

/** 15 位数字设备号，首位非 0，与客户端 device_id 形态一致 */
function genDeviceId() {
  const a = crypto.getRandomValues(new Uint8Array(15));
  let s = String(1 + (a[0] % 9));
  for (let i = 1; i < 15; i++) s += String(a[i] % 10);
  return s;
}

/** PKCE：verifier 用 64 位 hex，challenge = base64url(SHA256(verifier)) */
async function pkcePair() {
  const verifier = randomHex(32);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return { verifier, challenge: b64urlEncode(digest) };
}

/** URL 编码：保留 '/'，空格转成 %20 */
function qsQuote(v) {
  return encodeURIComponent(String(v)).replace(/%2F/g, '/');
}

function buildAuthorizeUrl(o) {
  const params = [
    ['login_version', '1'],
    ['auth_from', o.authFrom],
    ['login_channel', 'native_ide'],
    ['plugin_version', OAUTH_PLUGIN_VERSION],
    ['auth_type', 'local'],
    ['client_id', o.clientId],
    ['redirect', '0'],
    ['login_trace_id', o.trace],
    ['auth_callback_url', o.callback],
    ['machine_id', o.machineId],
    ['device_id', o.deviceId],
    ['x_device_id', o.deviceId],
    ['x_machine_id', o.machineId],
    ['x_device_brand', 'PC'],
    ['x_device_type', 'Windows'],
    ['x_os_version', '10.0.19045'],
    ['x_env', ''],
    ['x_app_version', OAUTH_APP_VERSION],
    ['x_app_type', 'stable'],
    ['code_challenge', o.challenge],
    ['code_challenge_method', 'S256'],
    ['channel_name', 'common'],
  ];
  return AUTHORIZE_BASE + '/authorization?' + params.map(([k, v]) => k + '=' + qsQuote(v)).join('&');
}

/** 递归找 token 字段：兑换响应外层结构各版本不一致 */
function deepFind(obj, keys, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return '';
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const v of Object.values(obj)) {
    const r = deepFind(v, keys, depth + 1);
    if (r) return r;
  }
  return '';
}

const ACCESS_KEYS = ['AccessToken', 'access_token', 'token', 'Jwt', 'JWT'];
const REFRESH_KEYS = ['RefreshToken', 'refresh_token'];

/* 用户资料的字段名各版本不统一，按可能性从高到低找昵称 */
const NICK_KEYS = [
  'Nickname', 'nickname', 'NickName', 'nick_name',
  'UserName', 'userName', 'user_name', 'username',
  'ScreenName', 'screen_name',
  'DisplayName', 'displayName', 'display_name',
  'Name', 'name',
];

/** 递归找昵称：只认上面这些字段，避免误抓 DeviceName 之类的值 */
function pickNickname(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  for (const k of NICK_KEYS) {
    const v = obj[k];
    if (typeof v === 'string') {
      const s = v.trim();
      // 跳过设备/平台口径的通用值，它们不是昵称
      if (s && s.length <= 32 && !/^(pc|windows|web|ide|trae|unknown)$/i.test(s)) return s;
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const r = pickNickname(v, depth + 1);
      if (r) return r;
    }
  }
  return '';
}

/** 令牌是 JWT 时，载荷里常常带昵称；只取来当备注，不校验签名 */
function nicknameFromJwt(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return '';
  try {
    return pickNickname(JSON.parse(dec.decode(b64urlDecode(parts[1]))));
  } catch {
    return '';
  }
}

function describeExchangeErr(json, text, status) {
  const err = json?.ResponseMetadata?.Error || json?.error || {};
  const code = err.Code ?? json?.code;
  const msg =
    (err.Data && err.Data['__Message.error']) ||
    err.Message ||
    json?.message ||
    json?.msg ||
    String(text || '').slice(0, 160);
  return `code=${code ?? '?'} ${msg} (HTTP ${status})`;
}

/**
 * AuthCode → 双令牌。后端有几套不同版本的兑换端点，按下面顺序逐个尝试：
 *   主端点 DeviceInfo → 备用端点 AuthCode → 备用端点 Code
 * 这几步都不需要设备私钥，只要设备公钥已登记。
 */
async function exchangeAuthCode({ authCode, verifier, device, clientId, platform }) {
  const dev = {
    DeviceID: String(device.deviceId || ''),
    MachineID: String(device.machineId || ''),
    PlatformCode: platform,
    DeviceType: 'PC',
    DeviceName: 'PC',
    DeviceModel: '',
    ClientVersion: OAUTH_APP_VERSION,
    DevicePublicKey: String(device.publicKeyPem || ''),
    DeviceBrand: '',
    DeviceCPU: '',
    OSInfo: 'Windows',
    OSVersion: '10.0.19045',
  };

  const baseHeaders = {
    Accept: '*/*',
    'User-Agent': 'Trae/' + OAUTH_APP_VERSION,
    'x-device-id': dev.DeviceID,
    'x-app-id': OAUTH_APP_ID,
    'x-platform-code': platform,
  };

  const variants = [
    {
      tag: 'DeviceInfo',
      url: API + EP.exchange,
      headers: { ...baseHeaders, 'x-cloudide-token': '' },
      body: {
        ClientID: clientId,
        AuthCode: authCode,
        CodeVerifier: verifier,
        DeviceInfo: dev,
        IDEVersion: OAUTH_APP_VERSION,
      },
    },
    {
      tag: 'AuthCode',
      url: EP.exchangeLegacy,
      headers: baseHeaders,
      body: {
        ClientID: clientId,
        AuthCode: authCode,
        CodeVerifier: verifier,
        DeviceID: dev.DeviceID,
        PlatformCode: platform,
      },
    },
    {
      tag: 'Code',
      url: EP.exchangeLegacy,
      headers: baseHeaders,
      body: {
        ClientID: clientId,
        Code: authCode,
        CodeVerifier: verifier,
        DeviceID: dev.DeviceID,
        PlatformCode: platform,
      },
    },
  ];

  const errors = [];
  for (const v of variants) {
    const { status, json, text } = await traeFetch(v.url, {
      method: 'POST',
      headers: v.headers,
      body: JSON.stringify(v.body),
    });
    const refreshToken = deepFind(json, REFRESH_KEYS);
    const accessToken = deepFind(json, ACCESS_KEYS);
    if (refreshToken) {
      // 兑换响应偶尔带用户资料，能拿到昵称就直接当备注
      return { tokens: { refreshToken, accessToken }, tag: v.tag, name: pickNickname(json) || nicknameFromJwt(accessToken) };
    }
    if (accessToken) {
      errors.push(`${v.tag}: 响应只有 AccessToken，没有 RefreshToken（无法续期）${describeExchangeErr(json, text, status)}`);
    } else {
      errors.push(`${v.tag}: ${describeExchangeErr(json, text, status)}`);
    }
  }
  throw new Error('登录失败 → ' + errors.join(' | '));
}

const loginKey = (trace) => `login:${trace}`;

async function putLoginSession(env, sess, { setLatest = true, ttl = LOGIN_TTL } = {}) {
  // 会话同样与所在 KV 键绑定（AAD）：新写入的记录是 v2，旧 v1 记录不带 AAD 仍可正常读取
  const key = loginKey(sess.trace);
  await env.TRAE_KV.put(key, await sealRecord(env, sess, key), { expirationTtl: ttl });
  if (setLatest) {
    await env.TRAE_KV.put(LOGIN_LATEST, sess.trace, { expirationTtl: ttl });
  }
}

async function getLoginSession(env, trace) {
  const raw = await env.TRAE_KV.get(loginKey(trace));
  if (!raw) return null;
  try {
    return await openRecord(env, raw, loginKey(trace));
  } catch {
    return null;
  }
}

/** 令牌是 JWT 时，载荷里带稳定用户 id；只用来判断"同一个账号"，不校验签名 */
function traeUidFromJwt(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return '';
  try {
    const p = JSON.parse(dec.decode(b64urlDecode(parts[1])));
    for (const k of ['sub', 'uid', 'userId', 'user_id', 'UserID']) {
      const v = p ? p[k] : '';
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  } catch {
    return '';
  }
}

/** 把扫码换到的令牌落成账号（设备密钥随账号一起加密保存，供续期签名） */
/**
 * 「查重 + 写入」必须在同一把锁里：两个并发提交（重复轮询、用户双击）会各自查不到
 * 对方，然后各建一条记录，之后每天被签到两次、统计两次。
 * 锁键用稳定标识的哈希，不能把 refreshToken 明文放进 KV 键名。
 */
async function saveScannedAccount(env, args) {
  const rt = String(args.refreshToken || '').trim();
  const identity = traeUidFromJwt(rt) || rt;
  const locked = await withKvLock(env.TRAE_KV, 'add:' + hashHex(identity), () => saveScannedAccountInner(env, args), 60000);
  if (locked.busy) throw new Error('正在添加同一个账号，请稍后重试');
  return locked.value;
}

async function saveScannedAccountInner(env, { label, refreshToken, accessToken, device, clientId, platform }) {
  const rt = String(refreshToken || '').trim();
  if (!rt) throw new Error('登录响应里没有 refreshToken');
  const at = String(accessToken || '').trim();

  // 同一个账号重复扫码时不要再建一条：按 refreshToken 里的稳定用户 id（老记录没有该字段
  // 就跳过）或完全相同的 refreshToken 判定为同一个账号，只把令牌和设备字段刷新一遍。
  const uid = traeUidFromJwt(rt);
  // 先查去重索引（O(1)）；索引可能因并发删除变成过期映射，命中后还要核对 uid。
  let target = null;
  if (uid) {
    const hit = await findByIndex(env, 'uid', uid);
    if (hit && String(hit.uid || '') === uid) target = hit;
  }
  if (!target) {
    // 老记录没有索引、或只能靠完全相同的 refreshToken 判定：回退全量扫描一次，
    // 命中后 putAccount 会顺手补上索引，之后再扫码就不用再扫全表。
    // 上限 DEDUP_FALLBACK_LIMIT：账号多时防止 CPU 爆表（PERF-04）。
    let scanned = 0;
    for (const meta of await listAccounts(env)) {
      if (scanned++ >= DEDUP_FALLBACK_LIMIT) break;
      const old = await getAccount(env, meta.id).catch(() => null);
      if (!old) continue;
      const sameUid = !!(uid && old.uid && String(old.uid) === uid);
      const sameToken = String(old.refreshToken || '') === rt;
      if (!sameUid && !sameToken) continue;
      target = old;
      break;
    }
  }
  if (target) {
    // 与签到共用账号锁：重扫写整条记录，不能覆盖并发签到刚轮换的令牌。
    const locked = await kit.withAccountLock(env, target.id, async (fresh) => {
      if (!fresh) return null;
      const old = fresh;
      old.refreshToken = rt;
      if (at) old.accessToken = at;
      old.uid = uid || old.uid || '';
      old.deviceId = String(device.deviceId || '');
      old.machineId = String(device.machineId || '');
      old.privateKeyPem = String(device.privateKeyPem || '');
      old.publicKeyPem = String(device.publicKeyPem || '');
      old.clientId = String(clientId || old.clientId || '');
      old.platformCode = String(platform || old.platformCode || '');
      old.tokenRefreshedAt = Date.now();
      old.failStreak = 0;
      old.cooldownUntil = 0;
      // 今天已签成功时只换令牌，保留状态/文案/备注/积分等全部列不变
      if (!(old.lastOkDate === bjDay() && (old.lastState === 'checked' || old.lastState === 'already'))) {
        old.lastState = 'new';
        old.lastMsg = '重新扫码登录，已更新令牌';
      }
      if (!(await putAccount(env, old))) return null;
      return old;
    });
    if (locked.busy) throw new Error('该账号正在签到，请稍后重试');
    if (!locked.value) throw new Error('该账号已被删除，请重新扫码');
    return locked.value;
  }

  const acct = {
    id: randomId(9),
    label: String(label || '').trim().slice(0, 40) || `Trae-${String(device.deviceId || '').slice(-4)}`,
    refreshToken: rt,
    accessToken: at,
    uid,
    deviceId: String(device.deviceId || ''),
    machineId: String(device.machineId || ''),
    privateKeyPem: String(device.privateKeyPem || ''),
    publicKeyPem: String(device.publicKeyPem || ''),
    deviceName: 'PC',
    deviceModel: '',
    deviceBrand: '',
    deviceType: 'Windows',
    osInfo: 'Windows',
    osVersion: '10.0.19045',
    clientId: String(clientId || ''),
    platformCode: String(platform || ''),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '扫码登录，尚未运行',
    cooldownUntil: 0,
  };
  await putAccount(env, acct);
  return acct;
}

/** 回调参数解析：AuthCode 可能在 authCodeInfo JSON 里，也可能直接是 code */
function parseCallbackParams(url) {
  const q = url.searchParams;
  let authCode = '';
  const raw = q.get('authCodeInfo');
  if (raw) {
    try {
      authCode = String(JSON.parse(raw).AuthCode || '').trim();
    } catch {
      /* 不是 JSON 就继续找 code */
    }
  }
  if (!authCode) authCode = String(q.get('code') || q.get('AuthCode') || '').trim();

  let refreshToken = '';
  for (const k of ['refreshToken', 'refresh_token', 'RefreshToken']) {
    const v = String(q.get(k) || '').trim().replace(/^"+|"+$/g, '');
    if (v) {
      refreshToken = v;
      break;
    }
  }

  return {
    authCode,
    refreshToken,
    trace: String(q.get('loginTraceID') || q.get('login_trace_id') || q.get('state') || '').trim(),
    host: String(q.get('host') || '').trim(),
    name: String(q.get('name') || q.get('nickname') || q.get('userName') || '').trim(),
    uid: String(q.get('uid') || '').trim(),
    error: String(q.get('error') || '').trim(),
  };
}

/** 完成一次登录：换取令牌 → 落库 → 回写会话状态 */
async function completeLogin(env, sess, p) {
  if (sess.status === 'ok') return { ok: true, label: sess.label, id: sess.accountId, repeat: true };

  // 安全边界：回调只接受 AuthCode，refreshToken 必须由 Worker 自己兑换。
  if (!p.authCode) throw new Error('回调里没有 AuthCode，请重新扫码');
  const r = await exchangeAuthCode({
    authCode: p.authCode,
    verifier: sess.verifier,
    device: sess,
    clientId: sess.clientId,
    platform: sess.platform,
  });
  const refreshToken = r.tokens.refreshToken;
  const via = r.tag;
  const nick = p.name || r.name || '';

  // 都拿不到就回落到设备后缀，用户可在控制台点「备注」自己改
  const label = String(nick || p.uid || '').trim() || `Trae-${String(sess.deviceId || '').slice(-4)}`;
  const acct = await saveScannedAccount(env, {
    label,
    refreshToken,
    accessToken: r.tokens.accessToken,
    device: sess,
    clientId: sess.clientId,
    platform: sess.platform,
  });

  sess.status = 'ok';
  sess.label = acct.label;
  sess.accountId = acct.id;
  sess.via = via;
  sess.error = '';
  delete sess.privateKeyPem;
  delete sess.verifier;
  await putLoginSession(env, sess, { setLatest: false, ttl: 300 });
  // 返回完整账号快照：KV 列表读取可能滞后，前端先乐观插入再等列表追平
  const snapshot = kit.publicAccount(acct, Date.now(), bjDay());
  return { ok: true, label: acct.label, id: acct.id, via, account: snapshot };
}

/** 第一步：生成设备身份 + PKCE + 授权链接 */
async function handleLoginStart(request, env) {
  const callback = CALLBACK_LOCAL;

  const device = await genDeviceIdentity();
  const deviceId = genDeviceId();
  const machineId = randomHex(16);
  const { verifier, challenge } = await pkcePair();
  const trace = randomHex(8);

  const authUrl = buildAuthorizeUrl({
    authFrom: TRAE_LINE.authFrom,
    clientId: TRAE_LINE.clientId,
    trace,
    callback,
    deviceId,
    machineId,
    challenge,
  });

  const sess = {
    trace,
    line: 'trae',
    verifier,
    callback,
    deviceId,
    machineId,
    privateKeyPem: device.privateKeyPem,
    publicKeyPem: device.publicKeyPem,
    clientId: TRAE_LINE.clientId,
    platform: TRAE_LINE.platform,
    status: 'pending',
    createdAt: Date.now(),
  };
  await putLoginSession(env, sess);

  return json({
    ok: true,
    trace,
    authUrl,
    callback,
    deviceId,
    line: 'trae',
    label: TRAE_LINE.label,
  });
}

/** 轮询：控制台查这次扫码有没有完成 */
async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const trace = String(url.searchParams.get('trace') || '').trim();
  if (!trace) return json({ error: '缺少 trace' }, 400);
  const sess = await getLoginSession(env, trace);
  if (!sess) return json({ status: 'expired' });
  return json({
    status: sess.status || 'pending',
    label: sess.label || '',
    error: sess.error || '',
    accountId: sess.accountId || '',
    via: sess.via || '',
  });
}

/**
 * 第二步：官网只把 AuthCode 回送到 127.0.0.1，用户把那段地址粘回来，
 * 这里解析出 AuthCode 后换取令牌并绑定账号。
 */
async function handleLoginClaim(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const text = String(body.url || body.text || '').trim();
  if (!text) return json({ error: '请粘贴回调地址' }, 400);

  let u;
  try {
    u = new URL(text);
  } catch {
    try {
      const tail = text.startsWith('?') ? text : text.replace(/^[?/]+/, '');
      u = new URL('https://placeholder.local/' + tail);
    } catch {
      return json({ error: '这不像是回调地址' }, 400);
    }
  }

  // 只接受 Trae 官方的本机回调地址；不要信任粘贴任意 URL 的 host。
  if (u.hostname !== 'placeholder.local') {
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname) || u.port !== '17388') {
      return json({ error: '只接受 http://127.0.0.1:17388/... 的 Trae 回调地址' }, 400);
    }
  }

  const p = parseCallbackParams(u);
  if (p.error) return json({ error: 'Trae 授权失败：' + p.error }, 400);
  if (p.refreshToken) {
    return json({ error: '回调地址不接受 refreshToken，请只粘贴 AuthCode 地址' }, 400);
  }
  if (p.host) {
    const h = String(p.host).replace(/\/+$/, '');
    if (!/^(https?:\/\/)?(api\.trae\.cn|api\.trae\.com\.cn)$/i.test(h)) {
      return json({ error: '不支持的回调 host' }, 400);
    }
  }
  if (!p.authCode) {
    return json({ error: '地址里没找到 authCodeInfo / code，请复制完整地址（含 ? 之后的部分）' }, 400);
  }

  // 回调地址里带 loginTraceID 时以它为准；没带时（旧操作方式）才回退到 login:latest，
  // 而且只接受 2 分钟内刚创建的会话——否则多标签页或多人同时操作时，
  // 回退会把 AuthCode 绑到别人刚发起的会话上。
  let trace = String(p.trace || '').trim();
  const viaLatest = !trace;
  if (viaLatest) trace = String((await env.TRAE_KV.get(LOGIN_LATEST)) || '');
  if (!trace) return json({ error: '没有待完成的登录会话，请先点「添加账号」' }, 400);

  const sess = await getLoginSession(env, trace);
  if (!sess) return json({ error: '登录会话已过期，请重新发起' }, 400);
  if (viaLatest && !(Number(sess.createdAt) > Date.now() - 2 * 60 * 1000)) {
    return json({ error: '最近的登录会话不是刚发起的：请重新点「添加账号」，并粘贴带 loginTraceID 的完整回调地址' }, 400);
  }

  try {
    const r = await completeLogin(env, sess, p);
    return json({ ok: true, label: r.label, id: r.id, via: r.via, ...(r.account ? { account: r.account } : {}) });
  } catch (e) {
    sess.status = 'error';
    sess.error = e.message;
    await putLoginSession(env, sess, { setLatest: false, ttl: 300 });
    return json({ error: e.message }, 502);
  }
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const __mod = {
  fetch: makeModuleFetch({
    routes: {
      'POST /api/login/start': handleLoginStart,
      'GET /api/login/poll': handleLoginPoll,
      'POST /api/login/claim': handleLoginClaim,
      'GET /api/list': handleList,
      'POST /api/accounts/remove': handleRemove,
      'POST /api/accounts/bulk-remove': handleBulkRemove,
      'POST /api/rename': handleRename,
      'POST /api/enable': handleEnable,
      'GET /api/info': handleInfo,
      'POST /api/run': (request, env, url) => handleRun(request, env, url.searchParams.get('force') === '1'),
      'POST /api/run-one': handleRunOne,
      'POST /api/run-batch': handleRunBatch,
    },
  }),

  /** Cloudflare Cron Trigger 到点自动跑 */
};

return {
  fetch: __mod.fetch,
  // 备份导入用：走 kit 的 putAccount，metadata 与去重索引一起写，且不会复活已删除的账号
  importAccount: (env, acct, opts) => kit.importAccount(env, acct, opts),
  __test: { importPrivateKey },
};
})();


/* ================================================================== */
/* 模块二：WorkBuddy —— 扫码授权 / 令牌续期 / 签到 */
/* ================================================================== */

const WorkBuddy = (() => {
/* 国内版与国际版接口完全同构，只差域名和 X-Domain 头。
   国际版的活动规则由服务端下发，能不能签以接口返回为准。 */
const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    api: 'https://copilot.tencent.com',
    domain: 'copilot.tencent.com',
  },
  intl: {
    key: 'intl',
    name: '国际版',
    api: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
  },
};

/** 老账号没有 region 字段，一律按国内版处理 */
const regionOf = (key) => Object.hasOwn(REGIONS, key) ? REGIONS[key] : REGIONS.cn;
const numOrNull = (v) => {
  const n = Number(v);
  return v == null || !Number.isFinite(n) ? null : n;
};

const WB_ALLOWED_DOMAIN_SUFFIXES = ['workbuddy.ai', 'workbuddy.cn', 'tencent.com', 'codebuddy.cn', 'codebuddy.ai'];

/** 账号自定义域名（国际版参考脚本支持 uid&refreshToken&domain）：仅允许官方域名后缀的公网 https 主机名 */
function normalizeWbDomain(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
  if (u.pathname !== '/' || u.search || u.hash) return '';
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || !/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host.includes('..')) return '';
  if (host.split('.').some((lbl) => !lbl || lbl.startsWith('-') || lbl.endsWith('-'))) return '';
  if (!WB_ALLOWED_DOMAIN_SUFFIXES.some((sfx) => host === sfx || host.endsWith('.' + sfx))) return '';
  if (!isPublicHttpsUrl('https://' + host)) return '';
  return host;
}

/** 账号实际使用的域名：refresh 响应里的 domain 或导入时填的域名优先于地区默认值 */
function regionForAccount(acct) {
  const reg = regionOf(acct && acct.region);
  const domain = normalizeWbDomain(acct && acct.domain);
  if (domain && domain !== reg.domain) {
    return { ...reg, domain, api: 'https://' + domain };
  }
  return reg;
}

/* ------------------------------------------------------------------ */
/* 编码工具（复用共享）                                                  */
/* ------------------------------------------------------------------ */

const dec = _dec;

/* ------------------------------------------------------------------ */
/* 加密：委托共享函数                                                  */
/* ------------------------------------------------------------------ */

const WB_INFO = 'wb-signin/v1/account';

/* ------------------------------------------------------------------ */
/* 账号存储 / 列表 / 批量执行 / 统计：全部委托共享管道                   */
/* ------------------------------------------------------------------ */

const kit = makePlatformKit({
  kv: (env) => env.WB_KV,
  masterKey: (env) => env.WB_MASTER_KEY,
  info: WB_INFO,
  selfPrefix: '/wb',
  signin: (env, acct, opts) => signinOne(env, acct, opts),
  // 与 signinOne 的跳过条件保持一致：今天成功过且上一轮不是失败或令牌失效
  skipFast: (acct) => {
    const now = Date.now();
    const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
    if (acct.lastOkDate !== today || acct.lastState === 'error' || acct.lastState === 'token_dead') return null;
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成' };
  },
  // 用户 id 只在同地区内视为同一账号（国内版 / 国际版账号互不相通）
  indexOf: (a) => [{ kind: 'uid:' + regionOf(a.region).key, value: accountUid(a) }],
  fields: (a) => {
    const reg = regionOf(a.region);
    return {
      region: reg.key,
      regionName: reg.name,
      streak: a.streak ?? null,
      total: a.total ?? null,
      lastCredit: a.lastCredit ?? null,
      // total 是累计；credits 来自活动接口或国际版积分包汇总
      credits: typeof a.credits === 'number' ? Math.round(a.credits * 100) / 100 : null,
      creditsExpiring: typeof a.creditsExpiring === 'number' ? Math.round(a.creditsExpiring * 100) / 100 : null,
      creditsExpireDate: a.creditsExpireDate || null,
    };
  },
});

const {
  listAccounts, getAccount, putAccount, findByIndex,
  handleList, handleRemove, handleBulkRemove, handleRename, handleEnable, handleRun, handleRunOne, handleRunBatch,
} = kit;

/* ------------------------------------------------------------------ */
/* 与 WorkBuddy 服务端交互                                              */
/* ------------------------------------------------------------------ */

async function wbFetch(region, path, { method = 'POST', headers = {}, body = '{}', timeout = 20000, retries = 1, uid = '', deadline = 0 } = {}) {
  let lastErr = null;
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  // 网络抖动/对端 5xx 多是临时性的，重试一次再判定失败，减少「偶发一次就被记成签到失败」；
  // 但重试和单次超时都不能越过本轮截止时间 deadline（批量分片/分步任务传入）。
  for (let attempt = 0; attempt <= retries; attempt++) {
    let callTimeout = timeout;
    if (dl) {
      const rem = dl - Date.now();
      if (rem < 300) {
        const err = new Error('本轮时间预算不足，已中止等待上游响应');
        err.budgetTimeout = true;
        throw err;
      }
      callTimeout = Math.min(timeout, rem);
    }
    const canRetry = attempt < retries && (!dl || dl - Date.now() > 2000);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), callTimeout);
    try {
      const baseHeaders = {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'User-Agent': UPSTREAM_VERSIONS.wb.ua,
        'X-Domain': region.domain,
      };
      // 国际版 v5.12.5 客户端请求头：没有 X-User-Id / 客户端版本号会被服务端拒绝
      if (uid) baseHeaders['X-User-Id'] = uid;
      if (region.key === 'intl') {
        baseHeaders['X-Request-ID'] = randomHex(16);
        baseHeaders['X-Client-Version'] = UPSTREAM_VERSIONS.wb.client;
        baseHeaders['X-Client-Platform'] = 'windows';
        baseHeaders['X-Client-Product'] = 'workbuddy-ai';
        baseHeaders['X-Product'] = 'SaaS';
      }
      const res = await fetch(region.api + path, {
        method,
        headers: { ...baseHeaders, ...headers },
        body: method === 'GET' ? undefined : body,
        signal: ctrl.signal,
      });
      const text = await readResponseTextBounded(res, 1024 * 1024);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        if (!canRetry) throw new Error(`响应不是 JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
        lastErr = new Error(`响应不是 JSON (HTTP ${res.status})`);
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      if (res.status < 500 || !canRetry) return { status: res.status, json };
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      // 这次 abort 是被本轮截止时间截断的（不是上游真的超时/故障）：
      // 统一换算成 budgetTimeout，让上层按 busy 留到下一步，而不是记成签到失败。
      if (dl && e && e.name === 'AbortError' && (callTimeout < timeout || Date.now() >= dl - 200)) {
        const be = new Error('本轮时间预算不足，已中止等待上游响应');
        be.budgetTimeout = true;
        throw be;
      }
      lastErr = e;
      if (!canRetry) throw e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  throw lastErr || new Error('请求失败');
}

/**
 * 用 refresh_token 换新的双令牌。
 * 注意：refreshToken 会轮换，先前签发的随即失效，调用方必须立刻保存新的。
 */
async function refreshTokens(refreshToken, region = REGIONS.cn, uid = '', deadline = 0) {
  const { status, json } = await wbFetch(region, '/v2/plugin/auth/token/refresh', {
    uid,
    retries: 0,
    timeout: 12000,
    ...(deadline ? { deadline } : {}),
    headers: {
      'X-Refresh-Token': refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
    },
  });

  if (json?.code !== 0 || !json?.data || typeof json.data.accessToken !== 'string' || !json.data.accessToken) {
    const err = new Error(
      `刷新令牌失败 code=${json?.code} ${json?.msg ?? ''} (HTTP ${status})`
    );
    err.code = json?.code;
    // 只有 401/403 才算令牌链路断了；5xx/网关抖动是临时故障，不能记成"需人工重抓"。
    // 业务码与 HTTP 状态都看一眼：有的网关会以 200 返回业务级鉴权失败。
    err.fatal = status === 401 || status === 403 || json?.code === 401 || json?.code === 403;
    throw err;
  }

  const d = json.data;
  return {
    accessToken: d.accessToken,
    refreshToken: d.refreshToken || refreshToken,
    expiresIn: Number(d.expiresIn) || 0,
    refreshExpiresIn: Number(d.refreshExpiresIn) || 0,
    // 国际版刷新响应会返回真实服务域名，后续请求应切换到该域名
    domain: normalizeWbDomain(d.domain),
  };
}

/**
 * 扫码登录第一步：向服务端申请一个登录态。
 * 返回的 authUrl 就是官方登录页（微信扫码页），state 用来轮询结果。
 */
async function requestLoginState(region = REGIONS.cn) {
  const { status, json } = await wbFetch(region, '/v2/plugin/auth/state?platform=workbuddy', {
    headers: {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
    },
  });
  if (json?.code !== 0 || !json?.data?.state) {
    throw new Error(`申请登录态失败 code=${json?.code} ${json?.msg ?? ''} (HTTP ${status})`);
  }
  return { state: json.data.state, authUrl: json.data.authUrl };
}

/**
 * 扫码登录第二步：轮询这个 state 有没有被授权。
 *   code 11217 → 还在等扫码/确认
 *   code 0     → 已经拿到令牌
 */
async function pollLoginToken(state, region = REGIONS.cn) {
  const { status, json } = await wbFetch(
    region,
    `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
    {
      method: 'GET',
      headers: {
        'X-No-Authorization': 'true',
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'X-No-Department-Info': 'true',
      },
    }
  );
  if (json?.code === 11217) return { pending: true };
  if (json?.code === 0 && json?.data?.accessToken) return { tokens: json.data };
  throw new Error(`轮询登录结果失败 code=${json?.code} ${json?.msg ?? ''} (HTTP ${status})`);
}

/** 尽量取一个昵称当备注名，取不到就算了，不影响登录 */
async function fetchNickname(at, region = REGIONS.cn, uid = '') {
  try {
    const { json } = await wbFetch(region, '/v2/accounts', {
      method: 'GET',
      uid,
      headers: authHeader(at),
    });
    const list = json?.data?.accounts ?? json?.data;
    const first = Array.isArray(list) ? list[0] : null;
    return String(first?.nickname ?? first?.nickName ?? '').trim();
  } catch {
    return '';
  }
}

/** 只解 JWT 载荷、不校验签名：用来认「同一个人」 */
function jwtPayload(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return {};
  try {
    return JSON.parse(dec.decode(b64urlDecode(parts[1]))) || {};
  } catch {
    return {};
  }
}

/** 账号的用户标识：优先用落盘时记下的，否则从 accessToken 载荷里取 */
function accountUid(acct) {
  if (acct?.uid) return String(acct.uid);
  const c = jwtPayload(acct?.accessToken);
  return String(c.sub ?? c.uid ?? c.userId ?? c.user_id ?? '');
}

/** 把一条令牌落成账号记录（加密存 KV） */
/** 「查重 + 写入」放在同一把锁里，避免并发提交同一个账号产生两条记录 */
async function persistAccount(env, args) {
  const identity = String(args.uid || '').trim() || accountUid({ accessToken: args.accessToken }) || String(args.refreshToken || '');
  return withAddAccountLock(env.WB_KV, identity, () => persistAccountInner(env, args));
}

async function persistAccountInner(env, { refreshToken, label, accessToken, region = 'cn', uid: inputUid = '', domain = '' }) {
  const reg = regionOf(region);
  const id = randomId(9);
  const cleanDomain = normalizeWbDomain(domain);
  const uid = String(inputUid || '').trim() || accountUid({ accessToken });
  let name = String(label ?? '').trim().slice(0, 40);
  if (!name && accessToken) {
    const fetchReg = cleanDomain ? { ...reg, domain: cleanDomain, api: 'https://' + cleanDomain } : reg;
    name = await fetchNickname(accessToken, fetchReg, uid);
  }
  if (!name) name = `${reg.key === 'intl' ? 'WB Intl' : '账号'}-${id.slice(0, 4)}`;

  // 同一个人重复扫码不该变成两条记录：accessToken 里的用户标识相同、或 refreshToken 一模一样，
  // 就认定是老账号，只把令牌换新。先查索引（O(1)），未命中再回退全表（老记录）。
  let target = null;
  if (uid) {
    const hit = await findByIndex(env, 'uid:' + reg.key, uid);
    if (hit && regionOf(hit.region).key === reg.key && accountUid(hit) === uid) target = hit;
  }
  if (!target) {
    let scanned = 0;
    for (const meta of await listAccounts(env)) {
      if (scanned++ >= DEDUP_FALLBACK_LIMIT) break;
      const old = await getAccount(env, meta.id).catch(() => null);
      if (!old) continue;
      const sameRegion = regionOf(old.region).key === reg.key;
      const sameRt = !!refreshToken && old.refreshToken === refreshToken && sameRegion;
      const sameUser = !!uid && accountUid(old) === uid && sameRegion;
      if (!sameRt && !sameUser) continue;
      target = old;
      break;
    }
  }
  if (target) {
    // 与签到共用账号锁：重扫写整条记录，不能覆盖并发签到刚轮换的令牌。
    const locked = await kit.withAccountLock(env, target.id, async (fresh) => {
      if (!fresh) return null;
      const old = fresh;
      old.refreshToken = refreshToken;
      if (accessToken) old.accessToken = accessToken;
      if (uid) old.uid = uid;
      if (cleanDomain) old.domain = cleanDomain;
      old.region = reg.key;
      old.tokenRefreshedAt = Date.now();
      old.failStreak = 0;
      old.cooldownUntil = 0;
      // 今天已签成功时只换令牌，保留状态/文案/备注/积分等全部列不变
      if (!(old.lastOkDate === bjDay() && (old.lastState === 'checked' || old.lastState === 'already'))) {
        old.lastState = 'new';
        old.lastMsg = '重新扫码登录，已更新令牌';
      }
      if (!old.label) old.label = name;
      if (!(await putAccount(env, old))) return null;
      return old;
    });
    if (locked.busy) throw new Error('该账号正在签到，请稍后重试');
    if (!locked.value) throw new Error('该账号已被删除，请重新扫码');
    return locked.value;
  }

  const acct = {
    id,
    label: name,
    region: reg.key,
    refreshToken,
    accessToken: accessToken || '',
    uid,
    ...(cleanDomain ? { domain: cleanDomain } : {}),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '尚未运行',
    tokenRefreshedAt: Date.now(),
  };
  await putAccount(env, acct);
  return acct;
}

const authHeader = (at) => ({ Authorization: `Bearer ${at}` });
/** 签到/状态/余额接口共同使用的一组鉴权头（国际版会由 wbFetch 自动补 X-User-Id 与客户端头） */
const wbCheckinHeaders = (at) => ({
  Accept: 'application/json',
  Authorization: `Bearer ${at}`,
  'Accept-Language': 'zh',
});

/** 国际版状态字段 today_checked_in / cumulative_days；国内版仍用 checked_in_today / streak_days */
function wbCheckedToday(data) {
  return !!data && (data.today_checked_in === true || data.checked_in_today === true);
}
function wbStreakDays(data) {
  if (!data) return null;
  return numOrNull(data.cumulative_days) ?? numOrNull(data.streak_days) ?? numOrNull(data.streakDays);
}
function wbTotalCredits(data) {
  if (!data) return null;
  return numOrNull(data.total_credits);
}

async function checkinStatus(at, region = REGIONS.cn, uid = '', deadline = 0) {
  const { status, json } = await wbFetch(region, '/v2/billing/meter/checkin-activity-status', {
    uid,
    timeout: 15000,
    ...(deadline ? { deadline } : {}),
    headers: wbCheckinHeaders(at),
  });
  if (json?.code !== 0 || !json?.data) {
    return { ok: false, status, code: json?.code, msg: json?.msg };
  }
  return { ok: true, data: json.data };
}

/**
 * WB 的活动状态里 total_credits 是「累计获得」，不是余额。
 * 如果上游哪天额外带了余额字段，这里能认出来；没有就返回 null，绝不拿累计冒充余额。
 */
function liveBalance(data) {
  if (!data || typeof data !== 'object') return null;
  for (const key of ['credits', 'balance', 'credit_balance', 'remain_credits', 'available_credits', 'balance_credits']) {
    const raw = data[key];
    const n = Number(raw);
    if (raw != null && raw !== '' && Number.isFinite(n)) return n;
  }
  return null;
}

async function doCheckin(at, region = REGIONS.cn, uid = '', deadline = 0) {
  const { status, json } = await wbFetch(region, '/v2/billing/meter/daily-checkin', {
    uid,
    retries: 0,
    timeout: 15000,
    ...(deadline ? { deadline } : {}),
    headers: wbCheckinHeaders(at),
  });
  if (status === 429) {
    return { state: 'rate', code: json?.code, msg: json?.msg || '请求过于频繁' };
  }
  if (json?.code === 0) {
    // 上游没回传到账金额时给 null：0 是「到账 0」，缺字段是「不知道」，不能混成一个数
    const raw = json.data?.credit;
    const n = Number(raw);
    const credit = raw == null || raw === '' || !Number.isFinite(n) ? null : n;
    return {
      state: 'checked',
      credit,
      bonus: numOrNull(json.data?.bonus_credit),
      days: wbStreakDays(json.data),
      tomorrow: numOrNull(json.data?.tomorrow_credit),
      raw: json.data,
    };
  }
  if (json?.code === 10001) {
    return { state: 'already', credit: null };
  }
  return { state: 'error', status, code: json?.code, msg: json?.msg };
}

/* ---- 国际版积分余额与最早过期时间（参考脚本同源接口） ---- */

const wbLeft = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const wbRound2 = (n) => Math.round(n * 100) / 100;

function wbResolveResourceLeft(item) {
  if (!item || typeof item !== 'object') return 0;
  if (Number(wbLeft(item.CapacityType)) === 4) {
    const details = item.SlicePeriodUsageDetails;
    if (Array.isArray(details) && details.length) {
      return wbLeft(details[0] && details[0].SlicePeriodCapacityRemainPrecise);
    }
  }
  return wbLeft(item.CycleCapacityRemainPrecise);
}

/** 把秒/毫秒时间戳或 ISO/日期字符串统一成毫秒 */
function wbTimestampMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) {
    const n = Math.trunc(v);
    if (n <= 0) return 0;
    return n < 1e10 ? n * 1000 : n;
  }
  const s = String(v).trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e10 ? n * 1000 : n;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/**
 * 查询国际版真实可用积分总余额与最近一次过期时间：
 *   get-user-resource-summary            汇总各积分包剩余额度
 *   get-user-resource-free/paid-packages 逐包计算最近到期日
 * 全部失败时返回 null 字段，不把累计当余额。
 */
async function fetchWbCreditBalance(accessToken, region, uid = '', opts = {}) {
  const dl = Number.isFinite(opts.deadline) && opts.deadline > 0 ? opts.deadline : 0;
  // 余额只是页面展示用的增强信息：3 个接口并行查、单次最多等 8 秒、不重试。
  // 之前这里是 3 个串行请求 × 20 秒超时 × 最多 1 次重试（最坏 120 秒），
  // 国际版账号光查余额就能吃掉整轮 25s 预算，签到结果还没落盘就被强杀。
  const timeout = Math.max(2000, Math.min(8000, Number(opts.timeout) || 8000));
  const baseOpts = {
    uid,
    timeout,
    retries: 0,
    ...(dl ? { deadline: dl } : {}),
  };
  const basePayload = {
    PageNumber: 1,
    PageSize: 100,
    Status: [0, 3],
    IsDisplayTotalInfo: true,
  };
  const [sumRes, freeRes, paidRes] = await Promise.allSettled([
    wbFetch(region, '/billing/meter/get-user-resource-summary', {
      ...baseOpts,
      headers: wbCheckinHeaders(accessToken),
      body: '{}',
    }),
    wbFetch(region, '/billing/meter/get-user-resource-free-packages', {
      ...baseOpts,
      headers: wbCheckinHeaders(accessToken),
      body: JSON.stringify(basePayload),
    }),
    wbFetch(region, '/billing/meter/get-user-resource-paid-packages', {
      ...baseOpts,
      headers: wbCheckinHeaders(accessToken),
      body: JSON.stringify({ ...basePayload, NeedRenewInfo: true }),
    }),
  ]);

  let totalLeft = null;
  const packages = [];
  const seen = new Set();

  if (sumRes.status === 'fulfilled' && sumRes.value && sumRes.value.status === 200
    && sumRes.value.json && sumRes.value.json.data && typeof sumRes.value.json.data === 'object') {
    const pkgs = Array.isArray(sumRes.value.json.data.Packages) ? sumRes.value.json.data.Packages : [];
    if (pkgs.length) totalLeft = pkgs.reduce((sum, p) => sum + wbLeft(p && p.CycleRemainCapacity), 0);
  }
  for (const settled of [freeRes, paidRes]) {
    if (settled.status !== 'fulfilled') continue;
    const r = settled.value;
    if (!r || r.status !== 200 || !r.json || !r.json.data) continue;
    const accounts = Array.isArray(r.json.data.Accounts) ? r.json.data.Accounts : [];
    for (const acc of accounts) {
      if (!acc || typeof acc !== 'object') continue;
      const rid = String(acc.ResourceId || '');
      if (rid && seen.has(rid)) continue;
      if (rid) seen.add(rid);
      packages.push(acc);
    }
  }

  if (totalLeft == null && packages.length) {
    totalLeft = packages.reduce((sum, p) => sum + wbResolveResourceLeft(p), 0);
  }

  const now = Date.now();
  const byDate = {};
  for (const p of packages) {
    const left = wbResolveResourceLeft(p);
    if (left <= 0) continue;
    const expMs = wbTimestampMs(p.DeductionEndTime)
      || wbTimestampMs(p.ExpiredTime)
      || wbTimestampMs(p.CycleEndTime);
    if (!expMs || expMs <= now) continue;
    // 与国内版一致，到期日按北京时间显示
    const dateStr = new Date(expMs + 8 * 3600e3).toISOString().slice(0, 10);
    byDate[dateStr] = (byDate[dateStr] || 0) + left;
  }
  let nearestExpire = null;
  const dates = Object.keys(byDate).sort();
  if (dates.length) {
    nearestExpire = { amount: wbRound2(byDate[dates[0]]), date: dates[0] };
  }
  return {
    totalLeft: totalLeft == null ? null : wbRound2(totalLeft),
    nearestExpire,
  };
}

/** 把余额查询结果写回账号记录；只更新成功拿到的字段 */
async function applyWbBalance(acct, accessToken, region, uid = '', deadline = 0) {
  if (region.key !== 'intl') return null;
  let bal = null;
  try {
    bal = await fetchWbCreditBalance(accessToken, region, uid, { deadline });
  } catch {
    return null;
  }
  if (!bal) return null;
  if (bal.totalLeft != null) {
    acct.credits = bal.totalLeft;
    acct.balanceAt = Date.now();
  }
  if (bal.nearestExpire) {
    acct.creditsExpiring = bal.nearestExpire.amount;
    acct.creditsExpireDate = bal.nearestExpire.date;
  } else if (bal.totalLeft != null) {
    acct.creditsExpiring = null;
    acct.creditsExpireDate = null;
  }
  return bal;
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false, retried = false, deadline = 0 } = {}) {
  const now = Date.now();
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10); // 按北京时间算日期
  let region = regionForAccount(acct);
  const uid = accountUid(acct);

  // 今天已成功过、且没要求强制，直接跳过（省一次请求，也避免无谓刷新）
  if (!force && acct.lastOkDate === today && acct.lastState !== 'error') {
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成' };
  }

  // 上轮被 429 冷却：冷却期内不再打上游，直接返回 rate，避免持续触发限流
  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.max(1, Math.ceil((Number(acct.cooldownUntil) - now) / 60000));
    return {
      id: acct.id,
      label: acct.label,
      state: 'rate',
      msg: '限流冷却中，约 ' + left + ' 分钟后重试',
    };
  }

  // 1) 拿一个可用的 accessToken：还没过期就直接用。
  //    refreshToken 是一次性的，每刷一次旧的立刻作废，能不刷就别刷。
  const usedRt = acct.refreshToken;
  let accessToken = String(acct.accessToken || '');
  const exp = jwtExp(accessToken);
  const usable = accessToken && (!exp || exp * 1000 - now > 120000);

  if (!usable) {
    try {
      const tokens = await refreshTokens(usedRt, region, uid, dl);
      accessToken = tokens.accessToken;
      acct.refreshToken = tokens.refreshToken;
      acct.accessToken = accessToken;
      acct.tokenRefreshedAt = now;
      if (tokens.refreshExpiresIn > 0) acct.refreshTokenExpiresAt = now + tokens.refreshExpiresIn * 1000;
      if (tokens.domain) {
        acct.domain = tokens.domain;
        region = regionForAccount(acct);
      }
      // 先落盘新令牌。哪怕后面签到失败，令牌链也不能断。
      await putAccount(env, acct);
    } catch (e) {
      // 本轮分步任务的时间预算用完了：既不是账号问题也不是上游错误，
      // 不写任何状态（保持原样），留到下一步继续，避免被误记成 error 并触发失败通知。
      if (e && e.budgetTimeout) {
        return { id: acct.id, label: acct.label, state: 'busy', msg: '本轮时间预算不足，留到下一轮' };
      }
      if (isRuntimeLimitError(e)) {
        return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      }
      // 并发的另一次调用可能已经轮换过 refreshToken，导致这次用的旧令牌失效：
      // 重读一次，确认令牌确实变了就换新的再试一次。
      if (!retried) {
        const latest = await getAccount(env, acct.id);
        if (latest && latest.refreshToken && latest.refreshToken !== usedRt) {
          return signinOne(env, latest, { force, retried: true, deadline: dl });
        }
      }
      acct.lastState = e.fatal ? 'token_dead' : 'error';
      acct.lastMsg = friendlyError(e);
      acct.lastRun = now;
      await putAccount(env, acct);
      return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
    }
  }

  // 只读查一次今日状态：服务端说已签就直接收工，不再提交签到请求。
  // 国际版 v5.12.5 返回 today_checked_in / cumulative_days，国内版返回 checked_in_today / streak_days。
  if (!force) {
    try {
      const st0 = await checkinStatus(accessToken, region, uid, dl);
      if (st0.ok && st0.data.active === false) {
        acct.lastState = 'inactive';
        acct.lastMsg = '当前账号签到活动未开启';
        acct.lastRun = now;
        await putAccount(env, acct);
        return { id: acct.id, label: acct.label, state: 'inactive', msg: acct.lastMsg };
      }
      if (st0.ok && wbCheckedToday(st0.data)) {
        acct.lastState = 'already';
        acct.lastMsg = '今日已签（状态查询确认）';
        acct.lastOkDate = today;
        acct.lastRun = now;
        acct.streak = wbStreakDays(st0.data) ?? numOrNull(acct.streak);
        acct.total = wbTotalCredits(st0.data) ?? numOrNull(acct.total);
        // 先把「今日已签」这个核心结论落盘，再查余额：余额查询慢/失败不能把已签结果拖没。
        await putAccount(env, acct);
        if (region.key === 'intl') {
          const beforeBal = [acct.credits ?? null, acct.creditsExpiring ?? null, acct.creditsExpireDate ?? null].join('|');
          const bal = await applyWbBalance(acct, accessToken, region, uid, dl);
          const afterBal = [acct.credits ?? null, acct.creditsExpiring ?? null, acct.creditsExpireDate ?? null].join('|');
          if (bal && afterBal !== beforeBal) await putAccount(env, acct);
        }
        return {
          id: acct.id,
          label: acct.label,
          state: 'already',
          msg: acct.lastMsg,
          streak: acct.streak,
          total: acct.total,
          points: 0,
        };
      }
    } catch (e) {
      if (e && e.budgetTimeout) {
        return { id: acct.id, label: acct.label, state: 'busy', msg: '本轮时间预算不足，留到下一轮' };
      }
      if (isRuntimeLimitError(e)) {
        return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      }
      /* 状态查不到就照常提交，别把签到卡在这里 */
    }
  }

  let result;
  try {
    result = await doCheckin(accessToken, region, uid, dl);
  } catch (e) {
    if (e && e.budgetTimeout) {
      return { id: acct.id, label: acct.label, state: 'busy', msg: '本轮时间预算不足，留到下一轮' };
    }
    if (isRuntimeLimitError(e)) {
      return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    }
    acct.lastState = 'error';
    acct.lastMsg = `签到请求异常: ${e.message}`;
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: 'error', msg: acct.lastMsg };
  }

  // accessToken 被上游拒绝（提前吊销、不透明令牌过期）时主动刷新一次再重试，
  // 否则账号会每天重复失败，永远无法自愈。refreshToken 一次性，必须先落盘再用。
  if (result.state === 'error' && (result.status === 401 || result.status === 403) && !retried) {
    try {
      const tokens = await refreshTokens(acct.refreshToken, region, uid, dl);
      acct.accessToken = tokens.accessToken;
      acct.refreshToken = tokens.refreshToken;
      acct.tokenRefreshedAt = Date.now();
      if (tokens.refreshExpiresIn > 0) acct.refreshTokenExpiresAt = acct.tokenRefreshedAt + tokens.refreshExpiresIn * 1000;
      if (tokens.domain) acct.domain = tokens.domain;
      await putAccount(env, acct);
      return signinOne(env, acct, { force, retried: true, deadline: dl });
    } catch (e) {
      if (e && e.budgetTimeout) {
        return { id: acct.id, label: acct.label, state: 'busy', msg: '本轮时间预算不足，留到下一轮' };
      }
      if (isRuntimeLimitError(e)) {
        return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      }
      acct.lastState = e.fatal ? 'token_dead' : 'error';
      acct.lastMsg = friendlyError(e);
      acct.lastRun = now;
      await putAccount(env, acct);
      return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
    }
  }

  let streak = null;
  let total = null;
  try {
    const st = await checkinStatus(accessToken, region, uid, dl);
    if (st.ok) {
      streak = wbStreakDays(st.data);
      total = wbTotalCredits(st.data);
      // 顺手把最新 accessToken 的服务端视图对上，用于判断是否真的已签
      if (st.data.active === false && result.state === 'error') {
        result = { state: 'inactive', credit: null };
      } else if (wbCheckedToday(st.data) && result.state === 'error') {
        result = { state: 'already', credit: 0 };
      }
    }
  } catch {
    /* 状态查询失败不影响主流程 */
  }

  acct.lastRun = now;
  // 状态回查失败（例如子请求超限）时保留上一次的连签/本期值，别把列表刷成 “-”
  acct.streak = streak ?? numOrNull(result.days) ?? numOrNull(acct.streak);
  acct.total = total ?? numOrNull(acct.total);

  let points = 0;
  if (result.state === 'error') {
    acct.lastState = 'error';
    acct.lastMsg = `签到失败 code=${result.code} ${result.msg ?? ''}`;
  } else if (result.state === 'rate') {
    acct.lastState = 'rate';
    acct.cooldownUntil = now + 30 * 60000;
    acct.lastMsg = '签到被限流（HTTP 429），30 分钟后重试';
  } else if (result.state === 'inactive') {
    acct.lastState = 'inactive';
    acct.lastMsg = '当前账号签到活动未开启';
  } else if (result.state === 'checked') {
    const credit = numOrNull(result.credit);
    const bonus = numOrNull(result.bonus);
    const totalCredit = credit != null || bonus != null ? wbRound2((credit ?? 0) + (bonus ?? 0)) : null;
    let msg;
    if (totalCredit != null) {
      msg = `+${totalCredit} 积分`;
      const extras = [];
      if (bonus) extras.push(`含加赠 ${bonus}`);
      const days = result.days ?? acct.streak;
      if (days != null) extras.push(`本月累计 ${days} 天`);
      if (result.tomorrow != null) extras.push(`明日可领 ${result.tomorrow}`);
      if (extras.length) msg += `（${extras.join('，')}）`;
    } else {
      msg = '签到成功（上游未返回到账金额）';
    }
    acct.lastState = 'checked';
    acct.lastMsg = msg;
    acct.lastOkDate = today;
    if (totalCredit != null) acct.lastCredit = totalCredit;
    acct.totalSigned = (acct.totalSigned ?? 0) + 1;
    points = totalCredit;
  } else {
    acct.lastState = 'already';
    acct.lastMsg = '今日已签';
    acct.lastOkDate = today;
  }

  // 先落盘签到结果，再查国际版余额：余额只是页面展示的增强信息，
  // 之前把它放在 putAccount 之前，上游一慢就可能吞掉整轮时间，连已签结果都写不进去。
  await putAccount(env, acct);
  if (region.key === 'intl' && result.state !== 'error' && result.state !== 'rate' && result.state !== 'inactive') {
    const beforeBal = [acct.credits ?? null, acct.creditsExpiring ?? null, acct.creditsExpireDate ?? null].join('|');
    const bal = await applyWbBalance(acct, accessToken, region, uid, dl);
    const afterBal = [acct.credits ?? null, acct.creditsExpiring ?? null, acct.creditsExpireDate ?? null].join('|');
    if (bal && afterBal !== beforeBal) await putAccount(env, acct);
  }
  return {
    id: acct.id,
    label: acct.label,
    state: acct.lastState,
    msg: acct.lastMsg,
    streak: acct.streak,
    total: acct.total,
    points,
  };
}

/* ------------------------------------------------------------------ */
/* 页面与鉴权辅助                                                       */
/* ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

/** 扫码登录：申请二维码（其实是一个官方登录页地址） */
async function handleLoginStart(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const regionKey = body.region == null || body.region === '' ? 'cn' : String(body.region);
  if (!Object.hasOwn(REGIONS, regionKey)) return json({ error: '不支持的地区' }, 400);
  const region = REGIONS[regionKey];
  const { state, authUrl } = await requestLoginState(region);
  // 记一下 state 是我们发出去的，避免有人拿别人的 state 来轮询。
  // 值里带 region，轮询时才知道该用哪个域名换令牌。
  await env.WB_KV.put(`login:${state}`, JSON.stringify({ region: region.key, at: Date.now() }), {
    expirationTtl: 900,
  });
  return json({ ok: true, state, authUrl, region: region.key, regionName: region.name });
}

/** 扫码登录：轮询授权结果，拿到令牌就顺手存成账号 */
async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const state = String(url.searchParams.get('state') ?? '').trim();
  if (!state) return json({ error: '缺少 state' }, 400);

  const known = await env.WB_KV.get(`login:${state}`);
  if (!known) {
    // 幂等：成功后会把会话删掉，但多标签页/在途请求仍会再问一次。
    // 留 5 分钟的成功快照，让重复轮询拿到同一份结果，而不是 400 覆盖掉成功提示。
    const done = await readLoginDoneSnapshot(env.WB_KV, state);
    if (done) return loginDoneResponse(done);
    return json({ error: '登录会话已过期，请重新获取二维码' }, 400);
  }

  // 老会话存的是时间戳字符串，按国内版处理
  let region = REGIONS.cn;
  try {
    const box = JSON.parse(known);
    if (box && typeof box === 'object') region = regionOf(box.region);
  } catch {
    /* 旧格式 */
  }

  const r = await pollLoginToken(state, region);
  if (r.pending) return json({ status: 'pending' });

  const rt = String(r.tokens.refreshToken ?? '').trim();
  if (!rt) return json({ error: '登录成功但服务端没返回 refreshToken' }, 502);

  const acct = await persistAccount(env, {
    refreshToken: rt,
    accessToken: r.tokens.accessToken,
    region: region.key,
  });
  const snapshot = kit.publicAccount(acct, Date.now(), bjDay());
  await saveLoginDoneSnapshot(env.WB_KV, state, acct, region.key, snapshot);
  await env.WB_KV.delete(`login:${state}`);
  return json({
    status: 'ok',
    id: acct.id,
    label: acct.label,
    region: region.key,
    account: snapshot,
  });
}


/**
 * 国际版令牌导入：粘贴抓包得到的 X-User-Id + X-Refresh-Token 直接添加账号，
 * 不依赖扫码登录。导入前先用刷新接口验证令牌并拿到最新 accessToken / 轮换后的 refreshToken。
 */
async function handleImport(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const uid = String(body.uid ?? '').trim();
  const refreshToken = String(body.refreshToken ?? '').trim();
  const label = String(body.label ?? '').trim().slice(0, 40);
  if (!uid) return json({ error: '缺少 X-User-Id（uid）' }, 400);
  if (!refreshToken) return json({ error: '缺少 X-Refresh-Token（refreshToken）' }, 400);
  if (uid.length > 200 || refreshToken.length > 8192) return json({ error: '凭证长度超出限制' }, 400);

  const regionKey = body.region == null || body.region === '' ? 'intl' : String(body.region);
  if (!Object.hasOwn(REGIONS, regionKey)) return json({ error: '不支持的地区' }, 400);
  const region = REGIONS[regionKey];

  let domain = '';
  if (body.domain != null && String(body.domain).trim() !== '') {
    domain = normalizeWbDomain(body.domain);
    if (!domain) return json({ error: '域名不正确：只填官方支持域名下的主机名（workbuddy.ai / workbuddy.cn / tencent.com / codebuddy.cn / codebuddy.ai），如 www.workbuddy.ai' }, 400);
  }
  const targetRegion = domain ? { ...region, domain, api: 'https://' + domain } : region;

  let tokens;
  try {
    tokens = await refreshTokens(refreshToken, targetRegion, uid);
  } catch (e) {
    return json({ error: '刷新令牌失败：' + (e.message || String(e)) }, 502);
  }

  try {
    const acct = await persistAccount(env, {
      refreshToken: tokens.refreshToken,
      label,
      accessToken: tokens.accessToken,
      region: region.key,
      uid,
      domain: tokens.domain || domain,
    });
    return json({
      ok: true,
      id: acct.id,
      label: acct.label,
      region: region.key,
      regionName: region.name,
      domain: regionForAccount(acct).domain,
      account: kit.publicAccount(acct, Date.now(), bjDay()),
    });
  } catch (e) {
    return json({ error: e.message || String(e) }, 409);
  }
}


/** 实时查询余额/签到状态：只读，不提交 daily-checkin，不影响当天签到判定 */
async function handleInfo(request, env) {
  const url = new URL(request.url);
  const id = String(url.searchParams.get('id') ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  let acct;
  try {
    acct = await getAccount(env, id);
  } catch {
    return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
  }
  if (!acct) return json({ error: '账号不存在' }, 404);

  let locked;
  try {
    locked = await kit.withAccountLock(env, id, async (fresh) => {
      if (!fresh) return null;
      const now = Date.now();
      let region = regionForAccount(fresh);
      let accessToken = String(fresh.accessToken || '');
      const exp = jwtExp(accessToken);
      if (!(accessToken && (!exp || exp * 1000 - now > 120000))) {
        const before = { accessToken, refreshToken: fresh.refreshToken };
        let tokens;
        try {
          tokens = await refreshTokens(fresh.refreshToken, region, accountUid(fresh));
        } catch (e) {
          const newer = await kit.reloadIfRotated(env, fresh, before);
          if (newer && newer.accessToken) return newer;
          throw e;
        }
        accessToken = tokens.accessToken;
        fresh.refreshToken = tokens.refreshToken;
        fresh.accessToken = accessToken;
        fresh.tokenRefreshedAt = now;
        if (tokens.domain) {
          fresh.domain = tokens.domain;
          region = regionForAccount(fresh);
        }
        if (!(await putAccount(env, fresh))) return null;
      }
      return fresh;
    });
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 502);
  }
  if (locked.busy) return json({ ok: false, error: '账号正在处理，请稍后重试' }, 409);
  if (!locked.value) return json({ error: '账号不存在' }, 404);
  acct = locked.value;
  const region = regionForAccount(acct);
  const uid = accountUid(acct);

  try {
    const st = await checkinStatus(acct.accessToken, region, uid);
    const streak = st.ok ? wbStreakDays(st.data) : null;
    const total = st.ok ? wbTotalCredits(st.data) : null;
    // 活动状态如果带了余额字段就一并写回；没有就返回 null，前端继续保持「—」
    let bal = st.ok ? liveBalance(st.data) : null;
    let expiring = null;
    let expireDate = null;
    if (region.key === 'intl') {
      const b = await fetchWbCreditBalance(acct.accessToken, region, uid).catch(() => null);
      if (b) {
        if (b.totalLeft != null) bal = b.totalLeft;
        if (b.nearestExpire) {
          expiring = b.nearestExpire.amount;
          expireDate = b.nearestExpire.date;
        }
      }
    }
    // 实时查询得到的连签/累计（以及可能存在的余额）写回记录，列表刷新后仍是最新值
    if (streak != null || total != null || bal != null || expiring != null) {
      await kit.withAccountLock(env, id, async (fresh) => {
        if (!fresh) return null;
        if (streak != null) fresh.streak = streak;
        if (total != null) fresh.total = total;
        if (bal != null) {
          fresh.credits = bal;
          fresh.balanceAt = Date.now();
          if (region.key === 'intl') {
            fresh.creditsExpiring = expiring;
            fresh.creditsExpireDate = expireDate;
          }
        }
        await putAccount(env, fresh);
        return fresh;
      }).catch(() => null);
    }
    return json({
      ok: true,
      id,
      label: acct.label,
      // 状态查询失败时给 null（未知），别把失败当成「今日未签」
      checkedToday: st.ok ? wbCheckedToday(st.data) : null,
      active: st.ok ? st.data.active !== false : null,
      // 活动状态接口里的 total_credits 是「累计获得」，cumulative_days/streak_days 是累计/连签天数；
      // 国际版余额来自积分包汇总接口，并附带最近过期时间。
      streak,
      total,
      credits: bal,
      expiring,
      expireDate,
      todayCredit: st.ok ? numOrNull(st.data.today_credit) : null,
      raw: st.ok ? sanitizeInspect(st.data) : null,
      fetchedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    });
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 502);
  }
}


/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const __mod = {
  fetch: makeModuleFetch({
    routes: {
      'GET /api/list': handleList,
      'POST /api/login/start': handleLoginStart,
      'GET /api/login/poll': handleLoginPoll,
      'POST /api/import': handleImport,
      'POST /api/remove': handleRemove,
      'POST /api/bulk-remove': handleBulkRemove,
      'POST /api/rename': handleRename,
      'POST /api/enable': handleEnable,
      'GET /api/info': handleInfo,
      'POST /api/run': (request, env, url) => handleRun(request, env, url.searchParams.get('force') === '1'),
      'POST /api/run-one': handleRunOne,
      'POST /api/run-batch': handleRunBatch,
    },
  }),

  /** Cloudflare Cron Trigger 到点自动跑 */
};


return {
  fetch: __mod.fetch,
  // 备份导入用：走 kit 的 putAccount，metadata 与去重索引一起写，且不会复活已删除的账号
  importAccount: (env, acct, opts) => kit.importAccount(env, acct, opts),
};
})();


/* ================================================================== */
/* 模块三：Qoder —— 设备授权登录 / 活动领取式签到 */
/* ================================================================== */

const Qoder = (() => {
/* 国内版与国际版是两套独立站点：授权页、接口域名、语言都不同，
   但设备授权（PKCE）和活动领取的接口形状完全一致。
   clientId / redirectUri 默认留空：设备授权不强制要求，留空就不带；
   要带的话按地区配环境变量（见 handleLoginStart），这里只作为兜底常量。 */
const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    web: 'https://qoder.com.cn',
    api: 'https://openapi.qoder.com.cn',
    clientId: '',
    redirectUri: '',
    lang: 'zh-CN',
  },
  intl: {
    key: 'intl',
    name: '国际版',
    web: 'https://qoder.com',
    api: 'https://openapi.qoder.sh',
    clientId: '',
    redirectUri: '',
    lang: 'en-US',
  },
};

/** 老记录里可能没有 region，默认按国内版处理 */
const regionOf = (key) => Object.hasOwn(REGIONS, key) ? REGIONS[key] : REGIONS.cn;

const EP = {
  devicePage: '/device/selectAccounts',
  poll: '/api/v1/deviceToken/poll',
  refresh: '/api/v1/deviceToken/refresh',
  campaigns: '/sash/api/v1/me/campaigns',
};

const CLIENT_TYPE = '10';
const UA = 'Qoder';
const LOGIN_TTL = 900;      // 授权会话 15 分钟
const COOLDOWN_MIN = 30;    // 撞 429 后冷却多久

/* ------------------------------------------------------------------ */
/* 编码工具（复用共享）                                                  */
/* ------------------------------------------------------------------ */

const enc = _enc;
const dec = _dec;

/* 令牌若是 JWT，载荷里可能带昵称；只当备注用，不校验签名 */
function jwtClaims(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return {};
  try {
    return JSON.parse(dec.decode(b64urlDecode(parts[1]))) || {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* 加密：委托共享函数                                                  */
/* ------------------------------------------------------------------ */

const QODER_INFO = 'qoder-signin/v1/account';

/* ------------------------------------------------------------------ */
/* 账号存储 / 列表 / 批量执行 / 统计：全部委托共享管道                   */
/* ------------------------------------------------------------------ */

const kit = makePlatformKit({
  kv: (env) => env.QODER_KV,
  masterKey: (env) => env.QODER_MASTER_KEY,
  info: QODER_INFO,
  selfPrefix: '/qoder',
  signin: (env, acct, opts) => signinOne(env, acct, opts),
  // 与 signinOne 的跳过条件保持一致：只有真的领到过（checked）才允许当天跳过
  skipFast: (acct) => {
    if (acct.lastOkDate !== bjDay(Date.now()) || acct.lastState !== 'checked') return null;
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成' };
  },
  // 同一 userId 只在同地区内视为同一账号（国内版 / 国际版各自授权）
  indexOf: (a) => [{ kind: 'uid:' + regionOf(a.region).key, value: a.userId }],
  fields: (a) => {
    const reg = regionOf(a.region);
    // 账号自带的设备身份只报「有没有配」，不回传 token / type 的值
    const own = !!(a?.machine && String(a.machine.token || '').trim() && String(a.machine.type || '').trim());
    return {
      region: reg.key,
      regionName: reg.name,
      machine: { own },
      lastCredit: a.lastCredit ?? null,
      totalCredit: a.totalCredit ?? 0,
      // 令牌到期时间戳（秒）：前端据此提示「即将过期」，不泄露令牌内容
      tokenExpiresAt: jwtExp(a.accessToken) || 0,
    };
  },
  listHooks: {
    // 设备身份是地区级的：列表头要显示两个地区各自配没配
    extra: async (env) => ({
      machine: { cn: await machineStatus(env, REGIONS.cn), intl: await machineStatus(env, REGIONS.intl) },
      envKeys: env.QODER_ENV_KEYS || [],
    }),
    patch: (a, ctx, extra) => {
      const rg = regionOf(a.region).key;
      return {
        machine: machineView(!!(a.machine && a.machine.own), extra.machine[rg]),
        // 记录里的 ranToday 是写入时的快照，跨天要按当前日期重算
        ranToday: a.today === ctx.today && !!a.ranToday,
      };
    },
  },
});

const {
  sealRecord, openRecord, listAccounts, getAccount, putAccount, findByIndex,
  handleList, handleRemove, handleBulkRemove, handleRename, handleEnable, handleRun, handleRunOne, handleRunBatch,
} = kit;

/* ------------------------------------------------------------------ */
/* 登录会话与设备身份用的键                                             */
/* ------------------------------------------------------------------ */

const loginKey = (nonce) => `login:${nonce}`;
const machineKey = (regionKey) => `machine:${regionKey}`;


/* ------------------------------------------------------------------ */
/* 与 Qoder 服务端交互                                                  */
/* ------------------------------------------------------------------ */

async function qoderFetch(region, path, { method = 'GET', headers = {}, body, timeout = 20000, retries = 1 } = {}) {
  let lastErr = null;
  // 网络抖动/对端 5xx 多是临时性的，重试一次再判定失败，减少「偶发一次就被记成签到失败」
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(region.api + path, {
        method,
        headers: {
          accept: 'application/json',
          'accept-language': region.lang,
          'user-agent': UA,
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await readResponseTextBounded(res, 1024 * 1024);
      let json = null;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = null;
      }
      if (res.status < 500 || attempt >= retries) return { status: res.status, json, text };
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      lastErr = e;
      if (attempt >= retries) throw e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  throw lastErr || new Error('请求失败');
}

/** 拿到令牌后的请求头 */
function authHeaders(at, region, extra) {
  const h = {
    authorization: 'Bearer ' + at,
    'cosy-clienttype': CLIENT_TYPE,
    'user-agent': UA,
    accept: 'application/json',
    'accept-language': region.lang,
  };
  return extra ? Object.assign(h, extra) : h;
}

/* 客户端伪装：活动列表会按「请求来自哪个客户端版本 / 哪台设备」决定下发哪些活动。
   缺设备身份时服务端会静默退化成只给营销卡（VIEW_DETAILS），拿不到「每天领 credits」那条。 */
// 客户端自报的版本号。服务端会按它决定下发哪些活动——版本太旧时只推营销活动、不给每日签到。
// 实测客户端 0.4.8 能看到「每天领 100 Credits」，而 0.2.5 拿不到，所以这里跟客户端保持一致。
// 默认值统一放在文件顶部的 UPSTREAM_VERSIONS，可用 QODER_CLIENT_VERSION(_CN/_INTL) 覆盖。
const MACHINE_OS = 'x86_64_win32';
const MACHINE_HOSTNAME = 'DESKTOP';

/**
 * 设备身份（UMID）：Qoder 国际版的活动列表只认带 Cosy-MachineToken + Cosy-MachineType 的请求。
 *
 * 实测对照（同一账号，只改请求头）：
 *   仅 Cosy-ClientType: 10                → 1 条 VIEW_DETAILS（营销卡）
 *   + MachineToken + MachineType          → 2 条，含 CLAIM_BENEFIT/CLAIMABLE/100
 *   全套 − MachineToken 或 − MachineType  → 退回 1 条
 * 也就是说这一对必须同时出现，缺一个服务端就整套不下发；MachineCode/MachineId 实测非必需。
 *
 * 这两个值只能由本机 Qoder 的 runtime-info 组件生成，Worker 造不出来，所以从环境变量读。
 * 国内版不校验这对头，但两个地区要用各自客户端生成的身份，因此按 region 分开取。
 *
 * 取法（Windows，国际版桌面端）：
 *   runtime-info.exe 3 --account-stdin   ← stdin 传 {"account":"<uid>"}
 * 环境号不能省：0 = 国内版桌面端，3 = 国际版桌面端，4 = CLI；环境号不同，算出来的身份也不同。
 * 身份是机器级的，与账号无关，所以每台机器每个地区配一份即可。
 */
async function machineIdentity(env, region) {
  // 控制台保存的优先（加密存 KV）；读不到或损坏时回落到环境变量
  try {
    const raw = await env.QODER_KV.get(machineKey(region.key));
    if (raw) {
      const saved = await openRecord(env, raw, machineKey(region.key));
      const token = String(saved?.token || '').trim();
      const type = String(saved?.type || '').trim();
      if (token && type) {
        return {
          token,
          type,
          code: String(saved.code || '').trim(),
          id: String(saved.id || '').trim(),
          source: 'kv',
        };
      }
    }
  } catch {
    /* 记录损坏就按没配处理，继续看环境变量 */
  }

  const sfx = region.key === 'intl' ? '_INTL' : '_CN';
  const pick = (name) => String((env && (env[name + sfx] || env[name])) || '').trim();
  const token = pick('QODER_MACHINE_TOKEN');
  const type = pick('QODER_MACHINE_TYPE');
  return {
    token,
    type,
    code: pick('QODER_MACHINE_CODE'),
    id: pick('QODER_MACHINE_ID'),
    source: token && type ? 'env' : 'none',
  };
}

/**
 * 账号自带的设备身份优先，没配过才回落到该地区的默认身份（控制台 KV → 环境变量）。
 * 上游按设备身份限领，同区账号共用一份身份时一天只会有一个账号领到，所以要按账号存。
 * 同一次签到会多次取身份（活动列表 / 领取 / 诊断），按账号对象缓存，避免重复读 KV。
 */
const _machineIdentityCache = new WeakMap();
async function machineIdentityFor(acct, env) {
  if (acct && typeof acct === 'object') {
    const cached = _machineIdentityCache.get(acct);
    if (cached) return cached;
  }
  const own = acct && acct.machine;
  let value;
  if (own && String(own.token || '').trim() && String(own.type || '').trim()) {
    value = {
      token: String(own.token).trim(),
      type: String(own.type).trim(),
      code: String(own.code || '').trim(),
      id: String(own.id || '').trim(),
      source: 'account',
    };
  } else {
    value = await machineIdentity(env, regionOf(acct?.region));
  }
  if (acct && typeof acct === 'object') _machineIdentityCache.set(acct, value);
  return value;
}

/** token / type 必须成对，只有一半时按「没配置」处理 */
async function hasMachinePair(acct, env) {
  const id = await machineIdentityFor(acct, env);
  return !!(id.token && id.type);
}

/** 列表里给每个账号标的身份来源：账号自带 > 地区控制台 > 环境变量 */
function machineView(own, regionStatus) {
  return {
    own: !!own,
    configured: !!own || !!(regionStatus && regionStatus.configured),
    source: own ? 'account' : (regionStatus ? regionStatus.source : 'none'),
  };
}

/** 给控制台看的配置状态：只报有没有，不回传具体值 */
async function machineStatus(env, region) {
  const mid = await machineIdentity(env, region);
  const sfx = region.key === 'intl' ? '_INTL' : '_CN';
  return {
    configured: !!(mid.token && mid.type),
    token: !!mid.token,
    type: !!mid.type,
    code: !!mid.code,
    id: !!mid.id,
    source: mid.source || 'none',
    names: ['QODER_MACHINE_TOKEN' + sfx, 'QODER_MACHINE_TYPE' + sfx],
  };
}

async function riskHeaders(acct, env, overrides) {  const region = regionOf(acct?.region);
  const id = await machineIdentityFor(acct, env);
  const h = {
    'cosy-version': (overrides && overrides.version) || clientVersionOf(env, region),
    'cosy-machineos': MACHINE_OS,
    'cosy-machinehostname': MACHINE_HOSTNAME,
  };
  if (id.token && id.type) {
    h['cosy-machinetoken'] = id.token;
    h['cosy-machinetype'] = id.type;
    if (id.code) h['cosy-machinecode'] = id.code;
  }
  const mid = id.id || String(acct?.machineId || '').trim();
  if (mid) h['cosy-machineid'] = mid;
  return h;
}

async function sha256b64url(str) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return b64urlEncode(new Uint8Array(d));
}

/**
 * 设备授权：生成 PKCE 校验串与随机 nonce，返回官网授权页地址。
 * 这一页必须由用户自己确认，Worker 只负责轮询拿令牌，不需要任何回调地址。
 */
async function handleLoginStart(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const regionKey = body.region == null || body.region === '' ? 'cn' : String(body.region);
  if (!Object.hasOwn(REGIONS, regionKey)) return json({ error: '不支持的地区' }, 400);
  const region = REGIONS[regionKey];

  const verifier = randomId(32);
  const challenge = await sha256b64url(verifier);
  const nonce = randomHex(16);
  const machineId = crypto.randomUUID();

  // 设备授权只要求 challenge/challenge_method/machine_id/nonce，client_id 与 redirect_uri
  // 都是可选的（官网本身允许不带），这里只是留着按地区覆盖的能力：
  // 想要就配 QODER_CLIENT_ID_CN / QODER_REDIRECT_URI_CN（国际版把 _CN 换成 _INTL）。
  const sfx = region.key === 'intl' ? '_INTL' : '_CN';
  const pick = (name) => String((env && (env[name + sfx] || env[name])) || '').trim();
  const clientId = pick('QODER_CLIENT_ID') || String(region.clientId || '').trim();
  const redirectUri = pick('QODER_REDIRECT_URI') || String(region.redirectUri || '').trim();

  // 参数顺序照抄官网：client_id 在前、redirect_uri 在后
  const pairs = [
    ['challenge', challenge],
    ['challenge_method', 'S256'],
  ];
  if (clientId) pairs.push(['client_id', clientId]);
  pairs.push(['machine_id', machineId], ['nonce', nonce]);
  if (redirectUri) pairs.push(['redirect_uri', redirectUri]);

  const authUrl = region.web + EP.devicePage + '?' + pairs
    .map(([k, v]) => k + '=' + encodeURIComponent(v))
    .join('&');

  const sessKey = loginKey(nonce);
  await env.QODER_KV.put(
    sessKey,
    // 记录与所在的 KV key 绑定（AAD）：换个键名解不开，防止密文在会话/设备身份之间被挪用
    await sealRecord(env, { verifier, machineId, region: region.key, at: Date.now() }, sessKey),
    { expirationTtl: LOGIN_TTL }
  );
  return json({ ok: true, nonce, region: region.key, regionName: region.name, authUrl });
}

/** 轮询授权结果：202 / 404 表示还没确认，拿到 token 就落库 */
async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const nonce = String(url.searchParams.get('nonce') ?? '').trim();
  if (!nonce) return json({ error: '缺少 nonce' }, 400);

  const raw = await env.QODER_KV.get(loginKey(nonce));
  if (!raw) {
    // 幂等：成功后会话被删，但多标签页/在途请求仍会再问一次；
    // 留 5 分钟的成功快照，重复轮询拿到同一份结果而不是 400。
    const done = await readLoginDoneSnapshot(env.QODER_KV, nonce);
    if (done) return loginDoneResponse(done);
    return json({ error: '授权会话已过期，请重新点「添加账号」' }, 400);
  }

  let sess;
  try {
    sess = await openRecord(env, raw, loginKey(nonce));
  } catch {
    return json({ error: '授权会话损坏，请重新点「添加账号」' }, 400);
  }

  const region = regionOf(sess.region);

  const q =
    '?nonce=' +
    encodeURIComponent(nonce) +
    '&verifier=' +
    encodeURIComponent(sess.verifier) +
    '&challenge_method=S256';
  const r = await qoderFetch(region, EP.poll + q, {
    headers: {
      'Cosy-Version': UPSTREAM_VERSIONS.qoder.poll,
      'Cosy-ClientType': UPSTREAM_VERSIONS.qoder.pollClientType,
      'user-agent': 'qoder-local-proxy',
    },
  });

  if (r.status === 202 || r.status === 404) {
    if (r.status === 404) {
      sess.poll404 = (Number(sess.poll404) || 0) + 1;
      const key = loginKey(nonce);
      const expired = sess.poll404 >= 20;
      try {
        // 加锁并在写前确认会话还在：并发的成功 poll 可能已删除它，
        // 不能让 404 分支把已消费的授权会话重新写回来（审计第 18 条）。
        await withKvLock(env.QODER_KV, 'login:' + nonce, async () => {
          const latestRaw = await env.QODER_KV.get(key).catch(() => null);
          if (!latestRaw) return;
          if (expired) {
            await env.QODER_KV.delete(key);
            return;
          }
          await env.QODER_KV.put(key, await sealRecord(env, sess, key), { expirationTtl: LOGIN_TTL });
        }, 15000);
      } catch {
        /* 计数写失败不影响本次轮询 */
      }
      if (expired) {
        return json({ status: 'expired', error: '授权会话不存在或已过期，请重新添加账号' });
      }
    }
    return json({ status: 'pending' });
  }
  if (r.status >= 400) {
    const msg = r.json?.errorMessage || r.json?.message || r.json?.msg || '';
    return json({ error: '授权轮询失败（HTTP ' + r.status + '）' + msg }, 502);
  }

  const data = (r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json) || {};
  const token = String(data.token || data.access_token || data.device_token || '').trim();
  if (!token) {
    const code = r.json?.code;
    if (code != null && code !== 0 && code !== '0') {
      const msg = r.json?.errorMessage || r.json?.msg || r.json?.message || '';
      return json({ error: '授权失败（code=' + code + '）' + msg }, 502);
    }
    return json({ status: 'pending' });
  }

  const acct = await persistAccount(env, {
    accessToken: token,
    refreshToken: String(data.refresh_token || data.refreshToken || '').trim(),
    userId: String(data.user_id || data.userId || '').trim(),
    email: String(data.email || data.user_email || '').trim(),
    machineId: sess.machineId,
    region: region.key,
  });
  // 返回完整账号快照：KV 列表读取可能滞后，前端先乐观插入再等列表追平
  const snapshot = kit.publicAccount(acct, Date.now(), bjDay());
  await saveLoginDoneSnapshot(env.QODER_KV, nonce, acct, region.key, snapshot);
  await env.QODER_KV.delete(loginKey(nonce)).catch(() => null);
  return json({ status: 'ok', id: acct.id, label: acct.label, region: region.key, account: snapshot });
}

/** 把一条令牌落成账号记录（加密存 KV；同一账号重复授权时更新已有记录） */
/** 「查重 + 写入」放在同一把锁里，避免并发授权同一个账号产生两条记录 */
async function persistAccount(env, args) {
  const identity = String(args.userId || '').trim() || String(args.refreshToken || '').trim();
  return withAddAccountLock(env.QODER_KV, identity, () => persistAccountInner(env, args));
}

async function persistAccountInner(env, { accessToken, refreshToken, userId, email, machineId, region = 'cn' }) {
  const reg = regionOf(region);
  const claims = jwtClaims(accessToken);
  const uid = String(userId || claims.sub || claims.uid || claims.userId || '').trim();

  // 同一个账号重新授权不该多出一条记录：userId + region 相同就只更新令牌。
  // 先查索引（O(1)），未命中再回退全表（老记录 / 只能靠 refreshToken 判定）。
  if (uid || refreshToken) {
    let target = null;
    if (uid) {
      const hit = await findByIndex(env, 'uid:' + reg.key, uid);
      if (hit && regionOf(hit.region).key === reg.key) {
        const hitUid = String(hit.userId || jwtClaims(hit.accessToken).sub || jwtClaims(hit.accessToken).uid || '').trim();
        if (hitUid === uid) target = hit;
      }
    }
    if (!target) {
      let scanned = 0;
      for (const meta of await listAccounts(env)) {
        if (scanned++ >= DEDUP_FALLBACK_LIMIT) break;
        const old = await getAccount(env, meta.id).catch(() => null);
        if (!old || regionOf(old.region).key !== reg.key) continue;
        const oldUid = String(old.userId || jwtClaims(old.accessToken).sub || jwtClaims(old.accessToken).uid || '').trim();
        // 令牌不是 JWT / 缺少 uid 时，用完全相同的 refreshToken 兜底，避免重复授权建重复账号
        const sameUid = !!(uid && oldUid === uid);
        const sameRt = !!(refreshToken && String(old.refreshToken || '') === String(refreshToken));
        if (!sameUid && !sameRt) continue;
        target = old;
        break;
      }
    }
    if (target) {
      // 与签到共用账号锁：重新授权写整条记录，不能覆盖并发签到刚轮换的令牌。
      const locked = await kit.withAccountLock(env, target.id, async (fresh) => {
        if (!fresh) return null;
        const old = fresh;
        old.accessToken = String(accessToken || '');
        if (refreshToken) old.refreshToken = String(refreshToken || '');
        if (machineId) old.machineId = String(machineId || '');
        if (uid) old.userId = uid;
        old.tokenRefreshedAt = Date.now();
        old.failStreak = 0;
        old.cooldownUntil = 0;
        // 今天已签成功时只换令牌，保留状态/文案/备注/积分等全部列不变
        if (!(old.lastOkDate === bjDay() && (old.lastState === 'checked' || old.lastState === 'already'))) {
          old.lastState = 'new';
          old.lastMsg = '重新授权，已更新令牌';
        }
        if (!(await putAccount(env, old))) return null;
        return old;
      });
      if (locked.busy) throw new Error('该账号正在签到，请稍后重试');
      if (!locked.value) throw new Error('该账号已被删除，请重新授权');
      return locked.value;
    }
  }

  const id = randomId(9);
  const fallback = (reg.key === 'intl' ? 'Qoder-Intl-' : 'Qoder-') + (uid ? uid.slice(-4) : id.slice(0, 4));
  const name =
    String(claims.nickname || claims.name || claims.email || email || '').trim().slice(0, 40) || fallback;

  const acct = {
    id,
    label: name,
    region: reg.key,
    accessToken: String(accessToken || ''),
    refreshToken: String(refreshToken || ''),
    userId: uid,
    machineId: String(machineId || ''),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '授权完成，尚未运行',
    totalCredit: 0,
    totalSigned: 0,
    cooldownUntil: 0,
  };

  // 绝不从环境变量或任何别处继承设备身份——否则删掉账号重新添加时会莫名其妙变成「已绑定」，
  // 你也没法确认这个账号到底有没有真的绑过。
  await putAccount(env, acct);
  return acct;
}

/** refreshToken 会轮换，换到的新令牌必须立刻回写 */
async function refreshAccount(acct) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) {
    const e = new Error('账号缺少 refreshToken，无法续期，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  const region = regionOf(acct.region);
  const r = await qoderFetch(region, EP.refresh, {
    method: 'POST',
    retries: 0,
    headers: { 'user-agent': 'qoder-local-proxy', 'content-type': 'application/json' },
    body: { refresh_token: rt },
  });
  if (r.status === 401 || r.status === 403) {
    const e = new Error('refreshToken 已失效，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  if (r.status >= 400) throw new Error('令牌续期失败（HTTP ' + r.status + '）');

  const d = (r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json) || {};
  const token = String(d.device_token || d.deviceToken || d.token || d.access_token || '').trim();
  if (!token) throw new Error('续期响应里没有新的 access token');

  acct.accessToken = token;
  const nr = String(d.refresh_token || d.refreshToken || '').trim();
  if (nr) acct.refreshToken = nr;
  acct.tokenRefreshedAt = Date.now();
  return token;
}

async function fetchCampaigns(at, acct, env, { risk = true, force = true, version } = {}) {
  const region = regionOf(acct.region);
  const url = EP.campaigns + (force ? '?forceRefresh=true' : '');
  // 三件套齐全才发；拿不到就退回「普通请求」——服务端此时只会给营销卡
  const extra = risk ? await riskHeaders(acct, env, { version }) : null;
  return qoderFetch(region, url, { headers: authHeaders(at, region, extra) });
}

async function claimCampaign(at, campaignId, acct, env) {
  const region = regionOf(acct.region);
  const headers = Object.assign(
    { 'content-type': 'application/json', origin: region.api },
    await riskHeaders(acct, env)
  );
  return qoderFetch(region, EP.campaigns + '/' + encodeURIComponent(campaignId) + '/claim', {
    method: 'POST',
    retries: 0,
    headers: authHeaders(at, region, headers),
    body: {},
  });
}

/** 活动列表有的版本包在 data 里，有的直接在顶层 */
function campaignRows(payload) {
  const rows = payload?.campaigns ?? payload?.data?.campaigns;
  return Array.isArray(rows) ? rows : [];
}

/**
 * 活动的「可领状态」在不同版本里枚举值不完全一样，别只认一个 CLAIMABLE。
 * 国内版常见 CLAIM_BENEFIT / CLAIMABLE，也见过 VIEW_DETAILS / CLAIMED。
 */
const isClaimable = (s) => /^(CLAIMABLE|UNCLAIMED|UN_CLAIMED|AVAILABLE|PENDING_CLAIM)$/i.test(String(s || ''));
const isClaimedStatus = (s) => /^(CLAIMED|ALREADY_CLAIMED|RECEIVED|GRANTED|DONE)$/i.test(String(s || ''));
/** 明确不可领的状态：未知枚举可以尝试，这些就不要浪费一次 claim */
const isDeadStatus = (s) => /^(EXPIRED|BLOCKED|UNAVAILABLE|SOLD_OUT|ENDED|INVALID|DISABLED)$/i.test(String(s || ''));
/** 营销/查看类活动不是签到权益，不能自动领取后记成“今日已签”。 */
const isMarketingAction = (t) => /^(VIEW_DETAILS|MARKETING|AD)$/i.test(String(t || ''));

/**
 * 是否值得提交领取：
 *   1. 营销卡永远不领；
 *   2. 明确已领/不可领的跳过；
 *   3. 枚举认识就按枚举判断；
 *   4. 枚举不认识时，只有明确的权益类动作才尝试——避免把 VIEW_DETAILS 之类的新枚举误领。
 */
function isClaimableRow(row) {
  if (!row || isMarketingAction(row.actionType)) return false;
  const st = row.claimStatus;
  if (isClaimedStatus(st) || isDeadStatus(st)) return false;
  if (isClaimable(st)) return true;
  return /^(CLAIM_BENEFIT|DAILY_CHECKIN|SIGN_IN)$/i.test(String(row.actionType || ''));
}

/**
 * 领取优先级：先领明确的「权益下发」，再领「查看详情」类任务，最后才是其它类型。
 * 未知类型只有在 claimStatus 明确可领时才进入候选（见 isClaimableRow）。
 */
const ACTION_PRIORITY = ['CLAIM_BENEFIT', 'DAILY_CHECKIN', 'SIGN_IN'];
const actionRank = (t) => {
  const s = String(t || '').toLowerCase();
  const i = ACTION_PRIORITY.findIndex((x) => x.toLowerCase() === s);
  return i < 0 ? ACTION_PRIORITY.length : i;
};

/** 一行活动压成一句话，用于诊断 */
function describeRow(row) {
  const type = String(row?.actionType ?? '空');
  const st = String(row?.claimStatus ?? '空');
  const title = String(row?.title || row?.name || row?.campaignName || row?.displayName || '').trim();
  const amt = Number(
    row?.benefit?.amount ?? row?.reward?.amount ?? row?.credits ?? row?.creditAmount ?? 0
  ) || 0;
  return type + ' / ' + st + (title ? '「' + title.slice(0, 12) + '」' : '') + (amt ? ' +' + amt : '');
}

/**
 * 把「为什么没领到」说清楚：一共几条、都是些什么活动。
 * 出问题时用户看到的就是这句话，不用去翻日志。
 */
function digestCampaigns(payload) {
  const rows = campaignRows(payload);
  if (!rows.length) {
    const keys = payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 6).join('/') : '非对象';
    const dataKeys = payload?.data && typeof payload.data === 'object'
      ? Object.keys(payload.data).slice(0, 6).join('/')
      : '';
    return '返回 0 条活动，顶层字段 ' + (keys || '空') + (dataKeys ? '，data 字段 ' + dataKeys : '');
  }
  const parts = [];
  for (const row of rows) {
    const k = describeRow(row);
    if (!parts.includes(k)) parts.push(k);
  }
  const text = '返回 ' + rows.length + ' 条：' + parts.slice(0, 4).join('，');
  return text.length > 150 ? text.slice(0, 148) + '…' : text;
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false, retried = false, deadline = 0 } = {}) {
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  const now = Date.now();
  const today = bjDay(now);
  const outOfTime = () => ({ id: acct.id, label: acct.label, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' });
  if (dl && now >= dl) return outOfTime();

  // 只有「我们真的领到了」才允许当天跳过后续轮次；
  // already（活动本来就是 CLAIMED）不算，因为官方可能在 10:00 后才补发新活动，得让它再查一次。
  if (!force && acct.lastOkDate === today && acct.lastState === 'checked') {
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成' };
  }
  if (!force && Number(acct.cooldownUntil || 0) > now) {
    return { id: acct.id, label: acct.label, state: 'cooldown', msg: '限流冷却中' };
  }

  let at = String(acct.accessToken || '');
  let rtBefore = String(acct.refreshToken || '');
  let list;
  try {
    if (!at) {
      rtBefore = String(acct.refreshToken || '');
      at = await refreshAccount(acct);
      // refreshToken 是一次性的：换到的新令牌必须立刻落盘，否则后面任何一步失败就把它烧掉了
      await putAccount(env, acct);
    }
    list = await fetchCampaigns(at, acct, env);
    if ((list.status === 401 || list.status === 403) && acct.refreshToken) {
      rtBefore = String(acct.refreshToken || '');
      at = await refreshAccount(acct);
      await putAccount(env, acct);
      list = await fetchCampaigns(at, acct, env);
    }
  } catch (e) {
    if (isRuntimeLimitError(e)) return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    // refreshToken 会被轮换：同时跑的定时任务 / 单账号重签可能已经把新令牌写回 KV，
    // 这时本轮的旧令牌必然失效。重读一次账号，只有令牌确实变了才重试，避免死循环。
    if (!retried) {
      const latest = await getAccount(env, acct.id).catch(() => null);
      if (latest && latest.refreshToken && latest.refreshToken !== rtBefore) {
        return signinOne(env, latest, { force, retried: true, deadline: dl });
      }
    }
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = friendlyError(e);
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  // 用局部变量判断这次的结果，别沿用上一次运行留下的 lastState
  let failed = '';
  if (list.status === 429) {
    acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    // 限流不是失败：不计 failStreak、不进失败率、通知不列失败
    failed = 'rate';
    acct.lastMsg = '请求过于频繁（HTTP 429），' + COOLDOWN_MIN + ' 分钟后重试';
  } else if (list.status === 401 || list.status === 403) {
    failed = 'token_dead';
    acct.lastMsg = '凭证已失效，请删掉这个账号重新添加';
  } else if (list.status !== 200) {
    failed = 'error';
    acct.lastMsg = '活动列表返回 HTTP ' + list.status;
  }

  if (failed) {
    acct.lastState = failed;
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: failed, msg: acct.lastMsg };
  }

  const rows = campaignRows(list.json);
  // 不按 actionType 硬过滤：只认 CLAIM_BENEFIT 会把其它类型整排跳过，连「已领」都判不出来。
  const benefitRows = rows.filter((row) =>
    /^(CLAIM_BENEFIT|DAILY_CHECKIN|SIGN_IN)$/i.test(String(row?.actionType || ''))
  );
  // 「今日已领」只认权益/签到行自身的 CLAIMED；营销卡已领不代表签到领到
  const claimed = benefitRows.some((row) => row && isClaimedStatus(row.claimStatus));
  const target = rows
    .filter(isClaimableRow)
    .sort((a, b) => actionRank(a.actionType) - actionRank(b.actionType))[0] || null;

  acct.lastRun = now;

  if (!target) {
    const digest = digestCampaigns(list.json);
    const region = regionOf(acct.region);
    // 国际版缺设备身份时，服务端 200 但只回营销卡——把原因直接写进状态里，别让人以为活动没下发。
    const missingId = region.key === 'intl' && !(await hasMachinePair(acct, env));
    const noId = missingId
      ? '；缺设备身份（QODER_MACHINE_TOKEN_INTL / QODER_MACHINE_TYPE_INTL，或在账号的「设备身份」里单独配置），国际版只发营销活动'
      : '';
    if (claimed) {
      acct.lastState = 'already';
      acct.lastOkDate = today;
      acct.lastMsg = '今日已领取（权益活动状态已是 CLAIMED）';
    } else if (benefitRows.length) {
      acct.lastState = 'wait';
      acct.lastMsg = '签到权益当前不可领取 · ' + digest + noId;
    } else {
      // 接口给了数据但没有可领项
      acct.lastState = 'wait';
      acct.lastMsg = '今日没有签到活动，只有营销活动 · ' + digest + noId;
    }
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  const campaignId = String(target.campaignId || target.campaignKey || target.key || target.id || '').trim();
  if (!campaignId) {
    acct.lastState = 'error';
    acct.lastMsg = '活动数据里没有 campaignId，无法领取';
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  // 领取是不可逆的写入：时间预算不足就留给下一轮，不发出注定被父调用放弃的 claim
  if (dl && Date.now() >= dl - 1500) return outOfTime();
  let claim;
  try {
    claim = await claimCampaign(at, campaignId, acct, env);
  } catch (e) {
    if (isRuntimeLimitError(e)) return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    acct.lastState = 'error';
    acct.lastMsg = '领取请求异常：' + e.message;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  // 列表查询通过、claim 时 accessToken 刚好过期或被提前吊销：用 refreshToken 换新令牌后重试一次，
  // 只有刷新接口本身返回 401/403（e.fatal）才判定 token_dead，不再误导用户删号重加。
  if ((claim.status === 401 || claim.status === 403) && acct.refreshToken) {
    const rtBeforeClaim = String(acct.refreshToken || '');
    try {
      at = await refreshAccount(acct);
      await putAccount(env, acct);
      claim = await claimCampaign(at, campaignId, acct, env);
    } catch (re) {
      if (isRuntimeLimitError(re)) return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      if (!retried) {
        const latest = await getAccount(env, acct.id).catch(() => null);
        if (latest && latest.refreshToken && latest.refreshToken !== rtBeforeClaim) {
          return signinOne(env, latest, { force, retried: true, deadline: dl });
        }
      }
      acct.lastState = re && re.fatal ? 'token_dead' : 'error';
      acct.lastMsg = re && re.fatal
        ? '领取失败，refreshToken 已失效，请重新添加账号'
        : '领取前刷新令牌失败：' + friendlyError(re);
      await putAccount(env, acct);
      return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
    }
  }

  // 领取响应可能像活动列表一样包一层 data，两种形状都认。
  const claimJson = claim.json && typeof claim.json === 'object' ? claim.json : null;
  const body = claimJson && claimJson.data && typeof claimJson.data === 'object'
    ? claimJson.data
    : claimJson;
  const already = claim.status === 409 || (body && (body.result === 'ALREADY_CLAIMED' || body.replayed === true));
  // 国际版按设备限额：同一台机器当天已被别的账号领过时，claim 返回 200 但 status=BLOCKED
  const failureCode = String(body?.failureCode || body?.failure_code || '').trim();
  const blocked = String(body?.status || '').toUpperCase() === 'BLOCKED'
    || /SAME_PERSON_ALREADY_CLAIMED/i.test(failureCode);

  if (already) {
    acct.lastState = 'already';
    acct.lastOkDate = today;
    acct.lastMsg = '今日已领取';
  } else if (blocked) {
    acct.lastState = 'blocked';
    acct.cooldownUntil = now + 6 * 3600e3;
    acct.lastMsg = '同一设备身份今日已有账号领取，本账号被服务端拦截'
      + (failureCode ? '（' + failureCode + '）' : '');
  } else if (!body) {
    acct.lastState = 'error';
    acct.lastMsg = '领取响应不是有效 JSON（HTTP ' + claim.status + '）';
  } else if (claim.status === 200 || claim.status === 201) {
    const pick = (o) => (o && typeof o === 'object' ? o : {});
    const b1 = pick(body.benefit).amount ?? pick(body.reward).amount ?? body.credits ?? body.creditAmount;
    const b2 = pick(target.benefit).amount ?? pick(target.reward).amount ?? target.credits ?? target.creditAmount;
    const rawAmount = b1 ?? b2;
    const numAmount = Number(rawAmount);
    // 上游没给额度时保持 null：别用 0 冒充「本次到账 0 credits」
    const amount = rawAmount == null || rawAmount === '' || !Number.isFinite(numAmount) ? null : numAmount;
    const typeTag = String(target.actionType || '') !== 'CLAIM_BENEFIT'
      ? '（' + String(target.actionType || '未知类型') + '）'
      : '';
    const status = String(body.status || '').toUpperCase();
    const confirmed = status === 'CLAIMED' || body.success === true || body.result === 'SUCCESS';
    if (!confirmed) {
      acct.lastState = 'pending';
      acct.lastMsg = '提交成功但上游未确认' + (status ? '（状态 ' + status + '）' : '（缺少 status）');
    } else {
      acct.lastState = 'checked';
      acct.lastOkDate = today;
      acct.cooldownUntil = 0;
      if (amount != null) {
        acct.lastCredit = amount;
        acct.totalCredit = Math.round((Number(acct.totalCredit || 0) + amount) * 100) / 100;
      }
      acct.totalSigned = Number(acct.totalSigned || 0) + 1;
      acct.lastMsg = (amount != null ? '领取成功 +' + amount + ' credits' : '领取成功（上游未返回到账额度）') + typeTag;
      acct._earnedThisRun = amount;
    }
  } else if (claim.status === 429) {
    acct.lastState = 'rate';
    acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    acct.lastMsg = '领取被限流（HTTP 429），稍后重试';
  } else if (claim.status === 401 || claim.status === 403) {
    // 同列表阶段：令牌可能刚被别处轮换过，重读后只有确实变了才整轮重跑
    if (!retried) {
      const latest = await getAccount(env, acct.id).catch(() => null);
      if (latest && latest.refreshToken && latest.refreshToken !== acct.refreshToken) {
        return signinOne(env, latest, { force, retried: true, deadline: dl });
      }
    }
    acct.lastState = 'token_dead';
    acct.lastMsg = '领取失败，凭证已失效，请重新添加账号';
  } else {
    acct.lastState = 'error';
    const why = [body.message, body.errorMessage, body.msg, body.result, body.code]
      .find((x) => typeof x === 'string' && x.trim()) || '';
    acct.lastMsg = '领取失败（HTTP ' + claim.status + '）' + why;
  }

  const earned = Object.hasOwn(acct, '_earnedThisRun') ? acct._earnedThisRun : null;
  delete acct._earnedThisRun;
  await putAccount(env, acct);
  return {
    id: acct.id,
    label: acct.label,
    state: acct.lastState,
    msg: acct.lastMsg,
    points: acct.lastState === 'checked' ? earned : 0,
    totalCredit: acct.totalCredit ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                            */
/* ------------------------------------------------------------------ */




/** 控制台保存设备身份：加密存 KV，优先于环境变量；带 accountId 时只给这一个账号用 */
async function handleMachineSave(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const regionKey = body.region == null || body.region === '' ? 'cn' : String(body.region);
  if (!Object.hasOwn(REGIONS, regionKey)) return json({ error: '不支持的地区' }, 400);
  const region = REGIONS[regionKey];
  const token = String(body.token || '').trim().slice(0, 4096);
  const type = String(body.type || '').trim().slice(0, 256);
  const code = String(body.code || '').trim().slice(0, 256);
  const id = String(body.id || '').trim().slice(0, 256);
  if (!token || !type) return json({ error: 'machineToken 与 machineType 必须同时填写' }, 400);

  const accountId = String(body.accountId || '').trim();
  if (accountId) {
    let error = '';
    const locked = await kit.withAccountLock(env, accountId, async (acct) => {
      if (!acct) { error = 'notfound'; return null; }
      const acctRegion = regionOf(acct.region).key;
      if (body.region != null && body.region !== '' && String(body.region) !== acctRegion) {
        error = 'region';
        return null;
      }
      acct.machine = { token, type, code, id, updatedAt: Date.now() };
      await putAccount(env, acct);
      return acct;
    });
    if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
    if (error === 'notfound') return json({ error: '账号不存在或已删除' }, 404);
    if (error === 'region') return json({ error: '设备身份地区与账号地区不一致' }, 400);
    return json({ ok: true, accountId, machine: { own: true, configured: true, source: 'account' } });
  }

  const box = await sealRecord(env, { token, type, code, id, updatedAt: Date.now() }, machineKey(region.key));
  await env.QODER_KV.put(machineKey(region.key), box);
  return json({ ok: true, region: region.key, machine: await machineStatus(env, region) });
}

/** 清除控制台保存的设备身份，回落到环境变量；带 accountId 时只清这个账号的 */
async function handleMachineClear(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const regionKey = body.region == null || body.region === '' ? 'cn' : String(body.region);
  if (!Object.hasOwn(REGIONS, regionKey)) return json({ error: '不支持的地区' }, 400);
  const region = REGIONS[regionKey];

  const accountId = String(body.accountId || '').trim();
  if (accountId) {
    let error = '';
    const locked = await kit.withAccountLock(env, accountId, async (acct) => {
      if (!acct) { error = 'notfound'; return null; }
      const acctRegion = regionOf(acct.region).key;
      if (body.region != null && body.region !== '' && String(body.region) !== acctRegion) {
        error = 'region';
        return null;
      }
      delete acct.machine;
      await putAccount(env, acct);
      return acct;
    });
    if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
    if (error === 'notfound') return json({ error: '账号不存在或已删除' }, 404);
    if (error === 'region') return json({ error: '设备身份地区与账号地区不一致' }, 400);
    return json({ ok: true, accountId });
  }

  await env.QODER_KV.delete('machine:' + region.key);
  return json({ ok: true, region: region.key, machine: await machineStatus(env, region) });
}

/**
 * 诊断：把某个账号此刻从活动接口拿到的原始返回吐出来，方便看「为什么没领到」。
 * 不返回任何令牌；不带 id 时取第一个账号。
 */
async function handleInspect(request, env) {
  const url = new URL(request.url);
  const id = String(url.searchParams.get('id') ?? '').trim();

  let acct = null;
  try {
    acct = id ? await getAccount(env, id) : null;
  } catch {
    return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
  }
  if (!acct && !id) {
    const first = (await listAccounts(env))[0];
    acct = first ? await getAccount(env, first.id) : null;
  }
  if (!acct) return json({ error: '没有可诊断的账号' }, 404);

  const region = regionOf(acct.region);
  let at = String(acct.accessToken || '');
  let r;
  try {
    if (!at) {
      const locked = await kit.withAccountLock(env, acct.id, async (fresh) => {
        if (!fresh) return null;
        const before = { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken };
        try {
          await refreshAccount(fresh);
          await putAccount(env, fresh);
          return fresh;
        } catch (e) {
          // 并发签到可能已经换过令牌：重读确认变了就采用，不再用旧 refreshToken 重试
          const newer = await kit.reloadIfRotated(env, fresh, before);
          if (newer && newer.accessToken) return newer;
          throw e;
        }
      });
      if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
      if (!locked.value) return json({ error: '账号不存在' }, 404);
      acct = locked.value;
      at = String(acct.accessToken || '');
    }
    r = await fetchCampaigns(at, acct, env);
    if ((r.status === 401 || r.status === 403) && acct.refreshToken) {
      const locked = await kit.withAccountLock(env, acct.id, async (fresh) => {
        if (!fresh) return null;
        const before = { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken };
        try {
          await refreshAccount(fresh);
          await putAccount(env, fresh);
          return fresh;
        } catch (e) {
          // 并发签到可能已经换过令牌：重读确认变了就采用，不再用旧 refreshToken 重试
          const newer = await kit.reloadIfRotated(env, fresh, before);
          if (newer && newer.accessToken) return newer;
          throw e;
        }
      });
      if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
      if (!locked.value) return json({ error: '账号不存在' }, 404);
      acct = locked.value;
      at = String(acct.accessToken || '');
      r = await fetchCampaigns(at, acct, env);
    }
  } catch (e) {
    return json({ label: acct.label, region: region.key, error: e.message }, 502);
  }

  const rows = campaignRows(r.json);

  // ?probe=1：同一账号、同一令牌，带/不带风控头各拉一次，直接对比服务端下发了几条活动。
  // 这是判断「活动列表是不是被客户端身份过滤了」最直接的证据。
  // ?version=0.4.8 可以用指定版本再拉一次，验证「服务端是不是按 cosy-version 门控活动」
  let versionProbe = null;
  const tryVer = String(url.searchParams.get('version') || '').trim();
  if (tryVer) {
    const x = await fetchCampaigns(at, acct, env, { risk: true, force: true, version: tryVer })
      .catch((e) => ({ status: 0, json: {}, text: String(e.message || e) }));
    versionProbe = {
      version: tryVer,
      httpStatus: x.status,
      count: campaignRows(x.json).length,
      digest: digestCampaigns(x.json),
    };
  }

  let variants = null;
  if (url.searchParams.get('probe') === '1') {
    const one = async (risk, force) => {
      const x = await fetchCampaigns(at, acct, env, { risk, force })
        .catch((e) => ({ status: 0, json: {}, text: String(e.message || e) }));
      return {
        risk,
        forceRefresh: force,
        httpStatus: x.status,
        count: campaignRows(x.json).length,
        digest: digestCampaigns(x.json),
      };
    };
    variants = [
      { risk: true, forceRefresh: true, httpStatus: r.status, count: rows.length, digest: digestCampaigns(r.json) },
      await one(false, true),
      await one(true, false),
    ];
  }

  const rh = await riskHeaders(acct, env);
  const sent = Object.keys(authHeaders(at, region, rh)).filter((k) => k !== 'authorization');
  const idf = await machineIdentityFor(acct, env);
  // 和签到判定同一口径：只有权益类活动是 CLAIMED 才算今日已领，营销卡不算
  const benefitRows = rows.filter((row) => /^(CLAIM_BENEFIT|DAILY_CHECKIN|SIGN_IN)$/i.test(String(row?.actionType || '')));
  const claimed = benefitRows.some((row) => isClaimedStatus(row.claimStatus));
  const hasBenefitRow = benefitRows.length > 0;
  return json({
    label: acct.label,
    region: region.key,
    api: region.api,
    httpStatus: r.status,
    count: rows.length,
    claimable: rows.filter(isClaimableRow).length,
    checkedToday: claimed && hasBenefitRow,
    digest: digestCampaigns(r.json),
    sentHeaders: sent,
    machineIdentity: {
      configured: !!(idf.token && idf.type),
      source: idf.source || 'none',
      token: !!idf.token,
      type: !!idf.type,
      code: !!idf.code,
      machineId: !!(idf.id || acct.machineId),
    },
    clientVersion: clientVersionOf(env, region),
    versionProbe,
    variants,
    willClaim: (() => {
      const t = rows
        .filter(isClaimableRow)
        .sort((a, b) => actionRank(a.actionType) - actionRank(b.actionType))[0];
      if (!t) return null;
      return {
        actionType: t.actionType ?? null,
        id: String(t.campaignId || t.campaignKey || t.key || t.id || '') || null,
        row: sanitizeInspect(t),
      };
    })(),
    campaigns: sanitizeInspect(rows),
    raw: sanitizeInspect(r.json),
  });
}

/* ------------------------------------------------------------------ */
/* 设备通行证：本机 UMID 三件套，配在环境变量里（见 machineIdentity）      */
/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

const __mod = {
  fetch: makeModuleFetch({
    routes: {
      'GET /api/list': handleList,
      'POST /api/login/start': handleLoginStart,
      'GET /api/login/poll': handleLoginPoll,
      'POST /api/remove': handleRemove,
      'POST /api/bulk-remove': handleBulkRemove,
      'POST /api/rename': handleRename,
      'POST /api/enable': handleEnable,
      'POST /api/machine': handleMachineSave,
      'POST /api/machine/clear': handleMachineClear,
      'GET /api/inspect': handleInspect,
      'POST /api/run': (request, env, url) => handleRun(request, env, url.searchParams.get('force') === '1'),
      'POST /api/run-one': handleRunOne,
      'POST /api/run-batch': handleRunBatch,
    },
  }),

  /** Cloudflare Cron Trigger 到点自动跑 */
};

return {
  fetch: __mod.fetch,
  // 备份导入用：走 kit 的 putAccount，metadata 与去重索引一起写，且不会复活已删除的账号
  importAccount: (env, acct, opts) => kit.importAccount(env, acct, opts),
  __test: { machineIdentityFor },
};
})();


/* ================================================================== */
/* 模块四：豆包 / 豆包工作 —— Cookie + campaign 查询 / 领取 */
/* ================================================================== */

const Doubao = (() => {
const BASE = 'https://www.doubao.com';
const EP = {
  launch: '/alice/user/launch',
  detail: '/alice/ug/campaign/v3/detail/',
  list: '/alice/ug/campaign/list/',
  claim: '/alice/ug/campaign/landing/checkin',
};
const V3_GROUP = 'pc_incentive_task_mvp_v3';
const CLIENT_VERSION = UPSTREAM_VERSIONS.doubao.client;
const RUNTIME_VERSION = UPSTREAM_VERSIONS.doubao.runtime;
const CHROMIUM_VERSION = UPSTREAM_VERSIONS.doubao.chromium;
const DOUBAO_AID = UPSTREAM_VERSIONS.doubao.aid;
const CHANNEL = UPSTREAM_VERSIONS.doubao.channel;
const VERSION_CODE = UPSTREAM_VERSIONS.doubao.versionCode;
// 桌面端活动页按 UA 里是否带 SamanthaDoubao 判定客户端环境；缺了可能被 UI 拦或风控
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
  CHROMIUM_VERSION + ' Safari/537.36 SamanthaDoubao/' + CLIENT_VERSION;
const COOLDOWN_MIN = 30;
const OFFICIAL_CODE = 710010702;   // 每日开放窗口未到 / 请求风控拒绝 / 旧请求缺参，统一视为可重试
const OFFICIAL_RETRY_MS = 10 * 60 * 1000; // 710010702 最少隔 10 分钟再试，避免反复提交消耗当天机会

/* ---------------- 加密 / 账号存储：委托共享管道 ---------------- */

const DOUBAO_INFO = 'doubao-signin/v1/account';

/* ---------------- 账号存储 / 批量执行 / 统计：委托共享管道 --------------- */

const kit = makePlatformKit({
  kv: (env) => env.DOUBAO_KV,
  masterKey: (env) => env.DOUBAO_MASTER_KEY,
  info: DOUBAO_INFO,
  selfPrefix: '/doubao',
  signin: (env, acct, opts) => signinOne(env, acct, opts),
  // 与 signinOne 的跳过条件保持一致
  skipFast: (acct) => {
    if (acct.lastOkDate !== bjDay(Date.now())) return null;
    if (!['checked', 'already'].includes(acct.lastState)) return null;
    return { id: acct.id, label: acct.label, kind: acct.kind, state: 'skipped', msg: '今日已完成' };
  },
  // Cookie 里的稳定会话 id；两个字段都建索引，查重时先查索引再回退全表
  indexOf: (a) => {
    const p = parseCookie(a.cookie).pairs;
    return [
      { kind: 'sid', value: p.sessionid },
      { kind: 'sid_ss', value: p.sessionid_ss },
    ];
  },
  fields: (a) => ({
    kind: a.kind || 'doubao',
    kindName: a.kind === 'work' ? '豆包工作' : '豆包',
    autoClaim: !!a.autoClaim,
    lastCredit: a.lastCredit ?? null,
    lastStreak: a.lastStreak ?? null,
    totalCredit: a.totalCredit ?? 0,
    // 活动接口偶尔会带余额字段；只有真的查到才写回，查不到保持 null
    credits: typeof a.credits === 'number' ? Math.round(a.credits * 100) / 100 : null,
  }),
});

const {
  listAccounts, getAccount, putAccount, publicAccount, findByIndex,
  handleList, handleRemove, handleBulkRemove, handleRename, handleEnable, handleRun, handleRunOne, handleRunBatch,
} = kit;

/* ---------------- Cookie ---------------- */

function parseCookie(raw) {
  let s = String(raw || '').trim();
  if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, '').trim();
  s = s.replace(/[\r\n]+/g, '; ');
  const pairs = {};
  for (const part of s.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !(k in pairs)) pairs[k] = v;
  }
  return { cookie: s, pairs };
}
const hasSession = (pairs) => !!(pairs.sessionid || pairs.sessionid_ss);

/* ---------------- HTTP ---------------- */

/**
 * 每个账号一套稳定的数字设备号。
 * 官方客户端 query 的 device_id / fp=verify_<device_id> 必须是数字；
 * 历史记录里可能存过 verify_ 前缀或自定义串，这类值直接忽略，按 sessionid 确定性派生，
 * 避免多个账号共用同一设备身份。
 */
function derivedDeviceId(acct) {
  const saved = String(acct.deviceId || '').trim();
  if (/^\d{8,21}$/.test(saved)) return saved;
  const pairs = parseCookie(acct.cookie).pairs;
  const seed = pairs.sessionid || pairs.sessionid_ss || String(acct.id || 'doubao-anon');
  const hex = md5Hex('doubao-device:' + seed);
  let digits = '';
  for (const ch of hex) {
    digits += String(parseInt(ch, 16) % 10);
    if (digits.length >= 16) break;
  }
  return digits.padStart(16, '0');
}

function queryParams(acct) {
  const deviceId = derivedDeviceId(acct);
  const p = new URLSearchParams({
    version_code: VERSION_CODE,
    language: 'zh',
    device_platform: 'web',
    doubao_device_platform: 'desktop',
    aid: DOUBAO_AID,
    real_aid: DOUBAO_AID,
    pkg_type: 'release_version',
    device_id: deviceId,
    // 版本号统一取当前常量：账号记录里的旧 clientVersion 只是历史残留，
    // 继续沿用会让升级后的 UPSTREAM_VERSIONS 对老账号永远不生效。
    pc_version: CLIENT_VERSION,
    doubao_pc_version: CLIENT_VERSION,
    region: 'CN',
    sys_region: 'CN',
    samantha_web: '1',
    web_platform: 'desktop',
    'use-olympus-account': '1',
    runtime: 'web',
    runtime_version: RUNTIME_VERSION,
    client_platform: 'pc_client',
    chromium_version: CHROMIUM_VERSION,
    channel: CHANNEL,
    fp: 'verify_' + deviceId,
  });
  if (acct.webId && /^\d{8,21}$/.test(String(acct.webId).trim())) p.set('web_id', String(acct.webId).trim());
  return p;
}

async function dbFetch(acct, path, body, { timeout = 12000, retries = 1 } = {}) {
  const url = new URL(BASE + path);
  url.search = queryParams(acct).toString();
  let lastErr = null;
  // 网络抖动/对端 5xx 多是临时性的，重试一次再判定失败，减少「偶发一次就被记成签到失败」
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          cookie: acct.cookie,
          origin: BASE,
          referer: BASE + '/chat/',
          'user-agent': acct.userAgent || UA,
          'agw-js-conv': 'str',
          'content-type': 'application/json',
          accept: 'application/json, text/plain, */*',
          'accept-language': 'zh-CN',
        },
        body: JSON.stringify(body || {}),
        signal: ctrl.signal,
      });
      const text = await readResponseTextBounded(res, 1024 * 1024);
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = {};
      }
      if (res.status < 500 || attempt >= retries) return { status: res.status, json, text, path };
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      lastErr = e;
      if (attempt >= retries) throw e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  throw lastErr || new Error('请求失败');
}

function bizInfo(r) {
  const code = Number(r.json?.code ?? r.json?.status_code ?? NaN);
  const detail = (r.json && (r.json.error_detail || r.json.error)) || {};
  const msg = String(
    (detail && (detail.message || detail.msg || detail.error_msg || detail.error_message)) ||
      r.json?.msg || r.json?.message || ''
  ).trim();
  const ok = r.status === 200 && (code === 0 || (code === 200 && String(r.path || '').startsWith('/alice/ug/')));
  const authDead = r.status === 401 || code === 710012001 || /not logged in/i.test(msg);
  const rate = r.status === 429 || code === 710022004;
  return { code, msg, ok, authDead, rate };
}

function failError(msg, state) {
  const e = new Error(msg);
  e.state = state;
  return e;
}

async function fetchLaunch(acct) {
  const r = await dbFetch(acct, EP.launch, {});
  const b = bizInfo(r);
  if (b.authDead) throw failError('Cookie 已失效，请重新登录豆包后更新', 'token_dead');
  if (b.rate) throw failError('豆包接口限流（429），稍后重试', 'rate');
  if (!b.ok) {
    throw failError('启动接口失败（HTTP ' + r.status + '）' + (b.msg ? ' · ' + b.msg : ''), 'error');
  }
  const group = String(r.json?.data?.ug_campaign_info?.campaign_group_code || '').trim();
  return { group, raw: r.json };
}

async function fetchDetail(acct, group) {
  const path = group === V3_GROUP ? EP.detail : EP.list;
  const r = await dbFetch(acct, path, { campaign_group_code: group });
  const b = bizInfo(r);
  if (b.authDead) throw failError('Cookie 已失效，请重新登录豆包后更新', 'token_dead');
  if (b.rate) throw failError('豆包接口限流（429），稍后重试', 'rate');
  if (!b.ok) {
    throw failError('活动详情失败（HTTP ' + r.status + '）' + (b.msg ? ' · ' + b.msg : ''), 'error');
  }
  return { json: r.json, group };
}

/* ---------------- 任务识别 ---------------- */

function collectTasks(value, group, out = [], depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const x of value) collectTasks(x, group, out, depth + 1);
    return out;
  }
  const cur = String(value.campaign_group_code || value.campaign_code || group || '').trim();
  for (const key of ['tasks', 'campaigns', 'milestones', 'items', 'list', 'activities']) {
    const rows = value[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const item = String(row.campaign_code || row.task_code || row.code || '').trim();
      if (!item) continue;
      const rowGroup = String(row.campaign_group_code || cur || group).trim();
      const info = row.daily_checkin;
      const taskKind = String(row.task_kind || '').trim();
      const isDailySignin = item === 'daily_signin' || taskKind === 'daily_signin';
      const hasDailyInfo = !!(info && typeof info === 'object' && typeof info.checked_in_today === 'boolean');
      // 2026-11 起部分返回只带 task_status 不带 daily_checkin；
      // 两种口径都认，避免把「能签」误判成「没有签到任务」。
      const daily = hasDailyInfo || (isDailySignin && row.task_status !== undefined && row.task_status !== null);
      const taskStatus = row.task_status !== undefined && row.task_status !== null ? Number(row.task_status) : null;
      const checked = daily && (hasDailyInfo ? info.checked_in_today === true : taskStatus === 3);
      const reward = hasDailyInfo && info.reward && typeof info.reward === 'object' ? info.reward : null;
      const summaries = Array.isArray(row.reward_summaries) ? row.reward_summaries[0] : null;
      const rawPoints = (reward && reward.reward_amount) ?? (summaries && summaries.reward_amount) ?? null;
      const nPoints = Number(rawPoints);
      // 缺字段是「不知道」，0 是「到账 0」，别混成一个数
      const points = rawPoints == null || rawPoints === '' || !Number.isFinite(nPoints) ? null : nPoints;
      const streak = daily ? Number((hasDailyInfo && info.continuous_days) ?? 0) || 0 : 0;
      const task = {
        key: item,
        group: rowGroup,
        title: String(row.title || row.name || item),
        daily,
        checked,
        points,
        streak,
      };
      if (!out.some((x) => x.key === task.key && x.group === task.group)) out.push(task);
    }
  }
  if (value.campaign_group && typeof value.campaign_group === 'object') {
    collectTasks(value.campaign_group, cur, out, depth + 1);
  }
  if (Array.isArray(value.campaign_groups)) {
    for (const child of value.campaign_groups) collectTasks(child, cur, out, depth + 1);
  }
  return out;
}

/**
 * 读取签到状态。
 * 豆包电脑版 2.36.x 的活动页直接调 `/alice/ug/campaign/v3/detail/`；
 * `/alice/user/launch` 在新版里经常返回空 group 或 710010702，不能作为唯一入口，
 * 否则会把正常账号误判成「没有活动」。这里先查 v3 详情，失败再回退 launch 发现活动组。
 */
async function probeAccount(acct) {
  let group = V3_GROUP;
  let detail = null;
  try {
    detail = await fetchDetail(acct, group);
  } catch (e) {
    if (e && (e.state === 'token_dead' || e.state === 'rate')) throw e;
    let launch = null;
    try {
      launch = await fetchLaunch(acct);
    } catch (le) {
      if (le && (le.state === 'token_dead' || le.state === 'rate')) throw le;
      throw e;
    }
    if (!launch.group || launch.group === V3_GROUP) throw e;
    group = launch.group;
    detail = await fetchDetail(acct, group);
  }
  const tasks = collectTasks(detail.json?.data || detail.json, group).filter((t) => t.daily);
  if (!tasks.length) {
    const raw = JSON.stringify(detail.json || {});
    const looksLikeCampaign = /campaign|task|milestone/i.test(raw);
    return {
      ok: false,
      state: 'inactive',
      msg: looksLikeCampaign
        ? '活动详情结构未识别：接口返回了 campaign 数据，但没有每日签到字段'
        : '当前账号没有每日签到任务（活动未投放，或飞书企业号不参与）',
      group,
      tasks,
    };
  }
  if (tasks.length > 1) {
    return {
      ok: false,
      state: 'wait',
      msg: '存在多个每日签到任务，已停止自动领取',
      group,
      tasks,
    };
  }
  const task = tasks[0];
  return {
    ok: true,
    state: task.checked ? 'already' : 'available',
    msg: task.checked
      ? '今日已签' + (task.streak ? '（连续 ' + task.streak + ' 天）' : '')
      : (task.points != null
          ? '今日可领取 +' + task.points + ' 额度'
          : '今日可领取（上游未返回到账额度）'),
    group,
    task,
    tasks,
  };
}

/* ---------------- 单账号流程 ---------------- */

async function signinOne(env, acct, { force = false, deadline = 0 } = {}) {
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  const now = Date.now();
  const today = bjDay(now);
  const base = { id: acct.id, label: acct.label, kind: acct.kind };
  // 本轮时间预算已到：不再启动新的上游调用，干净地留到下一轮
  if (dl && now >= dl) return { ...base, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' };

  if (!force && acct.lastOkDate === today && ['checked', 'already'].includes(acct.lastState)) {
    return { ...base, state: 'skipped', msg: '今日已完成' };
  }
  if (!force && Number(acct.cooldownUntil || 0) > now) {
    return { ...base, state: 'cooldown', msg: '限流冷却中' };
  }
  // 710010702 不再锁死整天：只做 10 分钟节流，窗口开放后还能重试
  if (!force && acct.lastState === 'official' && Number(acct.lastAttemptAt || 0) > 0
      && now - Number(acct.lastAttemptAt) < OFFICIAL_RETRY_MS) {
    return { ...base, state: 'official', msg: acct.lastMsg || '签到暂未开放（710010702），稍后重试' };
  }
  // 待确认 / 回执业务错误当天不再提交，避免重复领取把当天机会耗掉
  const burnGuard = acct.noClaimDate === today;

  let result;
  try {
    const probe = await probeAccount(acct);
    acct.lastRun = now;

    if (!probe.ok && probe.state === 'inactive') {
      acct.lastState = 'inactive';
      acct.lastMsg = probe.msg;
      result = { ...base, state: 'inactive', msg: probe.msg };
    } else if (!probe.ok && probe.state === 'wait') {
      acct.lastState = 'wait';
      acct.lastMsg = probe.msg;
      result = { ...base, state: 'wait', msg: probe.msg };
    } else if (probe.state === 'already') {
      acct.lastState = 'already';
      acct.lastOkDate = today;
      // 活动详情里的奖励额度不一定是实际到账；已有当天到账值时不要覆盖
      if (acct.lastCredit == null && probe.task.points != null) acct.lastCredit = probe.task.points;
      acct.lastStreak = probe.task.streak;
      acct.lastMsg = probe.msg;
      result = { ...base, state: 'already', msg: probe.msg };
    } else if (!acct.autoClaim) {
      acct.lastState = 'available';
      acct.lastCredit = probe.task.points;
      acct.lastStreak = probe.task.streak;
      acct.lastMsg = probe.msg + '；该账号未开启自动领取';
      result = { ...base, state: 'available', msg: acct.lastMsg };
    } else if (burnGuard) {
      // 保留当天第一次被熔断的真实原因，避免所有情况都显示「待开放」
      acct.lastState = acct.noClaimState || 'official';
      acct.lastMsg = acct.noClaimMsg || '今天已经提交过领取（或需要电脑版），为避免重复消耗当天机会，不再重试';
      result = { ...base, state: acct.lastState, msg: acct.lastMsg };
    } else {
      // 领取是消耗当天机会的写入：本轮预算不足就留给下一轮，不提交注定被放弃的 claim
      if (dl && Date.now() >= dl - 1500) {
        return { ...base, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' };
      }
      const claim = await dbFetch(acct, EP.claim, { scene: probe.task.group }, { retries: 0 });
      const cb = bizInfo(claim);
      const receipt = claim.json?.data && typeof claim.json.data === 'object' ? claim.json.data : {};
      const biz = receipt.biz_error && typeof receipt.biz_error === 'object' ? receipt.biz_error : null;
      const bizCode = biz ? Number(biz.code) : null;
      const bizMsg = biz ? String(biz.message || biz.msg || '') : '';

      if (cb.authDead) throw failError('Cookie 已失效，请重新登录豆包后更新', 'token_dead');
      if (cb.rate) throw failError('领取被限流（429），稍后重试', 'rate');

      if (cb.code === OFFICIAL_CODE || bizCode === OFFICIAL_CODE) {
        // 710010702 不能直接当成「需要客户端 / 今天没戏」：实测它可能是每日开放窗口未到、
        // 通用风控拒绝或请求参数未对齐。先回读详情确认是否已到账；未到账只做 10 分钟节流，
        // 不再锁死整天（否则 08:10 的定时任务会把一整天机会直接判没）。
        let landed = null;
        try {
          const again = await fetchDetail(acct, probe.task.group);
          const rows = collectTasks(again.json?.data || again.json, probe.task.group);
          const t = rows.find((x) => x.daily && x.key === probe.task.key);
          if (t && t.checked) landed = t;
        } catch {
          /* 回读失败按待重试处理 */
        }
        acct.lastAttemptAt = now;
        acct.noClaimDate = '';
        acct.noClaimState = '';
        acct.noClaimMsg = '';
        if (landed) {
          acct.lastState = 'already';
          acct.lastOkDate = today;
          acct.lastStreak = landed.streak;
          if (acct.lastCredit == null && landed.points != null) acct.lastCredit = landed.points;
          acct.lastMsg = '今日已签到' + (landed.streak ? '（连续 ' + landed.streak + ' 天）' : '');
          result = { ...base, state: 'already', msg: acct.lastMsg };
        } else {
          acct.lastState = 'official';
          acct.lastMsg = '签到暂未开放或请求被风控（710010702）：每日开放时间会漂移，稍后可再试';
          result = { ...base, state: 'official', msg: acct.lastMsg };
        }
      } else if (bizCode != null && bizCode !== 0) {
        acct.noClaimDate = today;
        acct.noClaimState = 'error';
        acct.noClaimMsg = '领取回执业务错误（' + bizCode + '）' + (bizMsg ? ' · ' + bizMsg : '');
        acct.lastState = 'error';
        acct.lastMsg = acct.noClaimMsg;
        result = { ...base, state: 'error', msg: acct.lastMsg };
      } else if (!cb.ok) {
        acct.lastState = 'error';
        acct.lastMsg = '领取失败（HTTP ' + claim.status + '）' + (cb.msg ? ' · ' + cb.msg : '');
        result = { ...base, state: 'error', msg: acct.lastMsg };
      } else if (receipt.checked_in === true && receipt.idempotent === true) {
        // 幂等命中：今天已经被其它端/前一次提交签过，不能重复累计到账额度
        const streak = Number(receipt.continuous_days) > 0 ? Number(receipt.continuous_days) : (probe.task.streak || 0);
        acct.lastState = 'already';
        acct.lastOkDate = today;
        acct.lastStreak = streak;
        acct.lastMsg = '今日已签到（幂等命中）' + (streak ? '（连续 ' + streak + ' 天）' : '');
        acct.noClaimDate = '';
        acct.noClaimState = '';
        acct.noClaimMsg = '';
        result = { ...base, state: 'already', msg: acct.lastMsg, points: 0 };
      } else if (receipt.checked_in === true) {
        // 回执只代表动作被接受，必须再用详情确认 checked_in_today；每次等待都受本轮剩余预算约束
        let confirmed = false;
        let confirmedTask = null;
        for (let i = 0; i < 3 && !confirmed; i++) {
          const waitMs = dl ? Math.max(0, Math.min(1000, dl - Date.now() - 500)) : 1000;
          if (waitMs < 200) break; // 预算不够再等一轮：按未确认处理（不重复领取，明天再查）
          await new Promise((r) => setTimeout(r, waitMs));
          try {
            const again = await fetchDetail(acct, probe.task.group);
            const rows = collectTasks(again.json?.data || again.json, probe.task.group);
            const t = rows.find((x) => x.daily && x.key === probe.task.key);
            if (t && t.checked) { confirmed = true; confirmedTask = t; }
          } catch {
            /* 回查失败就按待确认处理 */
          }
        }
        const rawAmount = receipt.reward_amount ?? probe.task.points;
        const numAmount = Number(rawAmount);
        const amount = rawAmount == null || rawAmount === '' || !Number.isFinite(numAmount) ? null : numAmount;
        if (confirmed) {
          const streak = confirmedTask && confirmedTask.streak ? confirmedTask.streak : probe.task.streak;
          acct.lastState = 'checked';
          acct.lastOkDate = today;
          acct.lastStreak = streak;
          if (amount != null) {
            acct.lastCredit = amount;
            acct.totalCredit = Number(acct.totalCredit || 0) + amount;
          }
          acct.totalSigned = Number(acct.totalSigned || 0) + 1;
          acct.lastMsg = (amount != null ? '领取成功 +' + amount + ' 额度' : '领取成功（上游未返回到账额度）')
            + (streak ? '（连续 ' + streak + ' 天）' : '');
          acct.noClaimDate = '';
          acct.noClaimState = '';
          acct.noClaimMsg = '';
          result = { ...base, state: 'checked', msg: acct.lastMsg, points: amount, totalCredit: acct.totalCredit };
        } else {
          acct.noClaimDate = today;
          acct.noClaimState = 'confirming';
          acct.noClaimMsg = '领取已提交，但活动详情未确认到账；已停止重试，明天再查';
          acct.lastState = 'confirming';
          acct.lastMsg = acct.noClaimMsg;
          result = { ...base, state: 'confirming', msg: acct.lastMsg };
        }
      } else {
        acct.noClaimDate = today;
        acct.noClaimState = 'confirming';
        acct.noClaimMsg = '领取回执未给出 checked_in，已停止重试；明天再查';
        acct.lastState = 'confirming';
        acct.lastMsg = acct.noClaimMsg;
        result = { ...base, state: 'confirming', msg: acct.lastMsg };
      }
    }
  } catch (e) {
    if (isRuntimeLimitError(e)) return { ...base, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    acct.lastRun = now;
    acct.lastState = e.state || 'error';
    acct.lastMsg = friendlyError(e);
    if (e.state === 'rate') acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    result = { ...base, state: acct.lastState, msg: acct.lastMsg };
  }

  await putAccount(env, acct);
  return result;
}

/* ---------------- 对外字段 ---------------- */


/* ---------------- 扫码登录：passport 协议（纯 HTTP） ---------------- */

const QR_BASE = BASE;
const QR_AID = '497858'; // 豆包 Web 端 aid；桌面客户端 aid=582478 裸调缺 ttwid/csrf 会拿不到会话
const QR_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const QR_CSRF = '/passport/safe/csrf_token/';
const QR_CODE = '/passport/web/get_qrcode/';
const QR_CHECK = '/passport/web/check_qrconnect/';
const QR_LOGIN_TTL = 300;
const QR_EXPIRE_MS = 240000;
const QR_STATUS = {
  new: 'waiting', '1': 'waiting', '0': 'waiting',
  scanning: 'scanned', scanned: 'scanned', '2': 'scanned', '5': 'scanned',
  confirmed: 'confirmed', success: 'confirmed', '3': 'confirmed', '6': 'confirmed',
  expired: 'expired', '4': 'expired', '7': 'expired',
  canceled: 'canceled', cancelled: 'canceled', '8': 'canceled',
};

function absorbSetCookies(headers, jar) {
  let list = [];
  if (typeof headers.getSetCookie === 'function') {
    list = headers.getSetCookie();
  } else {
    const raw = headers.get('set-cookie');
    if (raw) list = raw.split(/,(?=\s*[^;,=\s]+=)/);
  }
  for (const line of list) {
    const [pair] = String(line).split(';');
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (k) jar[k] = v;
  }
}

const jarHeader = (jar) => Object.entries(jar || {}).map(([k, v]) => k + '=' + v).join('; ');

async function qrFetch(url, jar, extraHeaders = {}) {
  const headers = {
    'user-agent': QR_UA,
    accept: 'application/json, text/plain, */*',
    referer: 'https://www.doubao.com/chat/login',
    origin: 'https://www.doubao.com',
    ...extraHeaders,
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.cookie = cookie;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: ctrl.signal });
    absorbSetCookies(res.headers, jar);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/** 校验扫码跳转目标：只允许官方 HTTPS 域名，防止 SSRF 与 Cookie/CSRF 外泄 */
function validateQrRedirectUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  if (u.port && u.port !== '443') return '';
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!smsIsPassportHost(host) && !QR_IMAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return '';
  return u.toString();
}

/** 手动跟随重定向，逐跳校验域名并收集 Set-Cookie（sessionid 常挂在中间跳） */
async function qrGet(url, jar, extraHeaders = {}, { follow = true, maxRedirects = 8 } = {}) {
  let cur = validateQrRedirectUrl(url);
  if (!cur) throw new Error('扫码请求目标域名不在白名单内');
  const visited = new Set();
  let res;
  let curHost = new URL(cur).hostname.toLowerCase();
  let hdrs = extraHeaders;
  for (let i = 0; i <= maxRedirects; i++) {
    if (visited.has(cur)) throw new Error('扫码跳转出现循环');
    visited.add(cur);
    res = await qrFetch(cur, jar, hdrs);
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : '';
    if (!follow || !loc) break;
    try { res.body?.cancel?.(); } catch {}
    const next = validateQrRedirectUrl(new URL(loc, cur).toString());
    if (!next) throw new Error('扫码跳转目标域名不在白名单内');
    const nextHost = new URL(next).hostname.toLowerCase();
    // 跨域跳转时剥离 CSRF 头，避免把敏感头带到其他子域
    if (nextHost !== curHost && hdrs && hdrs['x-tt-passport-csrf-token']) {
      hdrs = { ...hdrs };
      delete hdrs['x-tt-passport-csrf-token'];
    }
    cur = next;
    curHost = nextHost;
  }
  return res;
}

async function qrReadJson(res) {
  const text = await readResponseTextBounded(res, 512 * 1024);
  try {
    return { text, json: text ? JSON.parse(text) : null };
  } catch {
    return { text, json: null };
  }
}

async function handleQrStart(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const kind = body.kind === 'work' ? 'work' : 'doubao';
  const jar = {};
  try {
    // 1. 访问首页暖会话，拿到 ttwid 等基础 Cookie
    try {
      const home = await qrGet(QR_BASE + '/', jar, {}, { follow: true, maxRedirects: 5 });
      await home.arrayBuffer().catch(() => null);
    } catch { /* 首页失败仍尝试 csrf 端点 */ }
    // 2. 取 passport CSRF token
    let csrf = jar.passport_csrf_token || jar.passport_csrf_token_default || '';
    if (!csrf) {
      const r = await qrGet(QR_BASE + QR_CSRF + '?aid=' + QR_AID, jar, {}, { follow: true, maxRedirects: 3 });
      const parsed = await qrReadJson(r);
      csrf = String(parsed.json?.data?.passport_csrf_token || '');
      csrf = csrf || jar.passport_csrf_token || jar.passport_csrf_token_default || '';
    }
    if (!csrf) return json({ error: '获取豆包登录 CSRF 失败，请稍后重试' }, 502);

    // 3. 出码：next + aid=497858，必须带 csrf 头与全量 Cookie
    const qrRes = await qrGet(
      QR_BASE + QR_CODE + '?next=' + encodeURIComponent('https://www.doubao.com') + '&aid=' + QR_AID,
      jar,
      { 'x-tt-passport-csrf-token': csrf },
      { follow: true, maxRedirects: 3 },
    );
    const parsed = await qrReadJson(qrRes);
    const data = parsed.json?.data || {};
    const token = String(data.token || '');
    let image = String(data.base64_image || data.qrcode || data.qrcode_url || '');
    const errCode = data.error_code ?? parsed.json?.error_code ?? 0;
    if (!qrRes.ok || (errCode !== 0 && errCode !== '0') || !token) {
      const why = String(data.description || parsed.json?.message || ('HTTP ' + qrRes.status)).slice(0, 160);
      return json({ error: '获取豆包二维码失败：' + why }, 502);
    }
    try {
      image = await normalizeQrImage(image);
    } catch (e) {
      return json({ error: '获取豆包二维码图片失败：' + String((e && e.message) || e) }, 502);
    }
    const nonce = randomHex(16);
    const key = 'login:qr:' + nonce;
    const sess = {
      token,
      csrf,
      jar,
      kind,
      label: String(body.label || '').trim().slice(0, 40),
      autoClaim: body.autoClaim === true,
      expiresAt: Date.now() + QR_EXPIRE_MS,
      interval: 1500,
    };
    await env.DOUBAO_KV.put(key, await kit.sealRecord(env, sess, key), { expirationTtl: QR_LOGIN_TTL });
    return json({
      ok: true,
      nonce,
      qrImage: image,
      interval: 1500,
      expiresIn: Math.floor(QR_EXPIRE_MS / 1000),
      message: '请用手机「豆包」App 扫码并确认登录',
    });
  } catch (e) {
    return json({ error: e.message || String(e) }, 502);
  }
}

async function handleQrPoll(request, env) {
  const url = new URL(request.url);
  const nonce = String(url.searchParams.get('nonce') || '').trim();
  if (!nonce) return json({ error: '缺少 nonce' }, 400);
  const key = 'login:qr:' + nonce;
  const raw = await env.DOUBAO_KV.get(key);
  if (!raw) {
    const done = await env.DOUBAO_KV.get('login:qr:done:' + nonce);
    if (done) {
      try {
        const d = JSON.parse(done);
        return json({ status: 'ok', id: d.id, label: d.label, kind: d.kind, ...(d.account ? { account: d.account } : {}) });
      } catch { /* 快照损坏按过期处理 */ }
    }
    return json({ status: 'expired', error: '二维码会话已过期，请刷新二维码' });
  }
  let sess;
  try {
    sess = await kit.openRecord(env, raw, key);
  } catch {
    return json({ error: '二维码会话损坏，请刷新二维码' }, 400);
  }
  if (!sess || !sess.token) {
    await env.DOUBAO_KV.delete(key).catch(() => null);
    return json({ status: 'expired', error: '二维码会话不完整，请刷新二维码' });
  }
  if (Number(sess.expiresAt || 0) <= Date.now()) {
    await env.DOUBAO_KV.delete(key).catch(() => null);
    return json({ status: 'expired', error: '二维码已过期，请刷新二维码' });
  }
  const jar = sess.jar && typeof sess.jar === 'object' ? sess.jar : {};
  const jarBefore = JSON.stringify(jar);
  const headers = sess.csrf ? { 'x-tt-passport-csrf-token': sess.csrf } : {};
  let parsed;
  try {
    const checkRes = await qrGet(
      QR_BASE + QR_CHECK + '?next=' + encodeURIComponent('https://www.doubao.com') +
        '&token=' + encodeURIComponent(sess.token) + '&aid=' + QR_AID,
      jar,
      headers,
      { follow: true, maxRedirects: 3 },
    );
    parsed = await qrReadJson(checkRes);
  } catch (e) {
    return json({ status: 'waiting', message: '轮询状态失败：' + (e.message || String(e)) });
  }
  const data = parsed.json?.data || {};
  const stage = QR_STATUS[String(data.status ?? '').toLowerCase().trim()] || 'waiting';
  const remain = Math.max(60, Math.ceil((Number(sess.expiresAt) - Date.now()) / 1000));
  sess.jar = jar;
  const saveSession = async () => {
    const sealed = await kit.sealRecord(env, sess, key);
    return env.DOUBAO_KV.put(key, sealed, { expirationTtl: Math.min(QR_LOGIN_TTL, remain + 30) }).catch(() => null);
  };

  if (stage === 'waiting' || stage === 'scanned') {
    // 仅在 jar 有变化时写入 KV，避免扫码轮询无谓烧掉日写配额
    if (JSON.stringify(jar) !== jarBefore) await saveSession().catch(() => null);
    return json({ status: stage, message: stage === 'scanned' ? '已扫码，请在手机上确认登录' : '等待扫码' });
  }
  if (stage === 'expired' || stage === 'canceled') {
    await env.DOUBAO_KV.delete(key).catch(() => null);
    return json({ status: stage, error: stage === 'canceled' ? '登录已取消，请刷新二维码' : '二维码已过期，请刷新二维码' });
  }

  // confirmed：服务端下发 redirect_url，会话 Cookie 常在跳转链中间返回
  const redirect = String(data.redirect_url || data.next_url || '');
  if (redirect) {
    try {
      const rr = await qrGet(redirect, jar, {}, { follow: true, maxRedirects: 10 });
      await rr.arrayBuffer().catch(() => null);
    } catch { /* 即便跳转失败也检查已有 Cookie */ }
  }
  const cookie = jarHeader(jar);
  const pairs = parseCookie(cookie).pairs;
  if (!hasSession(pairs)) {
    await saveSession().catch(() => null);
    return json({ error: '登录确认未返回会话 Cookie，请刷新二维码重试' }, 400);
  }

  const addReq = new Request('https://internal.local/doubao/api/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: sess.label || '',
      kind: sess.kind === 'work' ? 'work' : 'doubao',
      autoClaim: sess.autoClaim === true,
      cookie,
    }),
  });
  let addRes;
  try {
    addRes = await handleAdd(addReq, env);
  } catch (e) {
    return json({ error: e.message || String(e) }, 502);
  }
  const addData = await addRes.json().catch(() => null);
  if (!addRes.ok || !addData || !addData.ok) {
    return json({ error: (addData && addData.error) || '登录成功但保存账号失败' }, addRes.status >= 400 ? addRes.status : 502);
  }
  const acct = addData.account;
  await env.DOUBAO_KV.put(
    'login:qr:done:' + nonce,
    JSON.stringify({ id: acct.id, label: acct.label, kind: acct.kind, account: acct }),
    { expirationTtl: QR_LOGIN_TTL },
  ).catch(() => null);
  await env.DOUBAO_KV.delete(key).catch(() => null);
  return json({ status: 'ok', id: acct.id, label: acct.label, kind: acct.kind, account: acct });
}

/* ---------------- 短信登录：passport 协议（纯 HTTP） ---------------- */

const SMS_ORIGIN = 'https://accounts.doubao.com';
const SMS_AID = QR_AID;
const SMS_APP_KEY = '2094abfcccefaeaffd24c622475fba10';
const SMS_TTL = 600; // 验证码登录会话 10 分钟

function xorMix(raw) {
  const bytes = _enc.encode(String(raw));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] ^ 0x05).toString(16).padStart(2, '0');
  return out;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', _enc.encode(String(text)));
  let out = '';
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, '0');
  return out;
}

/** 归一化手机号：11 位大陆手机号或带 +区号，返回 "+86 13800138000" 这种给 passport 的形态 */
function normalizeSmsMobile(raw) {
  const cleaned = String(raw || '').trim().replace(/[\s\-()\t]/g, '');
  if (cleaned.startsWith('+')) {
    const rest = cleaned.slice(1);
    if (!/^\d{6,18}$/.test(rest)) return '';
    if (rest.startsWith('86') && rest.length === 13) return '+86 ' + rest.slice(2);
    return '+' + rest;
  }
  if (/^1\d{10}$/.test(cleaned)) return '+86 ' + cleaned;
  return '';
}

function maskSmsMobile(mobile) {
  const digits = String(mobile || '').replace(/\D/g, '').slice(-11);
  if (digits.length < 7) return '';
  return digits.slice(0, 3) + '****' + digits.slice(-4);
}

function smsBaseQuery() {
  return [
    ['account_app_language', 'zh-CN'],
    ['account_sdk_source', 'web'],
    ['aid', SMS_AID],
    ['is_from_ttaccountsdk', '1'],
    ['language', 'zh'],
    ['passport_jssdk_type', 'lite'],
    ['passport_jssdk_version', '5.1.4'],
  ];
}

async function smsFetch(url, jar, { method = 'GET', headers = {}, body = null } = {}) {
  const h = {
    'user-agent': QR_UA,
    accept: 'application/json, text/javascript',
    origin: SMS_ORIGIN,
    referer: SMS_ORIGIN + '/',
    ...headers,
  };
  const cookie = jarHeader(jar);
  if (cookie) h.cookie = cookie;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { method, headers: h, body, redirect: 'manual', signal: ctrl.signal });
    absorbSetCookies(res.headers, jar);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function smsBootstrapCsrf(jar) {
  let csrf = jar.passport_csrf_token || jar.passport_csrf_token_default || '';
  if (csrf) return csrf;
  try {
    const res = await smsFetch(
      SMS_ORIGIN + QR_CSRF + '?aid=' + SMS_AID + '&account_sdk_source=web',
      jar,
      { headers: { accept: 'application/json, text/javascript' } },
    );
    const parsed = await qrReadJson(res);
    csrf = String(parsed.json?.data?.passport_csrf_token || '');
  } catch { /* 下面回退 Cookie */ }
  return csrf || jar.passport_csrf_token || jar.passport_csrf_token_default || '';
}

async function smsSignedRequest(pathname, bodyPairs, jar, csrf) {
  const query = smsBaseQuery().slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const body = bodyPairs.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const qStr = query.map(([k, v]) => k + '=' + v).join('&');
  const bStr = body.map(([k, v]) => k + '=' + v).join('&');
  const sign = await sha256Hex(qStr + '&' + bStr + '&app_key=' + SMS_APP_KEY);
  const qs = xorMix(query.map(([k]) => k).join(','));
  const fullQuery = query.concat([['qs', qs], ['sign', sign]]);
  const url = SMS_ORIGIN + pathname + '?' + new URLSearchParams(fullQuery).toString();
  return smsFetch(url, jar, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-tt-passport-csrf-token': csrf,
    },
    body: new URLSearchParams(body).toString(),
  });
}

function smsErrorInfo(data, rawText, fallback) {
  const errCode = data && data.error_code != null ? Number(data.error_code) : -1;
  const captcha = String((data && data.captcha) || '').trim();
  const raw = String(rawText || '');
  if ([1104, 1105, 1402, 4037, 4038].includes(errCode) || captcha || raw.includes('verify_decision')) {
    return { message: '触发豆包安全校验（风控/图形滑块），请改用扫码登录', code: 'SMS_RISK' };
  }
  if (errCode === 2156) return { message: '触发豆包零信任安全环境校验 (2156)，请改用扫码登录', code: 'SMS_RISK' };
  if (errCode === 2191) return { message: '当前账号要求强制扫码验证，请改用扫码登录', code: 'SMS_RISK' };
  if (errCode === 1454) return { message: '该手机号关联多个豆包子账号，暂不支持短信选号，请改用扫码登录', code: 'SMS_MULTI_ACCOUNT' };
  if (errCode === 7) return { message: '豆包短信登录请求过于频繁，请稍后再试', code: 'SMS_RATE' };
  if (errCode === 1203) return { message: '验证码错误或已过期，请检查后重试', code: 'SMS_CODE_INVALID' };
  if (errCode === 1003) return { message: '手机号格式错误，请检查后重试', code: 'SMS_BAD_MOBILE' };
  const desc = String((data && data.description) || fallback || '短信登录失败').trim();
  if (Number.isFinite(errCode) && errCode > 0) return { message: desc + ' (' + errCode + ')', code: 'SMS_UPSTREAM' };
  return { message: desc, code: 'SMS_UPSTREAM' };
}

function smsIsPassportHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'doubao.com' || h.endsWith('.doubao.com') ||
    h === 'bytedance.com' || h.endsWith('.bytedance.com') ||
    h === 'snssdk.com' || h.endsWith('.snssdk.com');
}

/** 短信登录成功后的 redirect_url 多跳跟随，逐跳收集会话 Cookie（sessionid 常挂在中间跳） */
async function followLoginRedirects(rawUrl, jar, maxHops = 6) {
  let cur = String(rawUrl || '').trim();
  for (let i = 0; i < maxHops && cur; i++) {
    let u;
    try { u = new URL(cur); } catch { break; }
    if (u.protocol !== 'https:' || !smsIsPassportHost(u.hostname)) break;
    let res;
    try {
      res = await smsFetch(u.toString(), jar, {
        headers: {
          accept: 'text/html,application/xhtml+xml,*/*',
          origin: BASE,
          referer: BASE + '/',
        },
      });
    } catch { break; }
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : '';
    await res.arrayBuffer().catch(() => null);
    if (!loc) break;
    try { cur = new URL(loc, u).toString(); } catch { break; }
  }
}

async function handleSmsSend(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const mobile = normalizeSmsMobile(body.mobile);
  if (!mobile) return json({ error: '请输入有效的手机号（11 位大陆手机号或带 + 区号）' }, 400);
  const cdKey = 'login:sms:cd:' + (await sha256Hex(mobile)).slice(0, 24);
  const cdRaw = await env.DOUBAO_KV.get(cdKey).catch(() => null);
  if (cdRaw) {
    const wait = Math.max(1, Math.ceil((Number(cdRaw) - Date.now()) / 1000));
    if (Number(cdRaw) > Date.now()) {
      return json({ error: '发送过于频繁，请 ' + wait + ' 秒后重试', retryAfter: wait, code: 'SMS_COOLDOWN' }, 429);
    }
  }
  const jar = {};
  try {
    const csrf = await smsBootstrapCsrf(jar);
    if (!csrf) return json({ error: '获取豆包登录 CSRF 失败，请稍后重试' }, 502);
    const res = await smsSignedRequest('/passport/web/send_code/', [
      ['fixed_mix_mode', '1'],
      ['is6Digits', '1'],
      ['mix_mode', '1'],
      ['mobile', xorMix(mobile)],
      ['type', xorMix('24')],
    ], jar, csrf);
    const parsed = await qrReadJson(res);
    const val = parsed.json || {};
    const data = val.data && typeof val.data === 'object' ? val.data : {};
    const msg = String(val.message || '');
    const errCode = data.error_code != null ? Number(data.error_code) : -1;
    if (!(msg.toLowerCase() === 'success' || errCode === 0)) {
      const mapped = smsErrorInfo(data, parsed.text, '发送验证码失败');
      return json({ error: mapped.message, code: mapped.code }, 400);
    }
    const retryRaw = Number(data.retry_time);
    const retryAfter = Number.isFinite(retryRaw) && retryRaw > 0
      ? Math.min(180, Math.max(30, Math.round(retryRaw)))
      : 60;
    const nonce = randomHex(16);
    const key = 'login:sms:' + nonce;
    const sess = {
      mobile,
      jar,
      csrf,
      kind: body.kind === 'work' ? 'work' : 'doubao',
      label: String(body.label || '').trim().slice(0, 40),
      autoClaim: body.autoClaim === true,
      createdAt: Date.now(),
    };
    await env.DOUBAO_KV.put(key, await kit.sealRecord(env, sess, key), { expirationTtl: SMS_TTL });
    await env.DOUBAO_KV.put(cdKey, String(Date.now() + retryAfter * 1000), { expirationTtl: Math.max(60, retryAfter) }).catch(() => null);
    return json({
      ok: true,
      nonce,
      retryAfter,
      mobileMasked: maskSmsMobile(mobile),
      expiresIn: SMS_TTL,
      message: '验证码已发送，请查收短信',
    });
  } catch (e) {
    return json({ error: '发送验证码失败：' + (e.message || String(e)) }, 502);
  }
}

async function handleSmsVerify(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const nonce = String(body.nonce || '').trim();
  const code = String(body.code || '').trim().replace(/\s+/g, '');
  if (!nonce) return json({ error: '缺少登录会话，请先发送验证码' }, 400);
  if (!/^\d{4,8}$/.test(code)) return json({ error: '请输入 4-8 位短信验证码' }, 400);
  const key = 'login:sms:' + nonce;
  const raw = await env.DOUBAO_KV.get(key);
  if (!raw) {
    return json({ error: '验证码会话已过期，请重新发送验证码', code: 'SMS_SESSION_EXPIRED' }, 400);
  }
  let sess;
  try {
    sess = await kit.openRecord(env, raw, key);
  } catch {
    return json({ error: '验证码会话损坏，请重新发送验证码' }, 400);
  }
  if (!sess || !sess.mobile) {
    await env.DOUBAO_KV.delete(key).catch(() => null);
    return json({ error: '验证码会话不完整，请重新发送验证码' }, 400);
  }
  const jar = sess.jar && typeof sess.jar === 'object' ? sess.jar : {};
  try {
    const csrf = sess.csrf || await smsBootstrapCsrf(jar);
    if (!csrf) return json({ error: '获取豆包登录 CSRF 失败，请重新发送验证码' }, 502);
    const res = await smsSignedRequest('/passport/web/sms_login/', [
      ['code', xorMix(code)],
      ['fixed_mix_mode', '1'],
      ['login_only', 'false'],
      ['mix_mode', '1'],
      ['mobile', xorMix(sess.mobile)],
    ], jar, csrf);
    const parsed = await qrReadJson(res);
    const val = parsed.json || {};
    const data = val.data && typeof val.data === 'object' ? val.data : {};
    const msg = String(val.message || '');
    const errCode = data.error_code != null ? Number(data.error_code) : -1;
    const remainTtl = Math.max(60, Math.ceil(((Number(sess.createdAt) || Date.now()) + SMS_TTL * 1000 - Date.now()) / 1000));
    if (!(msg.toLowerCase() === 'success' || errCode === 0)) {
      const attempts = (Number(sess.attempts) || 0) + 1;
      if (attempts >= 5) {
        await env.DOUBAO_KV.delete(key).catch(() => null);
        return json({ error: '验证码错误次数过多，请重新发送验证码', code: 'SMS_TOO_MANY_ATTEMPTS' }, 429);
      }
      await env.DOUBAO_KV.put(key, await kit.sealRecord(env, { ...sess, jar, attempts }, key), { expirationTtl: remainTtl }).catch(() => null);
      const mapped = smsErrorInfo(data, parsed.text, '短信验证码登录失败');
      return json({ error: mapped.message, code: mapped.code }, 400);
    }
    const redirect = String(data.redirect_url || data.next_url || '');
    if (redirect) await followLoginRedirects(redirect, jar);
    const cookie = jarHeader(jar);
    const pairs = parseCookie(cookie).pairs;
    if (!hasSession(pairs)) {
      await env.DOUBAO_KV.put(key, await kit.sealRecord(env, { ...sess, jar }, key), { expirationTtl: remainTtl }).catch(() => null);
      return json({ error: '短信验证通过，但未获取到豆包会话 Cookie，请重试或改用扫码登录' }, 502);
    }
    const addReq = new Request('https://internal.local/doubao/api/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        label: sess.label || '',
        kind: sess.kind === 'work' ? 'work' : 'doubao',
        autoClaim: sess.autoClaim === true,
        cookie,
      }),
    });
    const addRes = await handleAdd(addReq, env);
    const addData = await addRes.json().catch(() => null);
    if (!addRes.ok || !addData || !addData.ok) {
      return json(
        { error: (addData && addData.error) || '登录成功但保存账号失败' },
        addRes.status >= 400 ? addRes.status : 502,
      );
    }
    await env.DOUBAO_KV.delete(key).catch(() => null);
    const acct = addData.account;
    return json({ ok: true, id: acct.id, label: acct.label, kind: acct.kind, account: acct });
  } catch (e) {
    return json({ error: '验证码登录失败：' + (e.message || String(e)) }, 502);
  }
}

async function handleAdd(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  if (String(body.cookie || '').length > 8192) {
    return json({ error: 'Cookie 过长（上限 8KB）' }, 400);
  }
  const { cookie, pairs } = parseCookie(body.cookie);
  if (!hasSession(pairs)) {
    return json({ error: 'Cookie 里必须包含 sessionid 或 sessionid_ss' }, 400);
  }
  // 「查重 + 写入」放在同一把锁里：并发提交同一 Cookie 会各建一条记录，
  // 之后每天被签到两次、统计两次。
  const identity = pairs.sessionid || pairs.sessionid_ss || '';
  const locked = await withKvLock(env.DOUBAO_KV, 'add:' + hashHex(identity), () => handleAddInner(env, body, cookie, pairs), 60000);
  if (locked.busy) return json({ error: '正在添加同一个账号，请稍后重试' }, 409);
  return locked.value;
}

async function handleAddInner(env, body, cookie, pairs) {
  const kind = body.kind === 'work' ? 'work' : 'doubao';
  const label =
    String(body.label || '').trim().slice(0, 40) ||
    (kind === 'work' ? '豆包工作-' : '豆包-') + Math.random().toString(16).slice(2, 6);

  // 同一个登录态重复添加时更新旧记录，避免同一账号出现两条（会被重复签到/统计）。
  // 先按 sessionid / sessionid_ss 查去重索引（O(1)），命中后核对当前 Cookie 仍匹配；
  // 未命中或索引已过期再回退全表扫描（兼容没写索引的老记录）。
  let same = null;
  if (pairs.sessionid) {
    const hit = await findByIndex(env, 'sid', pairs.sessionid);
    if (hit && parseCookie(hit.cookie).pairs.sessionid === pairs.sessionid) same = hit;
  }
  if (!same && pairs.sessionid_ss) {
    const hit = await findByIndex(env, 'sid_ss', pairs.sessionid_ss);
    if (hit && parseCookie(hit.cookie).pairs.sessionid_ss === pairs.sessionid_ss) same = hit;
  }
  if (!same) {
    // 改成串行扫描 + 上限：原来 Promise.all 一次性并发解密全部账号，账号多时 CPU 爆表（PERF-04）。
    let scanned = 0;
    for (const meta of await listAccounts(env)) {
      if (scanned++ >= DEDUP_FALLBACK_LIMIT) break;
      const a = await getAccount(env, meta.id).catch(() => null);
      if (!a) continue;
      const p = parseCookie(a.cookie).pairs;
      if ((pairs.sessionid && p.sessionid === pairs.sessionid) ||
          (pairs.sessionid_ss && p.sessionid_ss === pairs.sessionid_ss)) {
        same = a;
        break;
      }
    }
  }
  if (same) {
    // 与签到共用账号锁：合并分支会写整条记录，不能在探测/写入期间覆盖并发签到或禁用状态。
    const locked = await kit.withAccountLock(env, same.id, async (fresh) => {
      if (!fresh) return { gone: true };
      // 先在一份副本上验证新 Cookie：校验失败（token_dead）不能覆盖掉原本有效的登录态，
      // 否则一次误粘贴就会让账号直接变成失效，旧 Cookie 还找不回来。
      const candidate = {
        ...fresh,
        cookie,
        deviceId: String(pairs.device_id || pairs.deviceId || fresh.deviceId || ''),
        webId: String(pairs.web_id || pairs.webId || fresh.webId || ''),
        fingerprint: String(pairs.fp || pairs.s_v_web_id || fresh.fingerprint || ''),
        noClaimDate: '',
        noClaimState: '',
        noClaimMsg: '',
        lastRun: Date.now(),
      };
      // 重复提交同一登录态时，本次显式提供的备注/类型/自动领取也要生效，
      // 否则用户改完设置再粘贴 Cookie 会以为保存了、实际还是旧值。
      const labelIn = String(body.label || '').trim().slice(0, 40);
      if (labelIn) candidate.label = labelIn;
      if (body.kind === 'work' || body.kind === 'doubao') candidate.kind = body.kind;
      if (body.autoClaim !== undefined) candidate.autoClaim = body.autoClaim === true;
      try {
        const p = await probeAccount(candidate);
        candidate.lastState = p.state;
        candidate.lastMsg = p.msg;
        if (p.state === 'already') candidate.lastOkDate = bjDay();
        if (p.task) {
          candidate.lastCredit = p.task.points;
          candidate.lastStreak = p.task.streak;
        }
      } catch (e) {
        if (e.state === 'token_dead') {
          // 不写回：保留旧 Cookie 与旧状态，只把错误告诉用户
          return { dead: true, error: friendlyError(e) };
        }
        candidate.lastState = e.state || 'error';
        candidate.lastMsg = friendlyError(e);
      }
      if (!(await putAccount(env, candidate))) return { gone: true };
      return { candidate };
    });
    if (locked.busy) return json({ error: '该账号正在签到，请稍后重试' }, 409);
    const out = locked.value || {};
    if (out.gone) return json({ error: '账号已被删除' }, 404);
    if (out.dead) return json({ error: '新的 Cookie 已失效，已保留原登录态：' + out.error, code: 'COOKIE_DEAD' }, 422);
    return json({ ok: true, account: publicAccount(out.candidate, Date.now(), bjDay()) });
  }

  const acct = {
    id: crypto.randomUUID(),
    label,
    kind,
    cookie,
    deviceId: String(pairs.device_id || pairs.deviceId || ''),
    webId: String(pairs.web_id || pairs.webId || ''),
    fingerprint: String(pairs.fp || pairs.s_v_web_id || ''),
    autoClaim: body.autoClaim === true,
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '已添加，尚未运行',
    totalCredit: 0,
    totalSigned: 0,
    cooldownUntil: 0,
    noClaimDate: '',
    noClaimState: '',
    noClaimMsg: '',
  };

  // 添加时先做一次只读探测：Cookie 失效直接拒绝；出口/活动问题只记录，不阻止保存
  try {
    const p = await probeAccount(acct);
    acct.lastState = p.state;
    acct.lastMsg = p.msg;
    acct.lastRun = Date.now();
    if (p.state === 'already') acct.lastOkDate = bjDay();
    if (p.task) {
      acct.lastCredit = p.task.points;
      acct.lastStreak = p.task.streak;
    }
  } catch (e) {
    if (e.state === 'token_dead') return json({ error: e.message, code: 'COOKIE_DEAD' }, 422);
    acct.lastState = e.state || 'error';
    acct.lastMsg = friendlyError(e);
    acct.lastRun = Date.now();
  }

  if (!(await putAccount(env, acct))) return json({ error: '账号已被删除，请重新添加' }, 409);
  return json({ ok: true, account: publicAccount(acct, Date.now(), bjDay()) });
}

async function handleCookie(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const id = String(body.id || '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  if (String(body.cookie || '').length > 8192) {
    return json({ error: 'Cookie 过长（上限 8KB）' }, 400);
  }
  const { cookie, pairs } = parseCookie(body.cookie);
  if (!hasSession(pairs)) return json({ error: 'Cookie 里必须包含 sessionid 或 sessionid_ss' }, 400);

  let deadMsg = '';
  const locked = await kit.withAccountLock(env, id, async (acct) => {
    if (!acct) return null;
    // 与重复添加一致：先在副本上探测新 Cookie，失效时不覆盖旧登录态
    const candidate = {
      ...acct,
      cookie,
      deviceId: String(pairs.device_id || pairs.deviceId || acct.deviceId || ''),
      webId: String(pairs.web_id || pairs.webId || acct.webId || ''),
      fingerprint: String(pairs.fp || pairs.s_v_web_id || acct.fingerprint || ''),
      noClaimDate: '',
      noClaimState: '',
      noClaimMsg: '',
      lastRun: Date.now(),
    };
    try {
      const p = await probeAccount(candidate);
      candidate.lastState = p.state;
      candidate.lastMsg = p.msg;
      if (p.state === 'already') candidate.lastOkDate = bjDay();
      if (p.task) {
        candidate.lastCredit = p.task.points;
        candidate.lastStreak = p.task.streak;
      }
    } catch (e) {
      if (e.state === 'token_dead') {
        // 不写回：保留旧 Cookie 与旧状态
        deadMsg = '新的 Cookie 已失效，已保留原登录态：' + friendlyError(e);
        return acct;
      }
      candidate.lastState = e.state || 'error';
      candidate.lastMsg = friendlyError(e);
    }
    await putAccount(env, candidate);
    return candidate;
  });
  if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
  if (!locked.value) return json({ error: '账号不存在' }, 404);
  if (deadMsg) return json({ error: deadMsg, code: 'COOKIE_DEAD' }, 422);
  return json({ ok: true, account: publicAccount(locked.value, Date.now(), bjDay()) });
}

async function handleMode(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const id = String(body.id || '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  if (typeof body.autoClaim !== 'boolean') return json({ error: '缺少 autoClaim（true/false）' }, 400);
  const autoClaim = body.autoClaim;
  const locked = await kit.withAccountLock(env, id, async (acct) => {
    if (!acct) return null;
    acct.autoClaim = autoClaim;
    await putAccount(env, acct);
    return acct;
  });
  if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
  if (!locked.value) return json({ error: '账号不存在' }, 404);
  return json({ ok: true, id, autoClaim: locked.value.autoClaim === true });
}


/* ---------------- 只读诊断 ---------------- */

/** 豆包活动接口没有统一的余额字段：只有数据里真的带了这个值才返回，否则保持「没查到」 */
function liveCredits(json) {
  const d = json && typeof json === 'object' && json.data && typeof json.data === 'object' ? json.data : json;
  if (!d || typeof d !== 'object') return null;
  for (const key of ['credits', 'total_credits', 'credit_balance', 'remain_credits', 'balance']) {
    const v = d[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

async function handleInspect(request, env) {
  const url = new URL(request.url);
  const id = String(url.searchParams.get('id') || '').trim();
  let acct = null;
  try {
    acct = id ? await getAccount(env, id) : null;
  } catch {
    return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
  }
  if (!acct && !id) {
    const first = (await listAccounts(env))[0];
    acct = first ? await getAccount(env, first.id) : null;
  }
  if (!acct) return json({ error: '没有可诊断的账号' }, 404);
  try {
    // launch 仅作为诊断信息，失败不影响 v3/detail 只读查询
    let launch = null;
    try {
      launch = await fetchLaunch(acct);
    } catch (e) {
      if (e && (e.state === 'token_dead' || e.state === 'rate')) throw e;
    }
    let group = launch?.group || V3_GROUP;
    let detail = null;
    try {
      detail = await fetchDetail(acct, group);
    } catch (e) {
      if (group !== V3_GROUP) {
        group = V3_GROUP;
        detail = await fetchDetail(acct, group);
      } else {
        throw e;
      }
    }
    const tasks = collectTasks(detail.json?.data || detail.json, group);
    const daily = tasks.filter((t) => t.daily);
    const out = {
      label: acct.label,
      kind: acct.kind,
      autoClaim: !!acct.autoClaim,
      group,
      dailyTasks: sanitizeInspect(daily),
      tasks: sanitizeInspect(tasks.slice(0, 12)),
      launch: launch ? sanitizeInspect(launch.raw) : null,
      detail: detail ? sanitizeInspect(detail.json) : null,
      fetchedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    };
    // 「实时查询」要给出这一次查到的结果，前端就不会继续显示存档里的旧值；
    // 查不到的（豆包没有余额接口）就不返回，让前端自己回退
    if (daily.length) out.checkedToday = daily.some((t) => t.checked);
    const bal = liveCredits(detail ? detail.json : launch.raw);
    if (bal != null) {
      out.credits = bal;
      // 查到余额就写回记录，列表的「余额」列刷新后仍能显示；锁内重读避免覆盖并发签到
      await kit.withAccountLock(env, acct.id, async (fresh) => {
        if (!fresh) return null;
        fresh.credits = bal;
        fresh.balanceAt = Date.now();
        await putAccount(env, fresh);
        return fresh;
      }).catch(() => null);
    }
    return json(out);
  } catch (e) {
    return json({ label: acct.label, kind: acct.kind, error: e.message, state: e.state || 'error' }, 502);
  }
}

/* ---------------- 模块入口 ---------------- */

const __mod = {
  fetch: makeModuleFetch({
    routes: {
      'GET /api/list': handleList,
      'POST /api/add': handleAdd,
      'POST /api/login/qr/start': handleQrStart,
      'GET /api/login/qr/poll': handleQrPoll,
      'POST /api/login/sms/send': handleSmsSend,
      'POST /api/login/sms/verify': handleSmsVerify,
      'POST /api/cookie': handleCookie,
      'POST /api/mode': handleMode,
      'POST /api/remove': handleRemove,
      'POST /api/bulk-remove': handleBulkRemove,
      'POST /api/rename': handleRename,
      'POST /api/enable': handleEnable,
      'GET /api/inspect': handleInspect,
      'POST /api/run': (request, env, url) => handleRun(request, env, url.searchParams.get('force') === '1'),
      'POST /api/run-one': handleRunOne,
      'POST /api/run-batch': handleRunBatch,
    },
  }),

};

return {
  fetch: __mod.fetch,
  // 备份导入用：走 kit 的 putAccount，metadata 与去重索引一起写，且不会复活已删除的账号
  importAccount: (env, acct, opts) => kit.importAccount(env, acct, opts),
};
})();


/* ================================================================== */
/* 模块五：MiniMax Code —— OAuth 设备码 / 令牌轮换 / 每日签到          */
/* ================================================================== */

/**
 * 协议参考公开实现（KaraBilly/auto-checkin、L0NE-6/MiniMax-Daily、
 * tars1230/minimax-daily-checkin、Minatoxiaohu/agent-auto-signin）：
 *   1. 官方 OAuth 设备码 + PKCE（client_id=mcode-public / scope=agent.default /
 *      audience=agent-backend），Worker 自己续期，不依赖本机 MiniMax Code 客户端；
 *   2. refreshToken 严格单次轮换，换到必须立刻保存；
 *   3. 签到接口 GET /minimax-cloud/api/v1/signin/status 与 POST .../signin/claim，
 *      需要固定查询串与 x-timestamp / x-signature / yy 三个 MD5 签名头；
 *      签名版被拒时退回精简请求（仅 Bearer + timezone_id）兜底。
 */
const MiniMax = (() => {
const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    account: 'https://account.minimax.cn',
    agents: ['https://agent.minimax.cn', 'https://agent.minimaxi.com'],
    lang: 'zh',
  },
  intl: {
    key: 'intl',
    name: '国际版',
    account: 'https://account.minimax.io',
    agents: ['https://agent.minimax.io'],
    lang: 'en',
  },
};

const regionOf = (key) => {
  const k = String(key == null ? '' : key).trim().toLowerCase();
  if (k === 'intl' || k === 'global' || k === 'io' || k === 'en') return REGIONS.intl;
  return REGIONS.cn;
};

const CLIENT_ID = 'mcode-public';
const SCOPE = 'agent.default';
const AUDIENCE = 'agent-backend';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const EP = {
  status: '/minimax-cloud/api/v1/signin/status',
  claim: '/minimax-cloud/api/v1/signin/claim',
};
const MM_INFO = 'minimax-signin/v1/account';
const LOGIN_TTL = 900;
const COOLDOWN_MIN = 30;
const REQUEST_TIMEOUT = 20000;
const DAY = { UPCOMING: 1, CLAIMABLE: 2, CLAIMED: 3, DISABLED: 4 };
const CLAIM = { CREDITED: 1, ALREADY: 2 };
const TIMEZONE = 'Asia/Shanghai';

const enc = _enc;
const dec = _dec;

const str = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function jwtClaims(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 3 || !parts[1]) return {};
  try {
    return JSON.parse(dec.decode(b64urlDecode(parts[1]))) || {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* 账号存储 / 列表 / 批量执行 / 统计：全部委托共享管道                   */
/* ------------------------------------------------------------------ */

function canSkipToday(acct, today = bjDay()) {
  return acct && acct.lastOkDate === today && acct.lastState !== 'error' && acct.lastState !== 'token_dead';
}

const kit = makePlatformKit({
  kv: (env) => env.MM_KV,
  masterKey: (env) => env.MM_MASTER_KEY,
  info: MM_INFO,
  selfPrefix: '/mm',
  signin: (env, acct, opts) => signinOne(env, acct, opts),
  skipFast: (acct) => {
    if (!canSkipToday(acct)) return null;
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成' };
  },
  // 只有能拿到稳定账号标识（subject）时才建索引；opaque token 场景不强行去重
  indexOf: (a) => {
    const uid = str(a.subject);
    return uid ? [{ kind: 'uid:' + regionOf(a.region).key, value: uid }] : [];
  },
  fields: (a) => {
    const reg = regionOf(a.region);
    const expMs = Number(a.expiresAtMs || 0);
    return {
      region: reg.key,
      regionName: reg.name,
      streak: a.streak ?? null,
      dayNo: a.dayNo ?? null,
      lastCredit: a.lastCredit ?? null,
      totalCredit: a.totalCredit ?? 0,
      // 前端按秒判断临期，这里把毫秒到期时间换算成秒
      tokenExpiresAt: expMs > 0 ? Math.floor(expMs / 1000) : 0,
    };
  },
});

const {
  sealRecord, openRecord, listAccounts, getAccount, putAccount, findByIndex,
  handleList, handleRemove, handleBulkRemove, handleRename, handleEnable, handleRun, handleRunOne, handleRunBatch,
} = kit;

const loginKey = (nonce) => `login:${nonce}`;

/* ------------------------------------------------------------------ */
/* OAuth 设备码 + PKCE                                                 */
/* ------------------------------------------------------------------ */

async function postForm(url, form) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: ctrl.signal,
    });
    const text = await readResponseTextBounded(res, 1024 * 1024);
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json: json && typeof json === 'object' ? json : {}, text };
  } finally {
    clearTimeout(timer);
  }
}

function parseTokenResponse(body, previousRefresh = '') {
  const accessToken = str(body && body.access_token);
  const refreshToken = str(body && body.refresh_token) || previousRefresh;
  const tokenType = str(body && body.token_type).toLowerCase();
  const rawExpires = num(body && body.expires_in) || 3600;
  const expiresIn = Math.min(365 * 86400, Math.max(60, rawExpires));
  const claims = jwtClaims(accessToken);
  const rawScope = (body && body.scope) || claims.scope || claims.scp;
  const scopes = Array.isArray(rawScope)
    ? rawScope.map(String)
    : (typeof rawScope === 'string' ? rawScope.split(/\s+/).filter(Boolean) : []);
  if (!accessToken || !refreshToken) throw new Error('令牌响应不完整：缺少 access_token 或 refresh_token');
  if (tokenType && tokenType !== 'bearer') throw new Error('令牌类型不是 Bearer');
  if (scopes.length && !scopes.includes(SCOPE)) throw new Error('授权范围缺少 ' + SCOPE);
  return {
    accessToken,
    refreshToken,
    expiresIn,
    expiresAtMs: Date.now() + expiresIn * 1000,
    subject: str(
      (body && (body.sub || body.user_id || body.account_id)) ||
      claims.sub || claims.account_id || claims.uid || ''
    ),
  };
}

async function sha256B64url(text) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return b64urlEncode(new Uint8Array(d));
}

async function requestDeviceCode(region) {
  const verifier = randomId(32);
  const challenge = await sha256B64url(verifier);
  const r = await postForm(region.account + '/oauth2/device/code', {
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const body = r.json || {};
  const deviceCode = str(body.device_code);
  const userCode = str(body.user_code);
  const authUrl = str(body.verification_uri_complete) || str(body.verification_uri) || str(body.verification_url);
  let validAuthUrl = false;
  try { validAuthUrl = !!authUrl && new URL(authUrl).protocol === 'https:'; } catch {}
  if (!r.ok || !deviceCode || !userCode || !validAuthUrl) {
    const why = str(body.error_description) || str(body.error) || (!validAuthUrl && authUrl ? '授权链接非 HTTPS' : 'HTTP ' + r.status);
    throw new Error('申请设备码失败：' + why);
  }
  return {
    verifier,
    deviceCode,
    userCode,
    authUrl,
    interval: Math.max(3, Math.min(30, num(body.interval) || 5)),
    expiresIn: Math.max(120, Math.min(LOGIN_TTL, num(body.expires_in) || 600)),
  };
}

async function refreshTokens(env, acct, region) {
  const refreshToken = str(acct.refreshToken);
  if (!refreshToken) {
    const err = new Error('账号缺少 refreshToken，请删除后重新授权');
    err.fatal = true;
    throw err;
  }
  const r = await postForm(region.account + '/oauth2/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
  });
  const error = str(r.json && r.json.error);
  if (!r.ok || error) {
    const detail = str(r.json && r.json.error_description);
    const err = new Error('刷新令牌失败：' + (detail || error || ('HTTP ' + r.status)));
    err.fatal = error === 'invalid_grant' || error === 'invalid_client' || error === 'unauthorized_client'
      || error === 'invalid_token' || r.status === 401 || r.status === 403;
    throw err;
  }
  let t;
  try {
    t = parseTokenResponse(r.json, refreshToken);
  } catch (e) {
    const err = new Error('刷新令牌响应异常：' + (e.message || e));
    err.fatal = false;
    throw err;
  }
  acct.accessToken = t.accessToken;
  acct.refreshToken = t.refreshToken;
  acct.expiresAtMs = t.expiresAtMs;
  if (t.subject) acct.subject = t.subject;
  acct.tokenRefreshedAt = Date.now();
  await putAccount(env, acct);
  return acct.accessToken;
}

function accessFresh(acct, now = Date.now()) {
  return !!str(acct.accessToken) && Number(acct.expiresAtMs || 0) - now > 120000;
}

/* ------------------------------------------------------------------ */
/* 签到接口：MD5 签名请求 + 精简请求兜底                                 */
/* ------------------------------------------------------------------ */

function buildSignedRequest(host, path, { method, token, subject, body, region, appVersion }) {
  const nowMs = Date.now();
  const url = new URL(host + path);
  const lang = region.lang || 'zh';
  url.search = new URLSearchParams({
    device_platform: 'web',
    biz_id: '3',
    app_id: '3001',
    version_code: '22201',
    is_desktop: '1',
    desktop_version: appVersion,
    unix: String(nowMs),
    timezone_offset: '28800',
    sys_language: lang,
    lang,
    device_id: '0',
    os_name: 'win32',
    browser_name: 'mcode',
    user_id: str(subject) || '0',
    client: 'mcode',
    timezone_id: TIMEZONE,
  }).toString();
  const raw = body == null ? '' : String(body);
  const forYy = body == null ? '{}' : String(body);
  const sec = Math.floor(nowMs / 1000);
  return {
    url,
    method,
    body: method === 'GET' ? undefined : raw,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'MiniMaxCode',
      Authorization: 'Bearer ' + token,
      yy: md5Hex(encodeURIComponent(url.pathname + url.search) + '_' + forYy + md5Hex(String(nowMs)) + 'ooui'),
      'x-timestamp': String(sec),
      'x-signature': md5Hex(String(sec) + 'I*7Cf%WZ#S&%1RlZJ&C2' + raw),
    },
  };
}

/** 精简请求：只带 Bearer 与 timezone_id（AutoCredit 验证可用），签名版失败时兜底 */
function buildPlainRequest(host, path, { method, token, body }) {
  const url = new URL(host + path);
  url.searchParams.set('timezone_id', TIMEZONE);
  const raw = body == null ? '' : String(body);
  return {
    url,
    method,
    body: method === 'GET' ? undefined : raw,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'MiniMaxCode',
      Authorization: 'Bearer ' + token,
    },
  };
}

async function sendRequest(req) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: ctrl.signal,
    });
    const text = await readResponseTextBounded(res, 1024 * 1024);
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json: json && typeof json === 'object' ? json : null, text };
  } finally {
    clearTimeout(timer);
  }
}

function classifyApiResponse(r) {
  if (r.status === 401 || r.status === 403) return { ok: false, auth: true, msg: 'HTTP ' + r.status };
  if (r.status === 429) return { ok: false, rate: true, msg: 'HTTP 429' };
  if (r.status >= 500) return { ok: false, serverError: true, msg: 'HTTP ' + r.status };
  if (r.status >= 400) return { ok: false, msg: 'HTTP ' + r.status };
  if (!r.json || typeof r.json !== 'object') return { ok: false, msg: '响应不是 JSON' };
  const base = r.json.base_resp || r.json.baseResp || {};
  const rawCode = base.status_code !== undefined ? base.status_code
    : (base.code !== undefined ? base.code : r.json.code);
  const code = rawCode === undefined || rawCode === null ? 0
    : (rawCode === '' || typeof rawCode === 'boolean' ? NaN : Number(rawCode));
  if (code !== 0) {
    const msg = str(base.status_msg || base.msg || r.json.msg || r.json.message) || ('code=' + code);
    const auth = code === 1022100011 || code === 401 || code === 403
      || /登录|授权|令牌|token|未登录|unauthor/i.test(msg);
    return { ok: false, auth, msg };
  }
  if (r.json.data === undefined || r.json.data === null) return { ok: false, msg: '响应缺少 data 字段' };
  return { ok: true, data: r.json.data };
}

async function minimaxApi(env, region, path, { method = 'GET', token, subject = '', body, deadline = 0 } = {}) {
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  const problems = [];
  let sawAuth = false;
  let sawRate = false;
  const appVersion = minimaxDesktopVersion(env);
  for (const host of region.agents) {
    // 本轮预算不足时不再换 host 重试（跨 host × signed/plain 最多 4 次请求，单次 status 最坏可跑 80s）
    if (dl && Date.now() >= dl - 1200) {
      problems.push('本轮时间预算已到，未继续尝试其它 host');
      break;
    }
    for (const mode of ['signed', 'plain']) {
      if (dl && Date.now() >= dl - 1200) {
        problems.push('本轮时间预算已到，未继续尝试其它模式');
        break;
      }
      let req;
      try {
        req = mode === 'signed'
          ? buildSignedRequest(host, path, { method, token, subject, body, region, appVersion })
          : buildPlainRequest(host, path, { method, token, body });
      } catch (e) {
        problems.push(mode + ': ' + (e.message || e));
        break;
      }
      let r;
      try {
        r = await sendRequest(req);
      } catch (e) {
        if (isRuntimeLimitError(e)) throw e; // invocation 级限制：换 host/换模式都没意义，立刻上抛
        problems.push(mode + ': 网络错误 ' + (e.message || e));
        break; // 网络层异常换 host 再试，plain 不会改善
      }
      const c = classifyApiResponse(r);
      if (c.ok) return c.data;
      problems.push(mode + ': ' + c.msg);
      if (c.auth) sawAuth = true;
      if (c.rate) sawRate = true;
      // 鉴权失败或限流换 plain 没意义；签名/参数类失败才用精简请求兜底
      if (c.auth || c.rate) break;
    }
    if (sawAuth || sawRate) break;
  }
  const err = new Error(problems.join('；') || '请求失败');
  err.auth = sawAuth;
  err.rate = sawRate && !sawAuth;
  throw err;
}

function streakOf(days) {
  const list = Array.isArray(days) ? days.filter(Boolean).slice().sort((a, b) => num(a.day_no) - num(b.day_no)) : [];
  const idx = list.findIndex((d) => d && d.is_today === true);
  if (idx < 0) return 0;
  const st = num(list[idx].status);
  let cursor = st === DAY.CLAIMED ? idx : st === DAY.CLAIMABLE ? idx - 1 : -1;
  let streak = 0;
  while (cursor >= 0 && num(list[cursor].status) === DAY.CLAIMED) {
    streak++;
    cursor--;
  }
  return streak;
}

function parsePanel(data) {
  if (!data || !Array.isArray(data.days)) throw new Error('签到状态响应缺少 days 字段');
  const days = data.days;
  const today = days.find((d) => d && d.is_today === true) || null;
  return { days, today, streak: streakOf(days) };
}

function panelPoints(item) {
  if (!item) return null;
  return num(item.points) + num(item.bonus_points);
}

function parseClaim(data) {
  if (!data || typeof data !== 'object') throw new Error('签到结果响应异常');
  return {
    result: num(data.claim_result),
    dayNo: num(data.day_no),
    points: num(data.points) + num(data.bonus_points),
    panelDays: data.panel && Array.isArray(data.panel.days) ? data.panel.days : null,
  };
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false, retried = false, deadline = 0 } = {}) {
  const dl = Number.isFinite(deadline) && deadline > 0 ? deadline : 0;
  const now = Date.now();
  const today = bjDay(now);
  const region = regionOf(acct.region);
  const base = { id: acct.id, label: acct.label };
  // 本轮时间预算已到：不再启动新的上游调用，干净地留到下一轮
  const outOfTime = () => ({ ...base, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' });
  if (dl && now >= dl) return outOfTime();

  if (!force && canSkipToday(acct, today)) {
    return { ...base, state: 'skipped', msg: '今日已完成' };
  }
  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.max(1, Math.ceil((Number(acct.cooldownUntil) - now) / 60000));
    return { ...base, state: 'rate', msg: '限流冷却中，约 ' + left + ' 分钟后重试' };
  }

  const usedRt = str(acct.refreshToken);
  if (!accessFresh(acct, now)) {
    try {
      await refreshTokens(env, acct, region);
    } catch (e) {
      if (isRuntimeLimitError(e)) return { ...base, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
      // 并发的另一次调用可能已经轮换过 refreshToken：重读确认后再试一次
      if (!retried) {
        const latest = await getAccount(env, acct.id).catch(() => null);
        if (latest && str(latest.refreshToken) && str(latest.refreshToken) !== usedRt) {
          return signinOne(env, latest, { force, retried: true, deadline: dl });
        }
      }
      acct.lastState = e.fatal ? 'token_dead' : 'error';
      acct.lastMsg = friendlyError(e);
      acct.lastRun = now;
      await putAccount(env, acct);
      return { ...base, state: acct.lastState, msg: acct.lastMsg };
    }
  }

  let refreshedAfterAuth = false;
  const call = async (path, method, body) => {
    for (;;) {
      try {
        return await minimaxApi(env, region, path, { method, token: acct.accessToken, subject: acct.subject, body, env, deadline: dl });
      } catch (e) {
        if (e && e.auth && !refreshedAfterAuth) {
          refreshedAfterAuth = true;
          // 刷新令牌后若已没时间，不再重发请求（新令牌已落盘，下一轮直接用）
          if (dl && Date.now() >= dl - 1500) throw e;
          await refreshTokens(env, acct, region);
          continue;
        }
        throw e;
      }
    }
  };

  const save = async (state, msg, extra) => {
    acct.lastState = state;
    acct.lastMsg = msg;
    acct.lastRun = Date.now();
    await putAccount(env, acct);
    return { ...base, state, msg, streak: acct.streak ?? null, ...(extra || {}) };
  };

  try {
    const panel = await call(EP.status, 'GET');
    const { today: item, streak } = parsePanel(panel);
    acct.streak = streak;
    if (!item) {
      acct.cooldownUntil = 0;
      return await save('wait', '签到面板里没有今天', { points: 0 });
    }
    acct.dayNo = item.day_no != null ? num(item.day_no) : acct.dayNo;
    const st = num(item.status);

    if (st === DAY.CLAIMED) {
      acct.lastOkDate = today;
      acct.cooldownUntil = 0;
      return await save('already', '今日已签到（第 ' + (acct.dayNo ?? '?') + ' 天）', { points: 0 });
    }
    if (st === DAY.UPCOMING) {
      acct.cooldownUntil = 0;
      return await save('wait', '今日签到尚未开放', { points: 0 });
    }
    if (st !== DAY.CLAIMABLE) {
      acct.cooldownUntil = 0;
      return await save('wait', '今日暂无可领取的签到奖励', { points: 0 });
    }

    // claim 是不可逆的写入：时间预算不足就留到下一轮，不让父调用放弃后分片还在后台扣次数
    if (dl && Date.now() >= dl - 1500) return outOfTime();
    const claimRaw = await call(EP.claim, 'POST', '{}');
    const claim = parseClaim(claimRaw);
    if (claim.panelDays) acct.streak = streakOf(claim.panelDays);
    if (claim.dayNo) acct.dayNo = claim.dayNo;

    if (claim.result === CLAIM.ALREADY) {
      acct.lastOkDate = today;
      acct.cooldownUntil = 0;
      return await save('already', '今日已签到（第 ' + (acct.dayNo ?? '?') + ' 天，已领过）', { points: 0 });
    }
    if (claim.result !== CLAIM.CREDITED) {
      throw new Error('签到返回未知结果 claim_result=' + claim.result);
    }

    acct.lastOkDate = today;
    acct.cooldownUntil = 0;
    acct.lastCredit = claim.points;
    acct.totalCredit = num(acct.totalCredit) + claim.points;
    acct.totalSigned = num(acct.totalSigned) + 1;
    return await save('checked', '签到成功，+' + claim.points + ' 积分（第 ' + (acct.dayNo ?? '?') + ' 天）', {
      points: claim.points,
      totalCredit: acct.totalCredit,
    });
  } catch (e) {
    if (isRuntimeLimitError(e)) return { ...base, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    const msg = friendlyError(e);
    if (e && e.fatal) return await save('token_dead', msg, { points: 0 });
    if (e && e.auth) return await save('token_dead', '登录态失效：' + msg, { points: 0 });
    if (e && e.rate) {
      acct.cooldownUntil = Date.now() + COOLDOWN_MIN * 60000;
      return await save('rate', '接口限流，冷却 ' + COOLDOWN_MIN + ' 分钟（' + msg + '）', { points: 0 });
    }
    return await save('error', msg, { points: 0 });
  }
}

/* ------------------------------------------------------------------ */
/* 授权与账号写入                                                       */
/* ------------------------------------------------------------------ */

async function handleLoginStart(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const rawRegion = body.region == null || body.region === '' ? 'cn' : String(body.region);
  if (!['cn', 'intl', 'global', 'io', 'en'].includes(rawRegion.trim().toLowerCase())) {
    return json({ error: '不支持的地区' }, 400);
  }
  const region = regionOf(rawRegion);

  let d;
  try {
    d = await requestDeviceCode(region);
  } catch (e) {
    return json({ error: e.message || String(e) }, 502);
  }

  const nonce = randomHex(16);
  const key = loginKey(nonce);
  const sess = {
    region: region.key,
    verifier: d.verifier,
    deviceCode: d.deviceCode,
    userCode: d.userCode,
    authUrl: d.authUrl,
    interval: d.interval,
    expiresAt: Date.now() + d.expiresIn * 1000,
    lastPoll: 0,
    at: Date.now(),
  };
  await env.MM_KV.put(key, await sealRecord(env, sess, key), { expirationTtl: d.expiresIn });
  return json({
    ok: true,
    nonce,
    region: region.key,
    regionName: region.name,
    authUrl: d.authUrl,
    userCode: d.userCode,
    expiresIn: d.expiresIn,
    interval: d.interval,
  });
}

async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const nonce = String(url.searchParams.get('nonce') ?? '').trim();
  if (!nonce) return json({ error: '缺少 nonce' }, 400);

  const key = loginKey(nonce);
  const raw = await env.MM_KV.get(key);
  if (!raw) {
    const done = await readLoginDoneSnapshot(env.MM_KV, nonce);
    if (done) return loginDoneResponse(done);
    return json({ status: 'expired', error: '授权会话已过期，请重新点「添加账号」' });
  }

  let sess;
  try {
    sess = await openRecord(env, raw, key);
  } catch {
    return json({ error: '授权会话损坏，请重新点「添加账号」' }, 400);
  }
  if (!sess || !sess.deviceCode || !sess.verifier) {
    await env.MM_KV.delete(key).catch(() => null);
    return json({ status: 'expired', error: '授权会话不完整，请重新点「添加账号」' });
  }
  if (Number(sess.expiresAt || 0) <= Date.now()) {
    await env.MM_KV.delete(key).catch(() => null);
    return json({ status: 'expired', error: '设备码已过期，请重新点「添加账号」' });
  }

  const intervalMs = Math.max(2000, (num(sess.interval) || 5) * 1000);
  if (Date.now() < Number(sess.lastPoll || 0) + intervalMs) {
    return json({ status: 'pending', interval: num(sess.interval) || 5 });
  }
  sess.lastPoll = Date.now();
  const remain = Math.max(60, Math.ceil((Number(sess.expiresAt) - Date.now()) / 1000));
  await env.MM_KV.put(key, await sealRecord(env, sess, key), { expirationTtl: remain }).catch(() => null);

  const region = regionOf(sess.region);
  let r;
  try {
    r = await postForm(region.account + '/oauth2/token', {
      grant_type: DEVICE_GRANT,
      device_code: sess.deviceCode,
      client_id: CLIENT_ID,
      code_verifier: sess.verifier,
    });
  } catch (e) {
    return json({ error: '授权轮询异常：' + (e.message || String(e)) }, 502);
  }

  const err = str(r.json && r.json.error).toLowerCase();
  const st = str(r.json && r.json.status).toLowerCase();
  if (err === 'authorization_pending' || err === 'pending' || st === 'pending') {
    return json({ status: 'pending', interval: num(sess.interval) || 5 });
  }
  if (err === 'slow_down' || st === 'slow_down') {
    sess.interval = Math.min(30, (num(sess.interval) || 5) + 3);
    await env.MM_KV.put(key, await sealRecord(env, sess, key), { expirationTtl: remain }).catch(() => null);
    return json({ status: 'pending', interval: sess.interval });
  }
  if (err === 'access_denied' || err === 'denied' || st === 'denied' || st === 'access_denied') {
    await env.MM_KV.delete(key).catch(() => null);
    return json({ error: '授权被拒绝' }, 400);
  }
  if (err === 'expired_token' || st === 'expired' || st === 'expired_token') {
    await env.MM_KV.delete(key).catch(() => null);
    return json({ status: 'expired', error: '设备码已过期，请重新点「添加账号」' });
  }
  if (!r.ok || err) {
    const why = str(r.json && r.json.error_description) || err || ('HTTP ' + r.status);
    return json({ error: '授权失败：' + why }, 502);
  }

  let tokens;
  try {
    tokens = parseTokenResponse(r.json, '');
  } catch (e) {
    return json({ error: '授权响应异常：' + (e.message || String(e)) }, 502);
  }

  let acct;
  try {
    acct = await persistAccount(env, { ...tokens, region: region.key });
  } catch (e) {
    return json({ error: e.message || String(e) }, 409);
  }
  const snapshot = kit.publicAccount(acct, Date.now(), bjDay());
  await saveLoginDoneSnapshot(env.MM_KV, nonce, acct, region.key, snapshot);
  await env.MM_KV.delete(key).catch(() => null);
  return json({
    status: 'ok',
    id: acct.id,
    label: acct.label,
    region: region.key,
    account: snapshot,
  });
}

async function persistAccount(env, args) {
  const identity = str(args.subject) || str(args.refreshToken) || str(args.accessToken);
  return withAddAccountLock(env.MM_KV, identity, () => persistAccountInner(env, args));
}

async function persistAccountInner(env, { accessToken, refreshToken, expiresAtMs, expiresIn = 3600, subject = '', region = 'cn' }) {
  const reg = regionOf(region);
  const claims = jwtClaims(accessToken);
  const uid = str(subject) || str(claims.sub) || str(claims.account_id) || str(claims.uid);
  const expMs = Number(expiresAtMs) || (Date.now() + Math.max(60, num(expiresIn) || 3600) * 1000);
  const id = randomId(9);

  let target = null;
  if (uid || refreshToken) {
    if (uid) {
      const hit = await findByIndex(env, 'uid:' + reg.key, uid);
      if (hit && regionOf(hit.region).key === reg.key && (str(hit.subject) || str(jwtClaims(hit.accessToken).sub)) === uid) {
        target = hit;
      }
    }
    if (!target) {
      let scanned = 0;
      for (const meta of await listAccounts(env)) {
        if (scanned++ >= DEDUP_FALLBACK_LIMIT) break;
        const old = await getAccount(env, meta.id).catch(() => null);
        if (!old || regionOf(old.region).key !== reg.key) continue;
        const oldUid = str(old.subject) || str(jwtClaims(old.accessToken).sub) || str(jwtClaims(old.accessToken).account_id);
        const sameUser = !!uid && oldUid === uid;
        const sameRt = !!refreshToken && old.refreshToken === refreshToken;
        if (sameUser || sameRt) {
          target = old;
          break;
        }
      }
    }
  }

  if (target) {
    // 与签到共用账号锁：重新授权写整条记录，不能覆盖并发签到刚轮换的令牌
    const locked = await kit.withAccountLock(env, target.id, async (fresh) => {
      if (!fresh) return null;
      fresh.accessToken = accessToken;
      fresh.refreshToken = refreshToken;
      fresh.expiresAtMs = expMs;
      if (uid) fresh.subject = uid;
      fresh.region = reg.key;
      fresh.tokenRefreshedAt = Date.now();
      fresh.failStreak = 0;
      fresh.cooldownUntil = 0;
      // 今天已签成功时只换令牌，保留状态/文案/备注/积分等全部列不变
      if (!(fresh.lastOkDate === bjDay() && (fresh.lastState === 'checked' || fresh.lastState === 'already'))) {
        fresh.lastState = 'new';
        fresh.lastMsg = '重新授权，已更新令牌';
      }
      await putAccount(env, fresh);
      return fresh;
    });
    if (locked.busy) throw new Error('该账号正在签到，请稍后重试');
    if (!locked.value) throw new Error('该账号已被删除，请重新添加');
    return locked.value;
  }

  const nameHint = str(claims.nickname) || str(claims.name) || str(claims.email) || '';
  const acct = {
    id,
    label: nameHint ? nameHint.slice(0, 40) : `${reg.key === 'intl' ? 'MiniMax-Intl' : 'MiniMax'}-${id.slice(0, 4)}`,
    region: reg.key,
    accessToken,
    refreshToken,
    expiresAtMs: expMs,
    subject: uid,
    totalCredit: 0,
    totalSigned: 0,
    createdAt: Date.now(),
    tokenRefreshedAt: Date.now(),
    lastState: 'new',
    lastMsg: '授权完成，尚未运行',
  };
  await putAccount(env, acct);
  return acct;
}

/* ------------------------------------------------------------------ */
/* 实时查询（只读）                                                     */
/* ------------------------------------------------------------------ */

async function handleInfo(request, env) {
  const url = new URL(request.url);
  const id = String(url.searchParams.get('id') ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  let acct;
  try {
    acct = await getAccount(env, id);
  } catch {
    return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
  }
  if (!acct) return json({ error: '账号不存在' }, 404);

  let locked;
  try {
    locked = await kit.withAccountLock(env, id, async (fresh) => {
      if (!fresh) return null;
      const now = Date.now();
      if (!accessFresh(fresh, now)) {
        const region = regionOf(fresh.region);
        const before = { accessToken: str(fresh.accessToken), refreshToken: str(fresh.refreshToken) };
        try {
          await refreshTokens(env, fresh, region);
        } catch (e) {
          const newer = await kit.reloadIfRotated(env, fresh, before);
          if (newer && accessFresh(newer)) return newer;
          throw e;
        }
      }
      return fresh;
    });
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 502);
  }
  if (locked.busy) return json({ ok: false, error: '账号正在处理，请稍后重试' }, 409);
  if (!locked.value) return json({ error: '账号不存在' }, 404);
  acct = locked.value;
  const region = regionOf(acct.region);

  try {
    const panel = await minimaxApi(env, region, EP.status, {
      method: 'GET',
      token: acct.accessToken,
      subject: acct.subject,
      env,
    });
    const { today: item, streak } = parsePanel(panel);
    const st = item ? num(item.status) : 0;
    const checkedToday = st === DAY.CLAIMED;
    const dayNo = item && item.day_no != null ? num(item.day_no) : null;
    const todayCredit = item && (st === DAY.CLAIMED || st === DAY.CLAIMABLE) ? panelPoints(item) : null;
    if (streak !== acct.streak || (dayNo != null && dayNo !== acct.dayNo)) {
      await kit.withAccountLock(env, id, async (fresh) => {
        if (!fresh) return null;
        fresh.streak = streak;
        if (dayNo != null) fresh.dayNo = dayNo;
        await putAccount(env, fresh);
        return fresh;
      }).catch(() => null);
    }
    return json({
      ok: true,
      id,
      label: acct.label,
      checkedToday,
      streak,
      dayNo,
      todayCredit,
      totalCredit: acct.totalCredit ?? 0,
      lastCredit: acct.lastCredit ?? null,
      raw: sanitizeInspect(panel),
      fetchedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    });
  } catch (e) {
    return json({ ok: false, error: e.message || String(e) }, 502);
  }
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const __mod = {
  fetch: makeModuleFetch({
    routes: {
      'GET /api/list': handleList,
      'POST /api/login/start': handleLoginStart,
      'GET /api/login/poll': handleLoginPoll,
      'POST /api/remove': handleRemove,
      'POST /api/bulk-remove': handleBulkRemove,
      'POST /api/rename': handleRename,
      'POST /api/enable': handleEnable,
      'GET /api/info': handleInfo,
      'POST /api/run': (request, env, url) => handleRun(request, env, url.searchParams.get('force') === '1'),
      'POST /api/run-one': handleRunOne,
      'POST /api/run-batch': handleRunBatch,
    },
  }),
};

return {
  fetch: __mod.fetch,
  // 备份导入用：走 kit 的 putAccount，metadata 与去重索引一起写，且不会复活已删除的账号
  importAccount: (env, acct, opts) => kit.importAccount(env, acct, opts),
};
})();


/* ================================================================== */
/* 模块六：外壳 —— 绑定适配 / 路由分发 / 控制台 */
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
    const msg = String((e && e.message) || e);
    // 大小写不敏感，并覆盖 429/限流措辞；同一个键每秒只能写一次，加随机抖动避免重试风暴
    if (/too many requests|rate.?limit|\b429\b|internal error/i.test(msg)) {
      await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 250)));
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

const ROOT_KV = Symbol('root_kv');
const SUBREQ_BUDGET = Symbol('subreq_budget');

/** 通用模块环境变量适配器：仅透传 ROOT_KV 符号作缓存隔离键，不暴露未加前缀的 KV */
function commonModuleEnv(env) {
  return {
    [ROOT_KV]: env.KV,
    ...(env[SUBREQ_BUDGET] ? { [SUBREQ_BUDGET]: env[SUBREQ_BUDGET] } : {}),
    MASTER_KEY_OLD: env.MASTER_KEY_OLD,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    INTERNAL_SECRET: env.INTERNAL_SECRET,
    // 与外壳保持同一套签名/预算配置：父调用用 SESSION_SECRET 签的内部令牌，
    // 模块也要能用它验签，否则只配 SESSION_SECRET 的部署分片自请求全部 401。
    SESSION_SECRET: env.SESSION_SECRET,
    RUN_BUDGET_MS: env.RUN_BUDGET_MS,
    JOB_STEP_BUDGET_MS: env.JOB_STEP_BUDGET_MS,
    RUN_BATCH_SIZE: env.RUN_BATCH_SIZE,
    RUN_BATCH_SIZE_BY_PLATFORM: env.RUN_BATCH_SIZE_BY_PLATFORM,
    RUN_PARENT_SUBREQ_BUDGET: env.RUN_PARENT_SUBREQ_BUDGET,
    LOG_LEVEL: env.LOG_LEVEL,
    METRICS: env.METRICS,
    SELF: env.SELF,
  };
}

function traeEnv(env) {
  return {
    TRAE_KV: kvFor(env, 'trae:'),
    TRAE_MASTER_KEY: env.MASTER_KEY,
    ...commonModuleEnv(env),
  };
}

function wbEnv(env) {
  return {
    WB_KV: kvFor(env, 'wb:'),
    WB_MASTER_KEY: env.MASTER_KEY,
    ...commonModuleEnv(env),
  };
}

function qoderEnv(env) {
  return {
    QODER_KV: kvFor(env, 'qoder:'),
    QODER_MASTER_KEY: env.MASTER_KEY,
    ...commonModuleEnv(env),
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
    ...commonModuleEnv(env),
  };
}

function mmEnv(env) {
  return {
    MM_KV: kvFor(env, 'mm:'),
    MM_MASTER_KEY: env.MASTER_KEY,
    ...commonModuleEnv(env),
    MINIMAX_DESKTOP_VERSION: env.MINIMAX_DESKTOP_VERSION,
  };
}

/* 安全响应头唯一来源：所有响应（JSON / HTML / 静态资源 / 图标 / 脚本 / 重定向）
   都经 securityHeaders() 合并基线，避免新增或调整策略时漏改某个构造点。 */
const SECURITY_BASELINE_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
});
const HTML_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; " +
    "style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  // same-origin-allow-popups：保留跨窗口隔离能力，同时允许扫码登录弹窗跨域导航后仍能被打开方引用/关闭
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});
function securityHeaders(extra) {
  return { ...SECURITY_BASELINE_HEADERS, ...(extra || {}) };
}
function redirectResponse(location, status = 302) {
  return new Response(null, { status, headers: securityHeaders({ Location: location }) });
}

function json(data, status = 200, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: securityHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders || {}),
    }),
  });
}

const MAX_BODY_BYTES = 1024 * 1024;

/** 读取请求体并解析 JSON：超限抛 413（可回显），格式错误返回 null（调用方按 400 处理） */
async function readBody(request, limit = MAX_BODY_BYTES) {
  const detail = await _readRawBounded(request, limit);
  if (detail.tooLarge) {
    const err = new Error('请求体过大（上限 ' + Math.max(1, Math.ceil(limit / 1024)) + 'KB）');
    err.status = 413;
    err.expose = true;
    throw err;
  }
  if (!detail.ok) return null;
  const raw = detail.text;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

/** 流式读取原始请求体：区分「超限」与「读取错误」，超限立刻取消上传流 */
async function _readRawBounded(request, limit = MAX_BODY_BYTES) {
  try {
    const stream = request.body;
    if (!stream || typeof stream.getReader !== 'function') {
      const raw = await request.text();
      if (_enc.encode(raw).byteLength > limit) return { ok: false, tooLarge: true };
      return { ok: true, text: raw };
    }
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
    return { ok: true, text: _dec.decode(buf) };
  } catch {
    return { ok: false };
  }
}

/** 流式读取原始请求体：超过 limit 立刻中止并返回 null（验签前先算摘要也走这里） */
async function readRawBounded(request, limit = MAX_BODY_BYTES) {
  const r = await _readRawBounded(request, limit);
  return r.ok ? r.text : null;
}

/* 控制台静态资源：CSS / JS 在源码层面就是独立常量，部署仍然是单文件；
   运行时只拼内容哈希版本号，不再用正则从 HTML 里抠。
   下发前做保守压缩（去注释/缩进/多余空白，保留换行与字符串、正则字面量），
   源码里的 PAGE_CSS/PAGE_JS 仍保持可读；首次请求时惰性计算并缓存。 */
function minifyCssSource(src) {
  const n = src.length;
  let out = '';
  let i = 0;
  let pendingSpace = false;
  const isWs = (c) => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f';
  const noSpace = (c) => c === '{' || c === '}' || c === ';' || c === ',';
  const trimEnd = () => {
    while (out.endsWith(' ')) out = out.slice(0, -1);
  };
  const flush = () => {
    if (!pendingSpace) return;
    pendingSpace = false;
    if (!out || out.endsWith(' ') || out.endsWith('\n') || /[{};,\n]$/.test(out)) return;
    out += ' ';
  };
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'") {
      flush();
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      pendingSpace = true;
      continue;
    }
    if (isWs(c)) {
      pendingSpace = true;
      i++;
      continue;
    }
    if (noSpace(c)) {
      pendingSpace = false;
      trimEnd();
      out += c;
      i++;
      continue;
    }
    flush();
    out += c;
    i++;
  }
  trimEnd();
  return out.replace(/^ +/, '');
}

function minifyJsSource(src) {
  const n = src.length;
  let out = '';
  let i = 0;
  let lineHasCode = false;
  let pendingSpace = false;
  let lastSig = '';
  const REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new',
    'else', 'do', 'yield', 'await', 'extends',
  ]);
  const isIdStart = (c) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_' || c === '$';
  const isIdPart = (c) => isIdStart(c) || (c >= '0' && c <= '9');
  const isDigit = (c) => c >= '0' && c <= '9';
  const trimTrail = () => {
    let end = out.length;
    while (end > 0 && (out[end - 1] === ' ' || out[end - 1] === '\t')) end--;
    if (end !== out.length) out = out.slice(0, end);
  };
  const flushSpace = () => {
    if (pendingSpace && out && !out.endsWith('\n') && !out.endsWith(' ')) out += ' ';
    pendingSpace = false;
  };
  const newline = () => {
    pendingSpace = false;
    if (!lineHasCode) return;
    trimTrail();
    if (out && !out.endsWith('\n')) out += '\n';
    lineHasCode = false;
  };
  while (i < n) {
    const c = src[i];
    if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      i++;
      newline();
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v') {
      if (!lineHasCode) { i++; continue; }
      pendingSpace = true;
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      pendingSpace = true;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      const hasNl = src.slice(i, stop).includes('\n') || src.slice(i, stop).includes('\r');
      i = stop;
      if (hasNl) newline();
      else pendingSpace = true;
      continue;
    }
    if (c === '"' || c === "'") {
      flushSpace();
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        if (src[j] === '\n' || src[j] === '\r') break;
        j++;
      }
      out += src.slice(i, j);
      lineHasCode = true;
      lastSig = 'value';
      i = j;
      continue;
    }
    if (c === '`') {
      // 页面脚本目前不含模板字符串；若以后出现，原样保留（含换行）以免破坏语义
      flushSpace();
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '`') { j++; break; }
        j++;
      }
      out += src.slice(i, j);
      lineHasCode = true;
      lastSig = 'value';
      i = j;
      continue;
    }
    if (c === '/') {
      if (lastSig === 'value') {
        flushSpace();
        out += '/';
        lineHasCode = true;
        lastSig = 'op';
        i++;
        continue;
      }
      flushSpace();
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const d = src[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '\n' || d === '\r') break;
        if (inClass) {
          if (d === ']') inClass = false;
        } else if (d === '[') {
          inClass = true;
        } else if (d === '/') {
          j++;
          break;
        }
        j++;
      }
      while (j < n && isIdStart(src[j])) j++;
      out += src.slice(i, j);
      lineHasCode = true;
      lastSig = 'value';
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      flushSpace();
      let j = i + 1;
      while (j < n && isIdPart(src[j])) j++;
      const word = src.slice(i, j);
      out += word;
      lineHasCode = true;
      lastSig = REGEX_PREFIX_KEYWORDS.has(word) ? 'op' : 'value';
      i = j;
      continue;
    }
    if (isDigit(c)) {
      flushSpace();
      let j = i + 1;
      while (j < n) {
        if (isIdPart(src[j]) || src[j] === '.') { j++; continue; }
        if ((src[j] === '+' || src[j] === '-') && (src[j - 1] === 'e' || src[j - 1] === 'E')) { j++; continue; }
        break;
      }
      out += src.slice(i, j);
      lineHasCode = true;
      lastSig = 'value';
      i = j;
      continue;
    }
    if ((c === '+' && src[i + 1] === '+') || (c === '-' && src[i + 1] === '-')) {
      flushSpace();
      out += c + c;
      lineHasCode = true;
      lastSig = 'value';
      i += 2;
      continue;
    }
    flushSpace();
    out += c;
    lineHasCode = true;
    lastSig = (c === ')' || c === ']') ? 'value' : 'op';
    i++;
  }
  trimTrail();
  return out.replace(/\n+$/, '') + '\n';
}

let _pageAssets = null;
function pageAssets() {
  if (_pageAssets) return _pageAssets;
  const css = minifyCssSource(PAGE_CSS);
  const js = minifyJsSource(PAGE_JS);
  const ver = hashHex(css + '\n' + js);
  const html = PAGE_HTML
    .replace('/app.css"', '/app.css?v=' + ver + '"')
    .replace('/app.js"', '/app.js?v=' + ver + '"');
  _pageAssets = { html, css, js, ver };
  return _pageAssets;
}

/* 页面 ETag 用内容哈希：改完前端自动失效，不用手工记着改版本号 */
let _pageEtag = '';
function pageEtag() {
  if (_pageEtag) return _pageEtag;
  _pageEtag = BUILD + '-' + hashHex(pageAssets().html);
  return _pageEtag;
}

const _assetEtags = new Map();
function assetResponse(body, type, request) {
  let etag = _assetEtags.get(type);
  if (!etag) {
    etag = '"' + hashHex(body) + '"';
    _assetEtags.set(type, etag);
  }
  if (request && request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers: securityHeaders({ ETag: etag }) });
  }
  return new Response(body, {
    headers: securityHeaders({
      'Content-Type': type,
      // 文件名带内容哈希，可以放心长缓存
      'Cache-Control': 'public, max-age=31536000, immutable',
      'ETag': etag,
    }),
  });
}

function htmlResponse(body, status = 200) {
  const headers = securityHeaders({
    ...HTML_SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'ETag': '"' + pageEtag() + '"',
  });
  return new Response(String(body), { status, headers });
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ''));
  const y = new TextEncoder().encode(String(b ?? ''));
  // 固定时间比较完整长度：长度本身不是秘密；避免旧实现对 >1024 字节直接判否。
  const max = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < max; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

/**
 * 自请求签名密钥：优先 INTERNAL_SECRET，其次 SESSION_SECRET，最后 ADMIN_TOKEN。
 * 用 ADMIN_TOKEN 兜底是为了让「没额外配 INTERNAL_SECRET」的部署也能走分片自请求；
 * 令牌仍然是 60 秒、绑定方法/路径的 HMAC，不再把任何口令明文发到网络上。
 */
function internalSecret(env) {
  return String((env && (env.INTERNAL_SECRET || env.SESSION_SECRET || env.ADMIN_TOKEN)) || '');
}

/**
 * 自请求令牌：不再把 INTERNAL_SECRET 明文发到网络上。
 * 令牌绑定「方法 + 路径 + 目标 origin + 请求体摘要 + 过期时间」，有效期短且不能跨路径/跨请求体复用；
 * 即使 WORKER_URL 配错、请求被转发到别处，泄露的也只是一枚很快失效的签名。
 */
/** 请求体摘要：把 body 绑进内部令牌签名，防止同一路径的令牌被换成别的参数重放 */
async function bodyDigest(text) {
  const buf = await crypto.subtle.digest('SHA-256', _enc.encode(String(text || '')));
  return b64urlEncode(new Uint8Array(buf)).slice(0, 32);
}

async function signSelfToken(env, method, path, bodyText = '', ttlMs = 60000, origin = '') {
  const key = await _internalKey(env);
  if (!key) return '';
  const exp = Date.now() + Math.max(5000, Math.min(Number(ttlMs) || 60000, 300000));
  // v2：把目标 origin 绑进签名，令牌被投递到别的域名后不能再拿回本部署重放
  const dest = String(origin || '').replace(/\/+$/, '');
  const msg = 'v2|' + exp + '|' + String(method).toUpperCase() + '|' + String(path) + '|' + dest + '|' + (await bodyDigest(bodyText));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, _enc.encode(msg)));
  return 'v2.' + exp + '.' + b64urlEncode(sig);
}

/** 内部令牌密钥：专用秘密直接用作 HMAC 密钥；回退到人类口令时用 PBKDF2 抬高离线爆破成本 */
async function _internalKey(env) {
  const secret = internalSecret(env);
  if (!secret) return null;
  const dedicated = String(env.INTERNAL_SECRET || env.SESSION_SECRET || '');
  const iter = kdfIterations(env);
  const cacheKey = dedicated ? 'd:' + secret : 'p:' + iter + ':' + secret;
  const cached = _internalKeyCache.get(cacheKey);
  if (cached) return cached;
  const key = dedicated
    ? await crypto.subtle.importKey('raw', _enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    : await pbkdf2HmacKey(secret, 'signin-internal-v1', ['sign', 'verify'], iter);
  if (_internalKeyCache.size > 8) _internalKeyCache.clear();
  _internalKeyCache.set(cacheKey, key);
  return key;
}

async function verifySelfToken(env, request) {
  const secret = internalSecret(env);
  if (!secret) return false;
  const raw = String(request.headers.get('X-Internal-Token') || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'v2') return false;
  const exp = Number(parts[1]);
  // 严格按 exp 判定，不再给 5 秒过期宽限：宽限只会放大截获令牌的重放窗口。
  if (!Number.isFinite(exp) || exp <= Date.now() || exp > Date.now() + 300000) return false;
  const url = new URL(request.url);
  // 验签前用流式读取并限长：clone().text() 会把整个 chunked body 读进内存再校验签名，
  // 未认证客户端可以用超大请求体把 isolate 内存撑高。
  const bodyText = await readRawBounded(request.clone(), MAX_BODY_BYTES);
  if (bodyText === null) return false;
  const msg = 'v2|' + parts[1] + '|' + String(request.method || 'GET').toUpperCase() + '|' + url.pathname + '|' + url.origin + '|' + (await bodyDigest(bodyText));
  const key = await _internalKey(env);
  if (!key) return false;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, _enc.encode(msg)));
  if (!safeEqual(b64urlEncode(sig), parts[2])) return false;
  // 防重放不再逐枚令牌写 KV：
  // - 令牌绑定方法 + 路径 + origin + 请求体摘要（含 ids / deadline 等本次参数），TTL 很短；
  // - 真正需要互斥的账号写入由账号锁保证（重放同一枚令牌会在锁上返回 busy，不会重复执行/重复扣费）；
  // - 去掉每片 1 次 self:used put，直接省掉每天数百次 KV 写（免费版 1000 put/天）。
  return true;
}

/* ---------------- 短期会话令牌 ---------------- */
const SESSION_TTL = 12 * 3600; // 12 小时
const _sessionKeyCache = new Map();
const _internalKeyCache = new Map();
/* 按设备存活检查的进程内缓存：15 秒窗口与全局吊销水位一致，避免每个管理请求都读一次 KV */
const _sessionDevCache = new WeakMap(); // env.KV -> Map<sid, {exp, at}>
const SESSION_DEV_CACHE_MS = 15000;
function sessionDevCacheOf(env) {
  if (!env || !env.KV) return null;
  let m = _sessionDevCache.get(env.KV);
  if (!m) {
    m = new Map();
    _sessionDevCache.set(env.KV, m);
  }
  return m;
}
function invalidateSessionDev(env, sid) {
  const m = env && env.KV ? _sessionDevCache.get(env.KV) : null;
  if (m) m.delete(String(sid || ''));
}

const KDF_ITER_DEFAULT = 100000;
/** 回退路径的 PBKDF2 迭代数：可用 KDF_ITERATIONS 调整（免费版 10ms CPU 下可降到 3 万），钳制在 1 万–20 万 */
function kdfIterations(env) {
  const raw = Number(env && env.KDF_ITERATIONS);
  if (!Number.isFinite(raw) || raw <= 0) return KDF_ITER_DEFAULT;
  return Math.min(Math.max(Math.floor(raw), 10000), 200000);
}

/** 把人类口令派生成 HMAC 密钥：PBKDF2 抬高离线爆破成本（每 isolate 只算一次） */
async function pbkdf2HmacKey(secret, salt, usage, iterations = KDF_ITER_DEFAULT) {
  const base = await crypto.subtle.importKey('raw', _enc.encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: _enc.encode(salt), iterations, hash: 'SHA-256' },
    base,
    256
  );
  return crypto.subtle.importKey('raw', new Uint8Array(bits), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

function authToken(request) {
  let secure = true;
  try { secure = new URL(request.url).protocol === 'https:'; } catch { /* 按生产环境处理 */ }
  return (
    request.headers.get('X-Admin-Token') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    cookieValue(request, secure ? '__Host-sid' : 'sid') ||
    ''
  );
}

/** 从 Cookie 头里取一个值（只取用得到的 sid，不引第三方解析库） */
function cookieValue(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

function sessionCookie(token, { maxAge = SESSION_TTL, secure = true, clear = false } = {}) {
  // HTTPS 下一律用 __Host- 前缀：禁止 Domain、必须 Secure 且 Path=/，
  // 子域无法覆盖这个 Cookie。本地 http 预览降级为 sid，否则浏览器会直接拒收。
  const name = secure ? '__Host-sid' : 'sid';
  const bits = [
    name + '=' + (clear ? '' : encodeURIComponent(token)),
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=' + (clear ? 0 : maxAge),
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

async function _sessionKey(env) {
  // 会话密钥绑定当前登录口令：换 ADMIN_TOKEN 或 SESSION_SECRET 都会让旧会话立即失效。
  // 只有 SESSION_SECRET 时把 ADMIN_TOKEN 一起绑定；只剩人类口令时用 PBKDF2 派生，
  // 避免拿到一枚 Cookie 就能离线快速枚举控制台密码。
  const sessionSecret = String(env.SESSION_SECRET || '');
  const adminToken = String(env.ADMIN_TOKEN || '');
  const masterKey = String(env.MASTER_KEY || '');
  const iter = kdfIterations(env);
  const material = sessionSecret
    ? 's1:' + sessionSecret + '\u0000' + adminToken
    : adminToken
      ? 'p1:' + iter + ':' + adminToken
      : masterKey
        ? 'm1:' + masterKey
        : '';
  if (!material) throw new Error('未配置 SESSION_SECRET / ADMIN_TOKEN / MASTER_KEY，无法签发或校验会话');
  const cached = _sessionKeyCache.get(material);
  if (cached) return cached;
  let key;
  if (material.startsWith('p1:')) {
    key = await pbkdf2HmacKey(adminToken, 'signin-session-v1', ['sign', 'verify'], iter);
  } else {
    const digest = await crypto.subtle.digest('SHA-256', _enc.encode(material));
    key = await crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  }
  if (_sessionKeyCache.size > 8) _sessionKeyCache.clear();
  _sessionKeyCache.set(material, key);
  return key;
}

async function signSession(env, ttlSec = SESSION_TTL, ua = '') {
  // 用毫秒时间戳，登出水位和同一秒内新签发的会话才能精确区分
  const iat = Date.now();
  const exp = iat + ttlSec * 1000;
  // sid：每个会话一个随机 ID，支持按设备单独吊销（FUNC-08）
  const sid = randomHex(8);
  const payload = b64urlEncode(_enc.encode(JSON.stringify({ v: 1, iat, exp, sid })));
  const key = await _sessionKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, _enc.encode(payload));
  // 登记到 KV：TTL 与会话一致，吊销时直接删掉这个键。
  // verifySession 要求这条记录存在，登记失败必须让登录失败（不能签发随后必然 401 的会话）。
  if (env.KV) {
    try {
      const meta = { iat, exp, ua: String(ua || '').slice(0, 120) };
      await env.KV.put('session:dev:' + sid, JSON.stringify(meta), {
        expirationTtl: ttlSec + 60,
        metadata: meta,
      });
      const cache = sessionDevCacheOf(env);
      if (cache) {
        if (cache.size > 512) cache.clear();
        cache.set(sid, { exp, at: Date.now() });
      }
    } catch (e) {
      const err = new Error('会话登记失败，请稍后重试');
      err.code = 'SESSION_REGISTER_FAILED';
      err.cause = e;
      throw err;
    }
  }
  return { token: payload + '.' + b64urlEncode(sig), exp, iat, sid };
}

/** 全局吊销水位：/api/logout 写入当前时间，早于它的会话全部失效。
    按 env.KV 命名空间隔离缓存 15 秒，正常请求不会每个都打 KV；吊销后最多 15 秒全边缘生效。 */
const _sessionFloors = new WeakMap();
async function sessionFloor(env) {
  if (!env.KV) return 0;
  const cached = _sessionFloors.get(env.KV);
  if (cached && Date.now() - cached.at < 15000) return cached.value;
  let v = 0;
  try {
    v = Number(await env.KV.get('session:floor')) || 0;
  } catch {
    // KV 读失败时 fail-closed：宁可让本次请求重新登录，也不让已吊销会话继续通过。
    // 不缓存失败值，KV 恢复后下一次请求即可继续。
    return Date.now();
  }
  _sessionFloors.set(env.KV, { at: Date.now(), value: v });
  return v;
}

async function revokeSessions(env) {
  const now = Date.now();
  // 先写 KV 成功再更新本 isolate 的水位：若 KV 写失败由调用方返回 5xx，
  // 不会让本实例误失效 15 秒而其它边缘仍保持登录。
  if (env.KV) {
    await env.KV.put('session:floor', String(now));
    _sessionFloors.set(env.KV, { at: now, value: now });
  }
  return now;
}

async function verifySession(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return false;
  try {
    // 拒绝 base64url 非规范编码（填充位被改写但解码字节相同的 token）
    if (b64urlEncode(b64urlDecode(parts[0])) !== parts[0]) return false;
    if (b64urlEncode(b64urlDecode(parts[1])) !== parts[1]) return false;
    const key = await _sessionKey(env);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecode(parts[1]), _enc.encode(parts[0]));
    if (!ok) return false;
    const data = JSON.parse(_dec.decode(b64urlDecode(parts[0])));
    if (Number(data.exp || 0) <= Date.now()) return false;
    const floor = await sessionFloor(env);
    if (Number(data.iat || 0) < floor) return false;
    // 按设备吊销：sid 不在 KV 里说明该会话已被单独踢掉；命中 15 秒进程内缓存时免读 KV
    if (data.sid && env.KV) {
      const cache = sessionDevCacheOf(env);
      const hit = cache && cache.get(String(data.sid));
      if (hit && hit.exp > Date.now() && Date.now() - hit.at < SESSION_DEV_CACHE_MS) {
        return true;
      }
      const alive = await env.KV.get('session:dev:' + data.sid).catch(() => null);
      if (alive === null) {
        if (cache) cache.delete(String(data.sid));
        return false;
      }
      if (cache) {
        if (cache.size > 512) cache.clear();
        cache.set(String(data.sid), { exp: Number(data.exp || 0), at: Date.now() });
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验管理员身份。
 *   allowPassword=true 只在 /api/ping、/api/login 上使用：其它接口不再接受 ADMIN_TOKEN 本身，
 *   避免密码泄露后可以直接调任意管理接口（也顺带让限流对所有入口生效）。
 *   INTERNAL_SECRET 仅用于模块间自请求。
 */
async function checkAdmin(request, env, { allowPassword = false, allowInternal = false } = {}) {
  const given = authToken(request);
  if (allowPassword && env.ADMIN_TOKEN && safeEqual(given, env.ADMIN_TOKEN)) {
    return { ok: true, via: 'password' };
  }
  // 内部自请求不再传 INTERNAL_SECRET 明文，只接受绑定方法/路径/短时效的 HMAC 令牌。
  if (allowInternal && (await verifySelfToken(env, request))) {
    return { ok: true, via: 'internal' };
  }
  if (given && (await verifySession(env, given))) return { ok: true, via: 'session' };
  return { ok: false };
}

const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_SEC = 600;
// 全局失败计数：分布式尝试能绕开单 IP 限制，但绕不开总数
const LOGIN_GLOBAL_MAX = 50;
const LOGIN_GLOBAL_WINDOW_SEC = 3600;

/** 把 IPv6 文本展开成 8 组（处理 '::' 压缩、%zone 与尾部内嵌 IPv4），解析失败返回 null */
function expandIpv6(s) {
  let text = String(s || '').trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text) return null;
  // 尾部内嵌 IPv4（::ffff:1.2.3.4 / 2001:db8::1.2.3.4）先换成两个 16 位组
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
    const v4 = text.slice(lastColon + 1).split('.');
    if (v4.length !== 4) return null;
    const nums = v4.map((x) => Number(x));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    text = text.slice(0, lastColon + 1) +
      ((nums[0] << 8) | nums[1]).toString(16) + ':' +
      ((nums[2] << 8) | nums[3]).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    if (left.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return left.map((g) => parseInt(g, 16).toString(16));
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  const all = [...left, ...Array(missing).fill('0'), ...right];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16).toString(16));
}

/** 限流按 IP 聚合：IPv6 收拢到 /64（规范化去前导零，IPv4 映射地址还原为 IPv4），避免轮换后缀或前导零绕过 */
function rateLimitIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return '';
  if (!s.includes(':')) return s;
  const groups = expandIpv6(s);
  // 解析失败时按原值兜底，避免把不同来源错误合并到同一个键
  if (!groups) return s.toLowerCase() + '::/64';
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return s.toLowerCase() + '::/64';
  const norm = groups.map((g) => parseInt(g, 16).toString(16));
  // ::ffff:a.b.c.d（IPv4-mapped IPv6）还原成 IPv4，避免所有映射地址共用 0:0:0:0::/64 桶
  if (norm[0] === '0' && norm[1] === '0' && norm[2] === '0' && norm[3] === '0' && norm[4] === '0' && norm[5] === 'ffff') {
    const n1 = parseInt(norm[6], 16);
    const n2 = parseInt(norm[7], 16);
    return `${(n1 >> 8) & 255}.${n1 & 255}.${(n2 >> 8) & 255}.${n2 & 255}`;
  }
  return norm.slice(0, 4).join(':') + '::/64';
}

async function checkLoginRate(env, ip) {
  if (!env.KV || !ip) return { blocked: false };
  const key = `ratelimit:login:${rateLimitIp(ip)}`;
  try {
    const raw = await env.KV.get(key);
    if (!raw) return { blocked: false };
    const data = JSON.parse(raw);
    if (data.lockedUntil && data.lockedUntil > Date.now()) {
      return { blocked: true, retryAfter: Math.ceil((data.lockedUntil - Date.now()) / 1000) };
    }
    // 锁定已过期：把残留的 count 清掉，否则下一次输错会立刻重新锁定 10 分钟
    if (data.lockedUntil) await env.KV.delete(key);
    return { blocked: false };
  } catch {
    return { blocked: false };
  }
}

/**
 * 边缘限流（可选）：配置了 Cloudflare Rate Limiting 绑定时，
 * 由平台在边缘按 IP 计数，补上 KV 跨边缘最终一致导致的绕过窗口。
 * 没配或调用失败时保持 KV 限流，不影响登录。
 */
async function edgeLoginLimit(env, ip) {
  const limiter = env && env.LOGIN_LIMITER;
  if (!ip || !limiter || typeof limiter.limit !== 'function') return { blocked: false, available: false };
  try {
    const r = await limiter.limit({ key: 'login:' + rateLimitIp(ip) });
    return { blocked: !!(r && r.success === false), available: true };
  } catch {
    return { blocked: false, available: false };
  }
}

async function recordLoginFailure(env, ip) {
  if (!env.KV || !ip) return { ipLocked: false, globalAlert: false, globalCount: 0 };
  const key = `ratelimit:login:${rateLimitIp(ip)}`;
  let ipLocked = false;
  try {
    const raw = await env.KV.get(key);
    const data = raw ? JSON.parse(raw) : { count: 0 };
    const wasLocked = !!data.lockedUntil;
    data.count = (data.count || 0) + 1;
    if (data.count >= LOGIN_MAX_ATTEMPTS) {
      data.lockedUntil = Date.now() + LOGIN_WINDOW_SEC * 1000;
      ipLocked = !wasLocked;
    }
    await env.KV.put(key, JSON.stringify(data), { expirationTtl: LOGIN_WINDOW_SEC + 60 });
  } catch {
    /* 限流记录写入失败不影响登录流程本身 */
  }

  // 全局计数：分布式尝试能绕开单 IP 限制，但绕不开总数。
  // 只告警不冻结——冻结等于给未鉴权攻击者一个「一键把管理员锁在门外」的开关。
  // 按小时分桶：之前单键每次失败都续期 TTL，持续攻击时 alerted 永远为 true，只会告警一次。
  let globalAlert = false;
  let globalCount = 0;
  try {
    const hourBucket = Math.floor(Date.now() / (LOGIN_GLOBAL_WINDOW_SEC * 1000));
    const gKey = 'ratelimit:login:__global__:' + hourBucket;
    const raw = await env.KV.get(gKey);
    const data = raw ? JSON.parse(raw) : { count: 0, alerted: false };
    data.count = (data.count || 0) + 1;
    globalCount = data.count;
    if (data.count >= LOGIN_GLOBAL_MAX && !data.alerted) {
      data.alerted = true;
      globalAlert = true;
    }
    await env.KV.put(gKey, JSON.stringify(data), { expirationTtl: LOGIN_GLOBAL_WINDOW_SEC });
  } catch {
    /* 全局计数写失败不影响登录 */
  }
  return { ipLocked, globalAlert, globalCount };
}

/** 登录异常告警：走全部已配置渠道，不受「只在失败时发」限制 */
async function sendAdminAlert(env, title, text) {
  const ch = await notifyChannels(env);
  const jobs = [];
  if (ch.telegram) jobs.push(sendTelegram(ch.telegram, text));
  if (ch.qq) jobs.push(sendQQ(env, ch.qq, text, { alert: true }));
  if (ch.bark) jobs.push(sendBark(ch.bark, title, text));
  if (ch.email) jobs.push(sendCloudflareEmail(ch.email, title, text));
  if (!jobs.length) return { skipped: true };
  const out = await Promise.allSettled(jobs);
  const errors = out.filter((r) => r.status === 'rejected').map((r) => redactNotifyError(env, String(r.reason && r.reason.message || r.reason)));
  return errors.length ? { errors } : { ok: true };
}

/**
 * 登录异常告警（带节流）：未认证请求可以随意触发密码失败，不能让它无限刷通知、
 * 也不能让它吃掉共享的 QQ 签到通知配额。
 * - 全局告警由「每小时一次」的 alerted 标志保证；
 * - 单 IP 锁定告警每 IP 每小时最多一次。
 */
async function sendLoginAlertThrottled(env, ctx, ip, rec) {
  if (!rec || (!rec.ipLocked && !rec.globalAlert)) return;
  let allow = !!rec.globalAlert;
  if (!allow && rec.ipLocked) {
    const k = 'alert:login:' + (rateLimitIp(ip) || 'unknown');
    if (!env.KV) return;
    try {
      if (await env.KV.get(k)) return;
      await env.KV.put(k, '1', { expirationTtl: 3600 });
    } catch {
      return; // 读写字失败就不发，宁可少发也不刷屏
    }
    allow = true;
  }
  if (!allow) return;
  const lines = ['控制台登录异常'];
  if (rec.ipLocked) lines.push('来源 IP 已被锁定 10 分钟：' + (ip || '未知'));
  if (rec.globalAlert) lines.push('最近 1 小时全局登录失败 ' + rec.globalCount + ' 次（阈值 ' + LOGIN_GLOBAL_MAX + '）');
  ctx.waitUntil(sendAdminAlert(env, '⚠️ 控制台登录异常', lines.join('\n')).catch(() => {}));
}

async function clearLoginRate(env, ip) {
  if (!env.KV || !ip) return;
  try {
    await env.KV.delete(`ratelimit:login:${rateLimitIp(ip)}`);
  } catch { /* 忽略 */ }
}

function requireCron(request, env) {
  // 不再回退 ADMIN_TOKEN：Cron 口令必须与管理员密码分离，泄露一个不会连带另一个。
  // 只接受请求头，避免口令进入 URL、访问日志和 Referer。
  const secret = String(env.CRON_SECRET || '');
  const given = request.headers.get('X-Cron-Secret') || '';
  if (!secret) return { ok: false, res: json({ error: '未配置 CRON_SECRET（已不再回退 ADMIN_TOKEN）' }, 500) };
  if (!safeEqual(given, secret)) return { ok: false, res: json({ error: '口令不对' }, 401) };
  return { ok: true };
}

/** 管理员鉴权 + 按 IP 限流：guardAdmin 只接受会话；内部路径显式 allowInternal。 */
async function guardAdmin(request, env, { allowInternal = false } = {}) {
  // 先认有效会话/内部令牌：共享 NAT 下别人把 IP 锁了，不能连带已登录的管理员一起挡在门外。
  const a = await checkAdmin(request, env, { allowInternal });
  if (a.ok) return a;
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const internalToken = String(request.headers.get('X-Internal-Token') || '').trim();
  const sessionToken = authToken(request);
  // 完全没有提交凭据的匿名请求没有可猜的口令：直接 401，不做 KV 限流查询，
  // 避免每个未认证请求都消耗一次 KV 读（审计第 7 条）。
  if (!internalToken && !sessionToken) {
    return { ok: false, res: json({ error: '登录已失效，请重新登录' }, 401) };
  }
  // 只有路由确实允许内部令牌时，失败才计入边缘限流与失败桶
  const checkInternal = allowInternal && Boolean(internalToken);
  if (checkInternal) {
    const edge = await edgeLoginLimit(env, ip);
    if (edge.blocked) return { ok: false, res: json({ error: '登录尝试过多，请稍后重试' }, 429) };
  }
  const rl = await checkLoginRate(env, ip);
  if (rl.blocked) {
    return { ok: false, res: json({ error: `登录尝试过多，请 ${rl.retryAfter} 秒后重试` }, 429) };
  }
  if (checkInternal) await recordLoginFailure(env, ip);
  // 过期标签页/跨站请求带来的无效会话不计入密码错误桶，避免把管理员自己锁在门外。
  return { ok: false, res: json({ error: '登录已失效，请重新登录' }, 401) };
}

/** 子模块只认 request.url 上的 path，这里按前缀改写后转发 */
function repath(request, path) {
  const u = new URL(request.url);
  u.pathname = path || '/';
  return new Request(u.toString(), request);
}

/** 以内部请求的方式驱动某个平台的 /api/run，拿到它的汇总；deadline 为整轮共享截止时间 */
async function runPlatform(mod, env, origin, force, deadline = 0, ctx = null, sharedBudget = null) {
  // origin 缺失（刚部署、还没人登录过）时用占位域名走模块内部逻辑；
  // 模块里的自请求会失败并降级为直接执行，不会因为拿不到域名整批失败。
  const base = String(origin || '').trim() || 'http://internal';
  const target = new URL('/api/run' + (force ? '?force=1' : ''), base);
  const req = new Request(target.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  let runEnv = deadline ? { ...env, RUN_DEADLINE: deadline } : env;
  if (sharedBudget) runEnv = { ...runEnv, RUN_PARENT_BUDGET: sharedBudget };
  const res = await mod.fetch(req, runEnv, trustedCtx(ctx));
  const data = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
  return data;
}

/* ------------------------------------------------------------------ */
/* MASTER_KEY 轮换迁移                                                  */
/*                                                                     */
/* 用法：先把旧密钥写进 MASTER_KEY_OLD，部署新 MASTER_KEY，再调用        */
/* POST /api/maintenance/rekey（先 dryRun:true 看数量，再 dryRun:false）。*/
/* 迁移只重写账号密文与通知配置；metadata 留给列表的渐进迁移重建。       */
/* ------------------------------------------------------------------ */

const REKEY_PLATFORMS = PLATFORMS.map((p) => [p.key, p.prefix, p.info]);

async function migrateMasterKey(env, { dryRun = true } = {}) {
  const current = String((env && env.MASTER_KEY) || '').trim();
  if (!current) throw new Error('缺少 MASTER_KEY');
  const keys = masterKeyCandidates(env);
  if (keys.length < 2) throw new Error('未配置 MASTER_KEY_OLD，没有可迁移的旧密钥');
  if (!env.KV) throw new Error('未绑定 KV，无法迁移');

  const out = {
    dryRun,
    keyCount: keys.length,
    platforms: {},
    notify: { scanned: 0, migrated: 0, skipped: 0, failed: 0 },
    errors: [],
  };

  for (const [platform, prefix, info] of REKEY_PLATFORMS) {
    const kv = kvFor(env, prefix);
    const st = { scanned: 0, migrated: 0, skipped: 0, busy: 0, failed: 0 };
    const ids = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'acct:', cursor });
      for (const k of page.keys) {
        const id = String(k.name || '').slice('acct:'.length);
        if (id) ids.push(id);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    // 并发 4 路（每条仍走账号锁）：账号多时缩短单次请求耗时
    await runPool(ids, 4, async (id) => {
      st.scanned++;
      try {
        if (dryRun) {
          const raw = await kv.get('acct:' + id);
          if (!raw) { st.skipped++; return; }
          const opened = await _openRecordWithKeys(keys, info, raw, 'acct:' + id);
          if (opened.key === current) st.skipped++;
          else st.migrated++;
          return;
        }
        // 写入路径：与签到共用账号锁，锁内重读后再判断，避免覆盖新令牌
        const locked = await withKvLock(kv, 'acct:' + id, async () => {
          const raw = await kv.get('acct:' + id);
          if (!raw) return 'skipped';
          const opened = await _openRecordWithKeys(keys, info, raw, 'acct:' + id);
          if (opened.key === current) return 'skipped';
          const sealed = await _sealRecord(current, info, opened.obj, 'acct:' + id);
          // rekey 直接 kv.put，不经过 putAccount：这里必须自己尊重删除 tombstone，
          // 否则并发删除会被迁移写回复活（审计第 23 条）。读失败按已删除处理。
          if (await kv.get('deleted:' + id).catch(() => '1')) return 'skipped';
          // 不写旧 metadata：下一次列表会在锁内重读并重建，避免用列表快照覆盖并发状态
          await kv.put('acct:' + id, sealed);
          return 'migrated';
        }, 60000);
        if (locked.busy) st.busy++;
        else if (locked.value === 'migrated') st.migrated++;
        else st.skipped++;
      } catch (e) {
        st.failed++;
        out.errors.push({ platform, id, error: String((e && e.message) || e).slice(0, 200) });
      }
    });
    out.platforms[platform] = st;
  }

  // Qoder 控制台保存的设备身份 machine:<region> 也用同一把主密钥封装，
  // 但不在 acct: 前缀下；不一起迁移的话，换 MASTER_KEY 后设备身份会解密失败并静默回退。
  {
    const kv = kvFor(env, 'qoder:');
    const info = 'qoder-signin/v1/account';
    const st = { scanned: 0, migrated: 0, skipped: 0, busy: 0, failed: 0 };
    const names = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'machine:', cursor });
      for (const k of page.keys) {
        const name = String(k.name || '');
        if (name) names.push(name);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    await runPool(names, 4, async (name) => {
      st.scanned++;
      try {
        if (dryRun) {
          const raw = await kv.get(name);
          if (!raw) { st.skipped++; return; }
          const opened = await _openRecordWithKeys(keys, info, raw, name);
          if (opened.key === current) st.skipped++;
          else st.migrated++;
          return;
        }
        const locked = await withKvLock(kv, name, async () => {
          const raw = await kv.get(name);
          if (!raw) return 'skipped';
          const opened = await _openRecordWithKeys(keys, info, raw, name);
          if (opened.key === current) return 'skipped';
          await kv.put(name, await _sealRecord(current, info, opened.obj, name));
          return 'migrated';
        }, 60000);
        if (locked.busy) st.busy++;
        else if (locked.value === 'migrated') st.migrated++;
        else st.skipped++;
      } catch (e) {
        st.failed++;
        out.errors.push({ platform: 'qoder-machine', id: name, error: String((e && e.message) || e).slice(0, 200) });
      }
    });
    out.platforms['qoder-machine'] = st;
  }

  for (const [key, info] of [['config', 'notify/v1/config'], ['qq_token', 'notify/v1/qq-token']]) {
    const raw = await env.KV.get('notify:' + key).catch(() => null);
    if (!raw) continue;
    out.notify.scanned++;
    try {
      const opened = await nvOpenDetailed(env, raw, info);
      if (opened.key === current) { out.notify.skipped++; continue; }
      if (!dryRun) {
        const opts = key === 'qq_token' && opened.obj && Number(opened.obj.exp) > Date.now()
          ? { expirationTtl: Math.max(120, Math.floor((Number(opened.obj.exp) - Date.now()) / 1000) - 300) }
          : undefined;
        await env.KV.put('notify:' + key, await nvSeal(env, opened.obj, info), opts);
      }
      out.notify.migrated++;
    } catch (e) {
      out.notify.failed++;
      out.errors.push({ platform: 'notify', id: key, error: String((e && e.message) || e).slice(0, 200) });
    }
  }

  return out;
}

const PLATFORM_RUNTIME = {
  trae: [Trae, traeEnv],
  wb: [WorkBuddy, wbEnv],
  qoder: [Qoder, qoderEnv],
  doubao: [Doubao, doubaoEnv],
  mm: [MiniMax, mmEnv],
};
function platformModules(env) {
  return PLATFORM_KEYS.map((key) => [key, PLATFORM_RUNTIME[key][0], PLATFORM_RUNTIME[key][1](env)]);
}

/** 全局启停：依次调用各平台的 /api/enable（进程内受信调用）。
 *  五个平台共享同一个 invocation 的 1,000 次 KV/内部服务操作预算，因此按平台游标分批：
 *  调用方可传入 { cursors: { trae: 20, ... }, limit } 继续推进，返回 { platforms, cursors, done }。 */
async function setAllAccountsEnabled(env, ctx, enabled, { cursors = {}, limit = 20 } = {}) {
  const out = {};
  const nextCursors = {};
  const lim = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
  for (const [key, mod, e] of platformModules(env)) {
    const cur = Math.max(0, Math.floor(Number(cursors && cursors[key]) || 0));
    try {
      const req = new Request('https://internal/api/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true, enabled, cursor: cur, limit: lim }),
      });
      const res = await mod.fetch(req, e, trustedCtx(ctx));
      out[key] = await res.json();
      if (!out[key] || out[key].error) nextCursors[key] = null;
      else if (out[key].next != null) nextCursors[key] = out[key].next;
      else nextCursors[key] = null;
    } catch (err) {
      out[key] = { error: friendlyError(err), failed: 0 };
      nextCursors[key] = null;
    }
  }
  const done = Object.keys(nextCursors).every((k) => nextCursors[k] == null);
  return { platforms: out, cursors: nextCursors, done };
}

/* ------------------------------------------------------------------ */
/* 账号备份导出 / 导入                                                  */
/*                                                                     */
/* 导出包含完整账号凭据，因此用操作者输入的备份口令加密：PBKDF2-SHA256   */
/* 派生密钥 + AES-GCM；导入到任何部署只要口令正确即可，不依赖 MASTER_KEY。*/
/* ------------------------------------------------------------------ */

const BACKUP_FORMAT = 'signin-backup-v1';
const BACKUP_KDF_ITERATIONS = 60000;
const BACKUP_KDF_MIN_ITERATIONS = 10000;
const BACKUP_KDF_MAX_ITERATIONS = 100000; // 导出/默认上限保持 10 万次
// 导入端放宽到 2,000,000：其他客户端/未来版本导出的备份可能用更高迭代次数（仍受 Workers CPU 预算约束，属已登录可信入口）
const BACKUP_KDF_IMPORT_MAX = 2000000;

/**
 * 导出用的迭代次数。默认 6 万：免费版每次调用只有 10ms CPU，PBKDF2 再高就会直接
 * 1102，备份功能反而不可用；付费版可以用 BACKUP_KDF_ITERATIONS 调到平台上限。
 */
function backupIterations(env) {
  const n = Number(env && env.BACKUP_KDF_ITERATIONS);
  if (!Number.isFinite(n)) return BACKUP_KDF_ITERATIONS;
  return Math.min(BACKUP_KDF_MAX_ITERATIONS, Math.max(BACKUP_KDF_MIN_ITERATIONS, Math.floor(n)));
}

/** 导出时的口令强度：至少 12 位且包含两类字符 */
function backupPassphraseOk(pass) {
  if (typeof pass !== 'string' || pass.length < 12 || pass.length > 128) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(pass)).length;
  return classes >= 2;
}

/** 导入只做长度兜底：历史备份可能是 8 位口令，放宽到 6 位但不能空口令（空口令等于无加密） */
const BACKUP_MIN_PASSPHRASE_LEN = 6;
function backupPassphraseLenOk(pass) {
  return typeof pass === 'string' && pass.length >= BACKUP_MIN_PASSPHRASE_LEN && pass.length <= 128;
}

async function backupKey(passphrase, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', _enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptBackup(payload, passphrase, iterations = BACKUP_KDF_ITERATIONS) {
  const iters = Math.min(
    BACKUP_KDF_MAX_ITERATIONS,
    Math.max(BACKUP_KDF_MIN_ITERATIONS, Math.floor(Number(iterations) || BACKUP_KDF_ITERATIONS)),
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await backupKey(passphrase, salt, iters);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: _enc.encode(BACKUP_FORMAT) },
    key,
    _enc.encode(JSON.stringify(payload))
  );
  return {
    format: BACKUP_FORMAT,
    kdf: { iterations: iters, salt: b64encode(salt) },
    iv: b64encode(iv),
    data: b64encode(ct),
  };
}

async function decryptBackup(envelope, passphrase) {
  if (!envelope || envelope.format !== BACKUP_FORMAT) throw new Error('备份格式不正确');
  const iterations = Number(envelope.kdf && envelope.kdf.iterations);
  // 上限必须和导出端一致：导入请求里的 iterations 是攻击者可控的，放到 100 万次
  // 等于给已登录会话一个「一次请求打满 CPU」的开关。
  if (!Number.isFinite(iterations) || iterations < BACKUP_KDF_MIN_ITERATIONS || iterations > BACKUP_KDF_IMPORT_MAX) {
    throw new Error('备份 KDF 参数不正确');
  }
  const key = await backupKey(passphrase, b64decode(envelope.kdf.salt), iterations);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(envelope.iv), additionalData: _enc.encode(BACKUP_FORMAT) },
    key,
    b64decode(envelope.data)
  );
  const payload = JSON.parse(_dec.decode(pt));
  if (!payload || typeof payload !== 'object' || !payload.accounts || typeof payload.accounts !== 'object') {
    throw new Error('备份内容不正确');
  }
  return payload;
}

/** 导出五个平台的全部账号（用当前/历史 MASTER_KEY 解密，坏记录跳过） */
async function exportAllAccounts(env) {
  const keys = masterKeyCandidates(env);
  const accounts = {};
  for (const [platform, prefix, info] of REKEY_PLATFORMS) {
    const kv = kvFor(env, prefix);
    const ids = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'acct:', cursor });
      for (const k of page.keys) {
        const id = String(k.name || '').slice('acct:'.length);
        if (id) ids.push(id);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    const rows = [];
    // 并发读取+解密（账号多时明显缩短耗时）；坏记录跳过，不影响整包
    await runPool(ids, 8, async (id) => {
      const raw = await kv.get('acct:' + id).catch(() => null);
      if (!raw) return;
      try {
        const opened = await _openRecordWithKeys(keys, info, raw, 'acct:' + id);
        rows.push({ ...opened.obj, id });
      } catch (e) {
        /* 解不开的坏记录不导出，避免整包失败；计数留痕便于发现坏记录 */
        warnThrottled(env, 'export.decrypt_failed:' + platform, 'export.record_decrypt_failed', e, { platform, account: id });
      }
    });
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    accounts[platform] = rows;
  }
  return accounts;
}

const IMPORT_SESSION_PREFIX = 'import:session:';
const IMPORT_SESSION_TTL = 15 * 60;
function importSessionPass(env) {
  // 暂存包用服务端密钥派生口令再加密，KV 中不落明文令牌；每次解密仅 1 万次 PBKDF2
  return 'signin-import-session:' + String(env.MASTER_KEY || env.ADMIN_TOKEN || '').slice(0, 48);
}

/** 导入账号：按 id 覆盖写入当前 MASTER_KEY，并清掉删除 tombstone；metadata 由列表渐进重建 */
/** 单次导入最多处理多少条：每条都要加锁+读 tombstone+重加密+维护索引，批次越小越不容易触发 CPU/KV 配额上限 */
const IMPORT_BATCH = 20;

/** 去重回退扫描上限：索引没命中时最多扫 100 条老记录，防止账号多时 CPU 爆表（PERF-04） */
const DEDUP_FALLBACK_LIMIT = 100;

/**
 * 导入账号。
 * - 走各平台 kit 的 putAccount：metadata 与去重索引一起写，导入后第一次打开列表
 *   就不用再全量解密；也不会复活 tombstone 标记为已删除的账号。
 * - 分批：一次调用只处理 limit 条，返回 next 游标由前端循环调用，
 *   避免单次调用超过 KV 操作数上限或触发 1102。
 * - dryRun：只读预览「将新增 / 覆盖 / 跳过」，不写任何数据。
 */
async function importAllAccounts(env, accounts, { dryRun = false, offset = 0, limit = IMPORT_BATCH, overwriteMeta = false, allowRestoreDeleted = false } = {}) {
  if (!env.KV) throw new Error('未绑定 KV');
  if (!String(env.MASTER_KEY || '').trim()) throw new Error('缺少 MASTER_KEY');
  const mods = new Map(platformModules(env).map(([k, mod, e]) => [k, { mod, e }]));
  const flat = [];
  for (const [platform] of REKEY_PLATFORMS) {
    const rows = Array.isArray(accounts && accounts[platform]) ? accounts[platform] : [];
    for (const raw of rows) flat.push({ platform, raw });
  }
  const total = flat.length;
  const from = Math.max(0, Math.floor(Number(offset) || 0));
  const slice = flat.slice(from, from + Math.max(1, Math.floor(Number(limit) || IMPORT_BATCH)));
  const out = {
    dryRun,
    total,
    offset: from,
    processed: slice.length,
    next: from + slice.length < total ? from + slice.length : null,
    platforms: {},
  };
  const bucket = (p) => (out.platforms[p] = out.platforms[p] || {
    imported: 0, created: 0, overwritten: 0, skipped: 0, failed: 0, restored: 0, busy: 0,
  });
  for (const { platform, raw } of slice) {
    const st = bucket(platform);
    if (!raw || typeof raw !== 'object') { st.failed++; continue; }
    const id = String(raw.id || '').trim().slice(0, 80);
    if (!id) { st.failed++; continue; }
    const obj = { ...raw, id, enabled: raw.enabled !== false };
    const m = mods.get(platform);
    const prefix = (REKEY_PLATFORMS.find(([p]) => p === platform) || [])[1];
    if (!m || !prefix || typeof m.mod.importAccount !== 'function') { st.failed++; continue; }
    try {
      if (dryRun) {
        const kv = kvFor(env, prefix);
        const [exists, deleted] = await Promise.all([
          kv.get('acct:' + id).catch(() => null),
          kv.get('deleted:' + id).catch(() => null),
        ]);
        if (deleted) {
          if (allowRestoreDeleted) { st.created++; st.restored++; } else st.skipped++;
        } else if (exists) st.overwritten++;
        else st.created++;
        continue;
      }
      const r = await m.mod.importAccount(m.e, obj, { overwriteMeta, allowRestoreDeleted });
      const action = r && typeof r === 'object' ? r.action : (r ? 'created' : 'skipped');
      if (action === 'created') { st.imported++; st.created++; }
      else if (action === 'restored') { st.imported++; st.created++; st.restored++; }
      else if (action === 'overwritten') { st.imported++; st.overwritten++; }
      else if (action === 'busy') { st.busy++; }
      else if (action === 'failed') { st.failed++; }
      else st.skipped++;
    } catch {
      st.failed++;
    }
  }
  const plats = Object.values(out.platforms);
  out.partial = plats.some((st) => st.busy > 0 || st.failed > 0);
  return out;
}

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
    } catch (e) {
      /* JSON 写坏就按历史规则，但配置错误要能在日志里查到 */
      warnThrottled(env, 'cron.platforms_invalid', 'cron.platforms_invalid', e);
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
      } catch (e) {
        /* 读不到就让模块降级为直接执行 */
        warnThrottled(env, 'cron.origin_read', 'cron.origin_read_failed', e, { cron });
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

async function runAll(env, origin, force, keys = null, opts = {}) {
  const startedAt = Date.now();
  const out = {};
  const all = platformModules(env);
  // 分步任务每步轮换平台优先级：总是先跑固定顺序的前两个平台时，
  // 排在后面的平台在 20s 步长内可能永远轮不到（一直 deferred），所以按步号左移起点。
  if (opts.rotate) {
    const n = all.length;
    const k = ((Number(opts.rotate) % n) + n) % n;
    if (k) all.push(...all.splice(0, k));
  }
  const picked = keys ? all.filter(([k]) => keys.includes(k)) : all;
  // 整轮共享一个截止时间与父子请求预算：避免 5 个平台各自计满预算触发 Too many subrequests。
  const rawDeadline = Number(opts.deadline);
  const deadline = Number.isFinite(rawDeadline) && rawDeadline > 0 ? rawDeadline : Date.now() + runBudgetMs(env);
  const parentBudgetTotal = runParentSubreqBudget(env);
  const sharedBudget = { total: parentBudgetTotal, remaining: parentBudgetTotal };
  // 五平台并行（并发 2）：串行时最坏总时长会超过 Cron 的 15 分钟墙钟。
  const done = await runPool(picked, 2, async ([key, mod, e]) => {
    if (Date.now() >= deadline) {
      // deferred：这轮预算到点时这个平台还没来得及跑，不是平台本身出错；
      // 分步任务据此把该平台留到下一步继续，而不是提前定稿。
      return [key, { error: '本次运行时间预算已到，留到下一轮', deferred: true }];
    }
    try {
      return [key, await runPlatform(mod, e, origin, force, deadline, opts.ctx, sharedBudget)];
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
  // 通知放在最后：失败只记一笔，不能影响签到结果。分步任务最后一步统一发通知（notify:false 跳过中间步骤）
  if (opts.notify !== false) await finalizeRunNotifications(env, result);
  return result;
}

/** 结果通知的统一出口：runAll 单次运行与分步任务定稿时共用，保证通知只发一次 */
async function finalizeRunNotifications(env, result) {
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

/* ------------------------------------------------------------------ */
/* 全部签到分步任务                                                     */
/*                                                                     */
/* HTTP 触发的 waitUntil 在 Cloudflare 上只有约 30s 墙钟：以前 /api/run-all  */
/* 把整轮 5 平台截断在 25s，排在后面的账号全被标成 busy（不写 lastRun），   */
/* 手点「全部签到」永远只签完最前面几个账号。现在把一轮全部签到拆成多个     */
/* ~20s 的小步，任务状态存 KV，由驱动循环继续推进（不再自请求 HTTP 递归接力）:*/
/*   - /api/run-all 与 /cron 在 waitUntil 预算内循环推进多步；               */
/*   - Cloudflare scheduled（含每 2 分钟的恢复 Cron）在自身墙钟内循环推进；  */
/*   - 页面 GET /api/jobs/:id 只读快照，不承担推进职责，刷新/关页都不影响任务；*/
/* 直到所有启用账号都拿到最终结果后才定稿并发通知；没跑完的任务定稿为        */
/* partial 并写明原因，不再以 done 虚报成功。                               */
/* ------------------------------------------------------------------ */

const JOB_STEP_BUDGET_MS = 20000;
const RUN_JOB_ACTIVE_KEY = 'system:job:active';
const RUN_JOB_TTL_SEC = 6 * 3600;
/** HTTP waitUntil 里驱动任务的总时长上限（响应后约 30s 墙钟，留出收尾余量） */
const RUN_JOB_DRIVE_MAX_MS = 25000;
/** 恢复型 Cron 表达式：不创建新任务，只把仍在 running 的活动任务继续推进 */
const CRON_RESUME_EXPR = '*/2 * * * *';
/** scheduled 主体内单次驱动上限（scheduled 墙钟 15 分钟，留出收尾与通知的余量） */
const CRON_DRIVE_MAX_MS = 4 * 60 * 1000;

/** 每一步的预算：默认 20s（给 waitUntil 的 ~30s 墙钟留出收尾余量）；可用环境变量微调 */
function runJobStepBudgetMs(env) {
  const v = Number(env && env.JOB_STEP_BUDGET_MS);
  if (Number.isFinite(v) && v >= 5000) return Math.min(Math.floor(v), 25000);
  return JOB_STEP_BUDGET_MS;
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/** 合并同一账号在不同步骤里的结果：
 *  - busy 只是占位，不能盖掉真实结果；
 *  - 一旦进入成功终态（checked/already/skipped），后续非强制轮的结果不再把它改写成失败；
 *  - 其余情况用「最近一次真实结果」覆盖旧结果（rate→error 要变 error，error→rate 要变 rate），
 *    避免旧 rank 规则把 error 藏成 rate 导致失败通知漏发。 */
function mergeJobRow(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  if (next.state === 'busy') return prev;
  if (prev.state === 'busy') return next;
  const p = String(prev.state || '');
  const n = String(next.state || '');
  const terminalOk = (st) => st === 'checked' || st === 'already' || st === 'skipped';
  if (terminalOk(p)) return prev;
  if (terminalOk(n)) return next;
  return next;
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
    } catch (e) { /* 读不到按未学习处理 */
      warnThrottled(env, 'self_origin.read', 'self_origin.read_failed', e);
    }
  }
  return origin || '';
}

/** 只保留合法的平台 key；null/空数组表示全部平台 */
function normalizeJobKeys(keys) {
  if (!Array.isArray(keys)) return null;
  const picked = PLATFORM_KEYS.filter((k) => keys.includes(k));
  return picked.length ? picked : null;
}

/**
 * 创建（或合并进正在运行的）分步签到任务，返回 jobId。
 * 全局只允许一个活动任务：已有 running 任务（15 分钟内更新过）时不再新建，
 * 而是把本次请求合并进去——平台范围取并集（任一为全部平台则全部）、force 只能升级为 true、
 * 任意一方来自 Cron 都要打上 cronTriggered 标记（定稿时必写 system:cron:last）。
 */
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
        if (j && j.status === 'running' && Date.now() - Number(j.updatedAt || j.at || 0) < 15 * 60 * 1000) {
          const prevKeys = normalizeJobKeys(j.keys);
          const merged = prevKeys === null || jobKeys === null
            ? null
            : PLATFORM_KEYS.filter((k) => prevKeys.includes(k) || jobKeys.includes(k));
          if (merged === null) delete j.keys;
          else j.keys = merged;
          if (force && !j.force) j.force = true;
          if (source === 'cron' || j.cronTriggered) j.cronTriggered = true;
          if (source === 'cron' && cron && !j.cron) j.cron = String(cron).slice(0, 64);
          j.updatedAt = Date.now();
          await env.KV.put('system:job:' + active, JSON.stringify(j), { expirationTtl: RUN_JOB_TTL_SEC }).catch((e) => {
            warnThrottled(env, 'job.merge_write', 'job.merge_write_failed', e, { jobId: active });
          });
          return active;
        }
      }
    }
  } catch (e) { /* 读不到就新建 */
    warnThrottled(env, 'job.start_read', 'job.start_read_failed', e);
  }
  const jobId = randomHex(8);
  const job = {
    id: jobId,
    status: 'running',
    at: startedAt,
    startedAt,
    updatedAt: startedAt,
    force: !!force,
    source,
    ...(source === 'cron' ? { cronTriggered: true } : {}),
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
  } catch (e) { /* 清不掉等 TTL 过期 */
    warnThrottled(env, 'job.active_clear', 'job.active_clear_failed', e, { jobId });
  }
}

/**
 * 推进分步签到任务一小步（最多约 budgetMs 毫秒）。
 * - 每一步复用 runAll（平台内部分片自请求、按 metadata 提前跳过已签账号），天然幂等可续跑；
 * - 每个账号结果按优先级合并进任务状态；所有启用账号都有非 busy 结果才算完整完成，最后统一发一次通知；
 * - 同一 job 用 KV 租约锁保证同一时刻只有一步在跑（多个驱动者同时到达也不会重复执行）；
 * - 返回 null 表示「租约被其他驱动者占用或任务不存在」，由调用方 driveRunAllJob 决定等待还是退出；
 *   job.status：'running' 未定稿 / 'done' 完整完成 / 'partial' 有平台或账号没跑完。
 */
async function advanceRunAllJob(env, origin, jobId, ctx, { budgetMs = 0, leaseTtlMs = 0 } = {}) {
  if (!env || !env.KV || !jobId) return null;
  const jobKey = 'system:job:' + jobId;
  const stepBudget = Math.max(2000, Math.min(Number(budgetMs) || runJobStepBudgetMs(env), 25000));
  const leaseTtl = Math.max(stepBudget + 15000, Number(leaseTtlMs) || 0);
  const locked = await withKvLock(env.KV, 'job:' + jobId, async () => {
    const raw = await env.KV.get(jobKey);
    if (!raw) return null;
    let job;
    try { job = JSON.parse(raw); } catch (e) {
      warnThrottled(env, 'job.snapshot_corrupt', 'job.snapshot_corrupt', e, { jobId });
      return null;
    }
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
    let deferred = 0;
    for (const key of jobKeys) {
      const pr = stepRes[key];
      if (!pr) { deferred++; continue; }
      if (pr.locked === true) { lockedBusy = true; deferred++; continue; }
      if (pr.error) {
        if (pr.deferred === true) { deferred++; continue; } // 这轮预算没轮到该平台，留到下一步继续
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
    job.progress = { done, total, rounds: job.rounds, maxRounds: 30 };
    job.updatedAt = Date.now();
    if (progressed) job.stalls = 0;
    else if (!lockedBusy && !deferred) job.stalls = Number(job.stalls || 0) + 1;
    delete job.error;

    const missingKeys = jobKeys.filter((key) => !Array.isArray(job.platforms[key]) && !job.platformErrors[key]);
    const errorKeys = jobKeys.filter((key) => !!job.platformErrors[key]);
    const allHaveData = missingKeys.length === 0;
    // 预算提前截断导致本步没推进（deferred>0）不算停顿；只有连续空转或轮次耗尽才强制收尾，
    // 收尾时按真实完成度定稿（done / partial），不再把缺失平台从 result 里悄悄漏掉后报 done。
    const exhausted = Number(job.stalls || 0) >= 3 || job.rounds >= 30;
    const finished = (allHaveData && busy === 0) || exhausted;
    if (finished) {
      const at = new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00');
      const result = { at };
      for (const key of jobKeys) {
        if (job.platformErrors[key]) result[key] = { error: job.platformErrors[key], incomplete: true, results: [] };
        else if (Array.isArray(job.platforms[key])) result[key] = summarizeJobPlatform(job.platforms[key], at);
        else result[key] = { error: '该平台本轮未获得执行机会（运行资源被占用或轮次耗尽），未执行', incomplete: true, results: [] };
      }
      const complete = allHaveData && busy === 0 && errorKeys.length === 0;
      if (!complete) {
        const reasons = [];
        if (busy > 0) reasons.push(busy + ' 个账号本次未处理完（上游响应慢或暂时不可用）');
        if (missingKeys.length) reasons.push(missingKeys.join('、') + ' 平台未获得执行机会');
        if (errorKeys.length) reasons.push(errorKeys.join('、') + ' 平台执行失败');
        job.warning = '本轮任务未完整完成：' + reasons.join('；') + '。已保留已有结果，可稍后重新发起「全部签到」补跑，或等待下一次定时任务。';
        result.warning = job.warning;
        result.partial = true;
        if (missingKeys.length) result.missing = missingKeys;
      }
      job.status = complete ? 'done' : 'partial';
      job.result = result;
      job.notifyPending = true;
      job.updatedAt = Date.now();
      // 先把「已定稿」状态落盘、释放 active 指针，再做通知这类慢操作：
      // 通知渠道超时不会把已完成的任务拖回 running（否则下一轮轮询会重复跑、重复通知）。
      await env.KV.put(jobKey, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
      await clearActiveJob(env, jobId);
      // Cron 触发过（来源是 Cron 或被 Cron 合并过）的任务定稿必写 system:cron:last，
      // 且只有完整完成、无失败账号时才记 ok:true，避免部分完成被当成成功。
      if (job.source === 'cron' || job.cronTriggered) {
        const counts = {};
        let failedAccounts = 0;
        for (const key of jobKeys) {
          const v = result[key];
          if (v && typeof v.count === 'number') {
            counts[key] = v.count;
            failedAccounts += Number(v.failed || 0);
          } else {
            counts[key] = undefined;
          }
        }
        const ok = complete && failedAccounts === 0;
        await env.KV.put('system:cron:last', JSON.stringify({
          at: job.startedAt || job.at || Date.now(),
          cron: job.cron || 'external',
          ok,
          ...(complete ? {} : { status: job.status }),
          ...(job.warning ? { warning: job.warning } : {}),
          ...(missingKeys.length ? { missing: missingKeys } : {}),
          ...(failedAccounts ? { failedAccounts } : {}),
          result: counts,
        }), { expirationTtl: 7 * 86400 }).catch(() => null);
      }
      // 通知不再和定稿绑死在同一段 waitUntil 预算里：先把待通知摘要写入 pending 标记（TTL 15 分钟），
      // 再尝试发送一次；若被运行时截断/超时导致标记未删除，后续首次 GET /api/jobs/:id 或 /advance 会补发。
      await env.KV.put(NOTIFY_PENDING_PREFIX + jobId, JSON.stringify(result), { expirationTtl: NOTIFY_PENDING_TTL }).catch((e) => {
        warnThrottled(env, 'notify.pending_write', 'notify.pending_write_failed', e, { jobId });
      });
      try { await flushPendingNotify(env, jobId); } catch (e) { /* 通知失败不影响任务结果 */
        warnThrottled(env, 'notify.flush_failed', 'notify.flush_failed', e, { jobId });
      }
      return job;
    }
    await env.KV.put(jobKey, JSON.stringify(job), { expirationTtl: RUN_JOB_TTL_SEC }).catch(() => null);
    return job;
  }, leaseTtl);
  return locked.busy ? null : locked.value;
}

/**
 * 驱动分步签到任务跑到底：在当前 invocation 的时间预算内循环调用 advanceRunAllJob，
 * 一步接一步推进直到任务定稿（done / partial）或预算耗尽。
 * - 不再通过自请求 HTTP 递归接力（那会每步消耗一次完整 invocation，且在下游 5xx/超时/并发
 *   /advance 时直接把任务断在半路）；现在由调用方自己持有循环：
 *   /api/run-all 与 /cron 在 waitUntil（约 25s）内、scheduled 在自身墙钟（上限 4 分钟）内推进；
 * - 租约被其他驱动者占用时（页面刚触发、恢复 Cron 与手动并存），等待后读取最新任务状态，
 *   不重复执行也不放弃；预算内仍被占用就退出，把推进交给持有锁的一方或下一次恢复 Cron。
 */
async function driveRunAllJob(env, origin, jobId, ctx, { maxMs = RUN_JOB_DRIVE_MAX_MS } = {}) {
  if (!env || !env.KV || !jobId) return null;
  const cap = Math.max(5000, Math.min(Number(maxMs) || RUN_JOB_DRIVE_MAX_MS, CRON_DRIVE_MAX_MS));
  const startedAt = Date.now();
  let job = null;
  for (let i = 0; i < 40; i++) {
    const remain = cap - (Date.now() - startedAt);
    // 剩余预算不够再跑一个像样的步骤时就收手；任务保持 running，由恢复 Cron 接着推进
    if (remain < Math.min(runJobStepBudgetMs(env), 4000) + 2000) break;
    const stepBudget = Math.max(2000, Math.min(runJobStepBudgetMs(env), remain - 2000));
    const step = await advanceRunAllJob(env, origin, jobId, ctx, { budgetMs: stepBudget, leaseTtlMs: stepBudget + 15000 });
    if (step !== null) {
      job = step;
      if (!job || job.status !== 'running') return job;
      continue;
    }
    // null：任务不存在/损坏，或租约被其他驱动者占用
    await delayMs(500 + Math.floor(Math.random() * 500));
    const raw = await env.KV.get('system:job:' + jobId).catch(() => null);
    if (!raw) return job;
    try { job = JSON.parse(raw); } catch { return job; }
    if (!job || job.status !== 'running') return job;
    if (Date.now() - startedAt >= Math.min(cap, 12000)) return job;
  }
  return job;
}

/* ------------------------------------------------------------------ */
/* 签到结果通知：Telegram / QQ / Bark / Cloudflare Email               */
/*                                                                     */
/* 四个渠道均可在后台弹窗或环境变量配置，配了哪个发哪个；全部没配就跳过。*/
/* 通知失败只记在返回值的 notifyError 里，绝不影响签到本身。              */
/* ------------------------------------------------------------------ */

const NOTIFY_TIMEOUT = 6000;
const NOTIFY_PENDING_PREFIX = 'notify:pending:';
const NOTIFY_PENDING_TTL = 15 * 60;

/**
 * 发送（或补发）某个任务的待发通知：
 *  - 用 notify:<jobId> 锁去重，避免恢复 Cron / GET / advance 并发重复推送；
 *  - 成功后删除 pending 标记并把 job.notifyPending 置 false；失败则保留标记，留待下次补发。
 */
async function flushPendingNotify(env, jobId) {
  if (!env || !env.KV || !jobId) return null;
  const pendingKey = NOTIFY_PENDING_PREFIX + jobId;
  const locked = await withKvLock(env.KV, 'notify:' + jobId, async () => {
    const raw = await env.KV.get(pendingKey);
    if (!raw) return { done: true };
    let result;
    try { result = JSON.parse(raw); } catch (e) {
      warnThrottled(env, 'notify.pending_corrupt', 'notify.pending_corrupt', e, { jobId });
      await env.KV.delete(pendingKey).catch((err) => {
        warnThrottled(env, 'notify.pending_delete', 'notify.pending_delete_failed', err, { jobId });
      });
      return { done: true };
    }
    await finalizeRunNotifications(env, result);
    const failed = !!(result.notifyError && result.notifyError.length);
    if (!failed) await env.KV.delete(pendingKey).catch((e) => {
      warnThrottled(env, 'notify.pending_delete', 'notify.pending_delete_failed', e, { jobId });
    });
    else await env.KV.put(pendingKey, JSON.stringify(result), { expirationTtl: NOTIFY_PENDING_TTL }).catch((e) => {
      warnThrottled(env, 'notify.pending_write', 'notify.pending_write_failed', e, { jobId });
    });
    // 把最终发送状态写回任务快照（仅改通知相关字段，不参与推进）
    try {
      const jobKey = 'system:job:' + jobId;
      const jraw = await env.KV.get(jobKey);
      if (jraw) {
        const j = JSON.parse(jraw);
        if (j && j.status !== 'running') {
          j.notifyPending = failed;
          if (failed) j.notifyError = result.notifyError;
          else delete j.notifyError;
          j.updatedAt = Date.now();
          await env.KV.put(jobKey, JSON.stringify(j), { expirationTtl: RUN_JOB_TTL_SEC }).catch((e) => {
            warnThrottled(env, 'notify.job_backfill', 'notify.job_backfill_failed', e, { jobId });
          });
        }
      }
    } catch (e) { /* 任务快照回写失败不影响通知结果 */
      warnThrottled(env, 'notify.job_backfill', 'notify.job_backfill_failed', e, { jobId });
    }
    return { done: !failed, errors: result.notifyError || [] };
  }, 30000);
  if (locked.busy) return null;
  return locked.value;
}

/* 本机抓 openid 的脚本，从 /qq/openid-helper.mjs 下载 */
const QQ_OPENID_HELPER = `#!/usr/bin/env node
/**
 * 取 QQ 机器人给你的 user_openid
 *
 * 用法： node openid-helper.mjs <AppID>
 *
 * 关于 AppSecret：不要把 AppSecret 写在命令行里，那样会留在 shell 历史
 * 和进程列表里。脚本会按下面顺序找它：
 *   1) 环境变量 QQ_APP_SECRET
 *   2) 终端交互输入（不回显，支持退格，Ctrl-C 退出）
 *
 * 原理：WebSocket 是客户端主动往外连，不需要域名、不需要备案。
 * 连上后用 intents(1<<25) 订阅「私聊 / 群里 @」事件，你给机器人发一条消息，
 * 脚本从事件里取出 author.user_openid 打印出来，然后自己退出。
 *
 * 只依赖 Node 22+（内置 fetch 和默认启用的全局 WebSocket）。Node 18/20 需自行安装 ws/undici。
 */
import readline from 'node:readline';

const [appId] = process.argv.slice(2);

if (!appId) {
  console.error('用法: node openid-helper.mjs <AppID>');
  console.error('AppSecret 不要写在命令行：运行后按提示输入（不回显），或先设置环境变量 QQ_APP_SECRET。');
  process.exit(1);
}

/* 读一行敏感信息：终端里逐字符读、不回显；不是 TTY 就退回 readline */
function readHidden(prompt) {
  if (!process.stdin.isTTY) {
    return new Promise((resolve) => {
      process.stdout.write(prompt);
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question('', (answer) => {
        rl.close();
        resolve(answer);
      });
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    let buf = '';
    const stdin = process.stdin;
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\\u0003') {                       // Ctrl-C
          finish();
          process.stdout.write('\\n');
          process.exit(130);
        }
        if (ch === '\\r' || ch === '\\n') {           // 回车：结束输入
          finish();
          process.stdout.write('\\n');
          resolve(buf);
          return;
        }
        if (ch === '\\u007f' || ch === '\\b') {       // 退格
          if (buf.length) {
            buf = buf.slice(0, -1);
            process.stdout.write('\\b \\b');
          }
          continue;
        }
        if (ch < ' ') continue;                       // 其它控制字符忽略
        buf += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

let secret = String(process.env.QQ_APP_SECRET || '').trim();
if (!secret) {
  secret = String(await readHidden('AppSecret: ')).trim();
}
if (!secret) {
  console.error('✗ 没拿到 AppSecret，退出。');
  process.exit(1);
}

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API = 'https://api.sgroup.qq.com';
const INTENTS_GROUP_AND_C2C = 1 << 25;

async function main() {
  console.log('1/3 换取 access_token…');
  const tr = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: secret }),
  });
  const tj = await tr.json().catch(() => ({}));
  if (!tj.access_token) {
    console.error('✗ 换取 token 失败：' + JSON.stringify(tj));
    console.error('  检查 AppID / AppSecret 是否正确。');
    process.exit(1);
  }

  console.log('2/3 获取 WebSocket 网关…');
  const gr = await fetch(API + '/gateway', {
    headers: { authorization: 'QQBot ' + tj.access_token },
  });
  const gj = await gr.json().catch(() => ({}));
  if (!gj.url) {
    console.error('✗ 获取网关失败：' + JSON.stringify(gj));
    process.exit(1);
  }

  console.log('3/3 已连接，请现在用手机 QQ 给机器人发一条私聊消息…');
  console.log('    （60 秒内有效，收到后脚本会自己退出）');
  console.log('');

  const ws = new WebSocket(gj.url);
  let seq = null;
  let heartbeat = null;
  const timer = setTimeout(() => {
    console.error('✗ 超时：60 秒内没收到消息。');
    console.error('  确认机器人已开通「私聊消息」权限，并且是直接私聊它。');
    cleanup(1);
  }, 60000);

  function cleanup(code) {
    clearTimeout(timer);
    if (heartbeat) clearInterval(heartbeat);
    try { ws.close(); } catch (e) {}
    setTimeout(() => process.exit(code), 80);
  }

  ws.onopen = () => console.log('   连接已建立，等待鉴权…');

  ws.onmessage = (ev) => {
    let p2;
    try { p2 = JSON.parse(ev.data); } catch (e) { return; }
    if (p2.s) seq = p2.s;

    if (p2.op === 10) {
      ws.send(JSON.stringify({
        op: 2,
        d: {
          token: 'QQBot ' + tj.access_token,
          intents: INTENTS_GROUP_AND_C2C,
          shard: [0, 1],
          properties: { $os: 'linux', $browser: 'node', $device: 'node' },
        },
      }));
      // 心跳间隔以网关下发的 heartbeat_interval 为准（毫秒），
      // 夹在 5~60 秒之间：太短浪费，太长会被服务端判超时；脚本本身只等 60 秒。
      const hinted = Number(p2.d && p2.d.heartbeat_interval);
      const hbMs = Number.isFinite(hinted) && hinted >= 5000 ? Math.min(hinted, 60000) : 40000;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = setInterval(() => {
        try { ws.send(JSON.stringify({ op: 1, d: seq })); } catch (e) {}
      }, hbMs);
      return;
    }

    if (p2.op === 9) {
      console.error('✗ 鉴权失败：intents 没权限。去 q.qq.com 确认机器人开通了「私聊消息」事件。');
      cleanup(1);
      return;
    }

    if (p2.op !== 0 || !p2.t) return;

    if (p2.t === 'READY') {
      console.log('   鉴权通过，正在等你发消息…');
      return;
    }

    const d = p2.d || {};
    const author = d.author || {};
    const oid = author.user_openid || author.member_openid || d.user_openid || '';
    if (oid) {
      console.log('');
      console.log('==============================================');
      console.log('✅ 拿到了 OpenID：');
      console.log('');
      console.log('   ' + oid);
      console.log('');
      console.log('事件类型: ' + p2.t);
      console.log('==============================================');
      console.log('');
      console.log('把上面这串填进签到控制台 → 通知 → QQ 机器人的「OpenID」，保存即可。');
      cleanup(0);
      return;
    }

    console.log('   收到事件 ' + p2.t + '，不是消息事件，继续等…');
  };

  ws.onerror = () => console.error('   连接异常，继续等待…');
}

main().catch((e) => {
  console.error('✗ ' + (e && e.message ? e.message : e));
  process.exit(1);
});
`;

/** 本机脚本的 SHA-256：随脚本一起下发，用户下载后可以自己比对完整性 */
let _openidHelperSha = '';
async function openidHelperSha256() {
  if (_openidHelperSha) return _openidHelperSha;
  const buf = await crypto.subtle.digest('SHA-256', _enc.encode(QQ_OPENID_HELPER));
  _openidHelperSha = Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  return _openidHelperSha;
}

/* 通知配置存在 KV 里（加密），环境变量只作为「还没在页面配过」时的默认值 */
const NOTIFY_KEY = 'config';

function envNotifyDefaults(env) {
  const s = (k) => String(env?.[k] || '').trim();
  const cfg = {};
  if (s('TG_BOT_TOKEN') || s('TG_CHAT_ID')) {
    cfg.telegram = { enabled: true, token: s('TG_BOT_TOKEN'), chatId: s('TG_CHAT_ID'),
      // 四个渠道默认值统一为「只在失败时发」：三个 Cron 每天最多跑三轮，
      // 每轮都推汇总会刷屏，而且 10:20 那轮只有 Qoder，其它平台显示为空容易误解。
      onlyOnFailure: !/^(0|false|no)$/i.test(s('TG_ONLY_ON_FAILURE') || '1') };
  }
  if (s('QQ_APP_ID') || s('QQ_OPENID')) {
    cfg.qq = { enabled: true, appId: s('QQ_APP_ID'), secret: s('QQ_APP_SECRET'),
      openid: s('QQ_OPENID'), sandbox: /^(1|true|yes)$/i.test(s('QQ_SANDBOX')),
      onlyOnFailure: !/^(0|false|no)$/i.test(s('QQ_ONLY_ON_FAILURE') || '1') };
  }
  if (s('BARK_KEY')) {
    cfg.bark = {
      enabled: true,
      server: s('BARK_SERVER') || 'https://api.day.app',
      key: s('BARK_KEY'),
      sound: s('BARK_SOUND'),
      group: s('BARK_GROUP') || '签到',
      // 默认只在有失败时才推送，别每天刷屏；显式填 BARK_ONLY_ON_FAILURE=0 才会改成每次都发
      onlyOnFailure: !/^(0|false|no)$/i.test(s('BARK_ONLY_ON_FAILURE') || '1'),
    };
  }
  if (s('CF_EMAIL_ACCOUNT_ID') && s('CF_EMAIL_API_TOKEN') && s('CF_EMAIL_FROM') && s('CF_EMAIL_TO')) {
    cfg.email = {
      enabled: true,
      accountId: s('CF_EMAIL_ACCOUNT_ID'),
      apiToken: s('CF_EMAIL_API_TOKEN'),
      from: s('CF_EMAIL_FROM'),
      fromName: s('CF_EMAIL_FROM_NAME') || '签到控制台',
      to: s('CF_EMAIL_TO'),
      onlyOnFailure: !/^(0|false|no)$/i.test(s('CF_EMAIL_ONLY_ON_FAILURE') || '1'),
    };
  }
  return cfg;
}

/* 通知配置复用顶层 Base64 与 _deriveKey（命中 _masterKeyCache），并使用独立 HKDF info。 */
const nvB64 = b64encode;
const nvUnb64 = b64decode;
const nvKeyRaw = (masterKeyB64, salt, info = 'notify/v1/config') => _deriveKey(masterKeyB64, info, salt);

async function nvKey(env, salt, info = 'notify/v1/config') {
  // 新写入只用当前密钥，禁止回退到 MASTER_KEY_OLD
  const current = String((env && env.MASTER_KEY) || '').trim();
  if (!current) throw new Error('缺少 MASTER_KEY');
  return nvKeyRaw(current, salt, info);
}

async function nvSeal(env, obj, info = 'notify/v1/config') {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await nvKey(env, salt, info);
  // v2：把用途串作为 AAD，密文不能在不同用途的键之间挪用；v1 仍可读
  const algo = { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(info) };
  const ct = await crypto.subtle.encrypt(algo, key, new TextEncoder().encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 2, s: nvB64(salt), i: nvB64(iv), d: nvB64(ct) });
}

/** 依次用当前/历史密钥解密，并返回命中的密钥（迁移工具用） */
async function nvOpenDetailed(env, text, info = 'notify/v1/config') {
  const box = JSON.parse(text);
  let lastErr;
  for (const raw of masterKeyCandidates(env)) {
    try {
      const key = await nvKeyRaw(raw, nvUnb64(box.s), info);
      const algo = { name: 'AES-GCM', iv: nvUnb64(box.i) };
      if (Number(box.v) >= 2) algo.additionalData = new TextEncoder().encode(info);
      const pt = await crypto.subtle.decrypt(algo, key, nvUnb64(box.d));
      return { obj: JSON.parse(new TextDecoder().decode(pt)), key: raw };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('缺少可用的 MASTER_KEY');
}

async function nvOpen(env, text, info = 'notify/v1/config') {
  return (await nvOpenDetailed(env, text, info)).obj;
}

async function loadNotifyConfig(env) {
  try {
    const raw = await kvFor(env, 'notify:').get(NOTIFY_KEY);
    if (raw) return await nvOpen(env, raw);
  } catch {
    /* 解不开就当没配过 */
  }
  return envNotifyDefaults(env);
}

/** 保存配置时用：解不开就明确报错，不能静默回落到默认值再覆盖旧配置 */
async function loadNotifyConfigStrict(env) {
  const raw = await kvFor(env, 'notify:').get(NOTIFY_KEY);
  if (!raw) return envNotifyDefaults(env);
  try {
    return await nvOpen(env, raw);
  } catch {
    throw new Error('通知配置无法解密：MASTER_KEY 可能已更换。请重新填写通知配置后再保存。');
  }
}

async function saveNotifyConfig(env, cfg) {
  await kvFor(env, 'notify:').put(NOTIFY_KEY, await nvSeal(env, cfg));
}

/** 把配置收敛成「能直接发」的渠道对象 */
async function notifyChannels(env) {
  const cfg = await loadNotifyConfig(env);
  const ch = {};
  const str = (v) => String(v || '').trim();

  const t = cfg.telegram || {};
  if (t.enabled !== false && str(t.token) && str(t.chatId)) {
    ch.telegram = { token: str(t.token), chatId: str(t.chatId), onlyOnFailure: t.onlyOnFailure !== false };
  }

  const q = cfg.qq || {};
  if (q.enabled !== false && str(q.appId) && str(q.secret) && str(q.openid)) {
    ch.qq = {
      appId: str(q.appId),
      secret: str(q.secret),
      openid: str(q.openid),
      sandbox: !!q.sandbox,
      onlyOnFailure: q.onlyOnFailure !== false,
    };
  }

  const bk = cfg.bark || {};
  if (bk.enabled !== false && str(bk.key)) {
    ch.bark = {
      server: str(bk.server) || 'https://api.day.app',
      key: str(bk.key),
      sound: str(bk.sound),
      group: str(bk.group) || '签到',
      // 未显式关闭就按「只在失败时发」处理，这是默认行为
      onlyOnFailure: bk.onlyOnFailure !== false,
    };
  }

  const em = cfg.email || {};
  if (em.enabled !== false && str(em.accountId) && str(em.apiToken) && str(em.from) && str(em.to)) {
    ch.email = {
      accountId: str(em.accountId),
      apiToken: str(em.apiToken),
      from: str(em.from),
      fromName: str(em.fromName) || '签到控制台',
      to: str(em.to),
      onlyOnFailure: em.onlyOnFailure !== false,
    };
  }

  return ch;
}

/** 给前端看：密码类字段只回「有没有配」，不回明文 */
async function notifyConfigForUi(env) {
  const raw = await kvFor(env, 'notify:').get(NOTIFY_KEY);
  let cfg;
  if (raw) {
    try { cfg = await nvOpen(env, raw); } catch { cfg = envNotifyDefaults(env); }
  } else {
    cfg = envNotifyDefaults(env);
  }
  const mask = (v) => (v ? '已配置' : '');
  const t = cfg.telegram || {};
  const q = cfg.qq || {};
  const bk = cfg.bark || {};
  const em = cfg.email || {};
  return {
    telegram: { enabled: t.enabled !== false, token: mask(t.token), chatId: t.chatId || '', tokenSet: !!t.token,
      onlyOnFailure: t.onlyOnFailure !== false },
    qq: {
      enabled: q.enabled !== false,
      appId: q.appId || '', secret: mask(q.secret), secretSet: !!q.secret,
      openid: q.openid || '', sandbox: !!q.sandbox,
      onlyOnFailure: q.onlyOnFailure !== false,
    },
    bark: {
      enabled: bk.enabled !== false,
      server: bk.server || '', key: mask(bk.key), keySet: !!bk.key,
      sound: bk.sound || '', group: bk.group || '',
      onlyOnFailure: bk.onlyOnFailure !== false,
    },
    email: {
      enabled: em.enabled !== false,
      accountId: em.accountId || '', apiToken: mask(em.apiToken), apiTokenSet: !!em.apiToken,
      from: em.from || '', fromName: em.fromName || '', to: em.to || '',
      onlyOnFailure: em.onlyOnFailure !== false,
    },
    fromEnv: !raw,
  };
}

async function notifyFetch(url, { method = 'POST', headers = {}, body, timeout = NOTIFY_TIMEOUT } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (r.status >= 300 && r.status < 400) {
      throw new Error('通知渠道返回重定向（HTTP ' + r.status + '），已拒绝跟随');
    }
    const text = await readResponseTextBounded(r, 128 * 1024);
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    return { status: r.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/* ---- Telegram ---- */
async function sendTelegram(cfg, text) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(String(cfg.token || ''))) {
    throw new Error('Telegram Bot Token 格式无效');
  }
  const r = await notifyFetch('https://api.telegram.org/bot' + cfg.token + '/sendMessage', {
    headers: { 'content-type': 'application/json' },
    body: { chat_id: cfg.chatId, text: clipNotifyText(text, 3500), disable_web_page_preview: true },
  });
  if (r.status >= 400 || r.json.ok === false) {
    throw new Error('Telegram HTTP ' + r.status + '：' + (r.json.description || r.text.slice(0, 120)));
  }
}

/* ---- QQ 官方机器人（HTTP 主动消息，不走 WebSocket） ---- */

async function qqAccessToken(env, cfg) {
  const kvKey = 'notify:qq_token';
  const info = 'notify/v1/qq-token';
  try {
    if (env && env.KV) {
      const raw = await env.KV.get(kvKey);
      if (raw) {
        let cached = null;
        try {
          const parsed = JSON.parse(raw);
          // 只接受带密文字段 d 的 v1/v2 信封；nvSeal 现在写 v2（AAD 绑定用途），
          // 遗留的明文 JSON 不再被当作缓存，否则有 KV 写权限的人可以注入任意 token。
          cached = parsed && (parsed.v === 1 || parsed.v === 2) && parsed.d ? await nvOpen(env, raw, info) : null;
        } catch {
          cached = null;
        }
        if (cached && cached.appId === cfg.appId && cached.exp > Date.now()) return cached.token;
      }
    }
  } catch (e) { /* KV 读取失败就继续换 token */
    warnThrottled(env, 'notify.qq_token_read', 'notify.qq_token_read_failed', e);
  }

  const r = await notifyFetch('https://bots.qq.com/app/getAppAccessToken', {
    headers: { 'content-type': 'application/json' },
    body: { appId: cfg.appId, clientSecret: cfg.secret },
  });
  const token = r.json.access_token || r.json.accessToken;
  if (r.status >= 400 || !token) {
    throw new Error('QQ 换 access_token 失败 HTTP ' + r.status + '：' + r.text.slice(0, 140));
  }
  const ttl = Number(r.json.expires_in || r.json.expiresIn || 7200);
  const entry = { appId: cfg.appId, token, exp: Date.now() + Math.max(60, ttl - 120) * 1000 };
  try {
    if (env && env.KV) await env.KV.put(kvKey, await nvSeal(env, entry, info), { expirationTtl: Math.max(120, ttl) });
  } catch (e) { /* 缓存写入失败不影响本次发送 */
    warnThrottled(env, 'notify.qq_token_write', 'notify.qq_token_write_failed', e);
  }
  return token;
}

async function sendQQ(env, cfg, text, { alert = false } = {}) {
  // QQ 官方机器人：HTTP 主动消息（WebSocket 只用于接收事件，发消息用不上）
  // 官方对主动消息有严格频次限制：默认每天最多 3 条，可用 QQ_DAILY_LIMIT 调整
  text = clipNotifyText(text, 1500);
  // 告警使用独立计数：未认证的登录失败不能吃掉真实签到通知的每日配额
  const capKey = (alert ? 'notify:qq_alert_sent:' : 'notify:qq_sent:') + bjDay();
  const cap = Math.max(1, Number(env?.QQ_DAILY_LIMIT) || 3);
  const send = async () => {
    let sent = 0;
    try { sent = Number(await env?.KV?.get(capKey)) || 0; } catch (e) { /* 读不到就按 0 算，但留痕便于发现 KV 故障 */
      warnThrottled(env, 'notify.qq_cap_read', 'notify.qq_cap_read_failed', e);
    }
    if (sent >= cap) throw new Error(`QQ 今日已发送 ${sent} 条，达到上限 ${cap}，已跳过`);
    const token = await qqAccessToken(env, cfg);
    // 换 token 期间可能已有别的发送方推进了计数：发送前再读一次，避免突破每日上限。
    let latest = sent;
    try { latest = Math.max(latest, Number(await env?.KV?.get(capKey)) || 0); } catch (e) { /* 读不到就按本地值 */
      warnThrottled(env, 'notify.qq_cap_read', 'notify.qq_cap_read_failed', e);
    }
    if (latest >= cap) throw new Error(`QQ 今日已发送 ${latest} 条，达到上限 ${cap}，已跳过`);
    const base = cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
    const r = await notifyFetch(base + '/v2/users/' + encodeURIComponent(cfg.openid) + '/messages', {
      headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token },
      body: { content: text, msg_type: 0 },
    });
    if (r.status >= 400) {
      throw new Error('QQ 发送失败 HTTP ' + r.status + '：' + (r.json.message || r.text.slice(0, 140)));
    }
    try { await env.KV.put(capKey, String(latest + 1), { expirationTtl: 172800 }); } catch (e) { /* 计数失败不影响发送 */
      warnThrottled(env, 'notify.qq_cap_write', 'notify.qq_cap_write_failed', e);
    }
  };
  // 计数 + 发送 + 自增放在同一把锁里，避免并发时突破每日上限；TTL 60s 覆盖取 token + 发消息 + KV 重试耗时
  const locked = await withKvLock(env?.KV, (alert ? 'qq-alert-cap:' : 'qq-cap:') + bjDay(), send, 60000);
  if (locked.busy) throw new Error('QQ 推送正在发送，已跳过本次');
}

/* ---- Bark（iOS 推送）：POST JSON 到 /push，server 默认官方 api.day.app，支持自建服务器 ---- */
/** Bark 只允许公网 https：挡掉 localhost、内网 IP、尾随点、常见通配 DNS 等 */
function isPublicHttpsUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return false;

  // IPv6 的 URL.hostname 带方括号，统一展开后按段精确校验
  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = expandIpv6(host.slice(1, -1));
    if (!groups) return false;
    const g = groups.map((x) => parseInt(x, 16));
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0) {
      if (g[5] === 0) return false;                               // ::/96 含 ::、::1 与 IPv4 兼容地址
      if (g[5] === 0xffff) return false;                          // ::ffff:0:0/96 IPv4-mapped
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) return false;         // NAT64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // 100::/64 discard
    if (g[0] === 0x2002) return false;                            // 6to4
    if (g[0] === 0x2001 && g[1] === 0) return false;              // 2001::/32 Teredo
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false;         // 2001:db8::/32 documentation
    if ((g[0] & 0xfe00) === 0xfc00) return false;                 // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return false;                 // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return false;                 // ff00::/8 multicast
    return true;
  }

  // 十进制/十六进制形式的 IPv4 主机名
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return false;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const parts = m.slice(1).map(Number);
    if (parts.some((p) => p > 255)) return false;
    // 前导零可能被解释为八进制，直接拒绝
    if (m.slice(1).some((p) => p.length > 1 && p.startsWith('0'))) return false;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;      // CGNAT
    if (a === 169 && b === 254) return false;                // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;                              // multicast / reserved
  }

  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (/\.(local|internal|metadata|home\.arpa|test|invalid|example)$/i.test(host)) return false;
  if (/(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|traefik\.me)$/i.test(host)) return false;
  return true;
}

async function sendBark(cfg, title, body) {
  const rawBase = String(cfg.server || 'https://api.day.app').trim();
  if (!isPublicHttpsUrl(rawBase)) throw new Error('Bark 服务器不是公网 https 地址，已拒绝发送');
  const parsedBase = new URL(rawBase);
  if (parsedBase.search || parsedBase.hash) throw new Error('Bark 服务器地址不能包含查询参数或锚点');
  const base = rawBase.replace(/\/+$/, '');
  const payload = { title, body: clipNotifyText(body, 2000), device_key: cfg.key };
  if (cfg.sound) payload.sound = cfg.sound;
  if (cfg.group) payload.group = cfg.group;
  const r = await notifyFetch(base + '/push', {
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
  const code = r.json && r.json.code;
  if (r.status >= 400 || (code != null && code !== 200 && code !== 0)) {
    throw new Error('Bark 发送失败 HTTP ' + r.status + '：' + (r.json.message || r.text.slice(0, 140)));
  }
}

/* ---- Cloudflare Email Service（REST API，不需要 Workers send_email 绑定）----
 * 前提（一次性，在 Cloudflare 控制台做，和建 Telegram 机器人一样，不是 Worker 绑定）：
 *   1. Compute > Email Service > Email Sending > Onboard Domain，把发件域名接进来
 *   2. 免费版只能发到「已验证的收件地址」，到 Email Routing 里加一个收件地址并验证
 *   3. My Profile > API Tokens 建一个有 Email Sending: Edit 权限的 Token
 * 账号 ID / Token / 收发地址都存在这份通知配置的 KV 里，不占用 wrangler 的环境变量面板。 */
async function sendCloudflareEmail(cfg, subject, text) {
  if (!isEmailAddress(cfg.from) || !isEmailAddress(cfg.to)) {
    throw new Error('邮箱 from/to 格式不正确（只允许单个地址，不能含换行或逗号）');
  }
  text = clipNotifyText(text, 10000);
  const html = '<pre class="db-pre">'
    + String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + '</pre>';
  // fromName 是管理员手填的：去掉换行与尖括号/引号，避免被拼进邮件头造成注入
  const fromName = String(cfg.fromName || '').replace(/[\r\n<>"]/g, ' ').trim().slice(0, 64);
  const fromAddr = fromName ? `${fromName} <${cfg.from}>` : cfg.from;
  const r = await notifyFetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/email/sending/send`,
    {
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiToken },
      body: { to: cfg.to, from: fromAddr, subject, html, text: String(text) },
    }
  );
  if (r.status >= 400 || r.json.success === false) {
    const err = (r.json.errors && r.json.errors[0]) || {};
    const hint =
      {
        10204: '发件域名还没在 Email Service 里完成 Onboard Domain',
        10208: '免费版只能发到已验证的收件地址，去 Email Routing 加一个并验证',
        10101: 'API Token 不对或已失效',
        10102: 'Token 缺少 Email Sending 权限',
        10206: '发件域名还在配置中，稍后再试',
      }[err.code] || '';
    throw new Error(
      'Cloudflare 邮件发送失败 HTTP ' + r.status + '：' + (err.message || r.text.slice(0, 140)) + (hint ? '（' + hint + '）' : '')
    );
  }
}

/* ---- 汇总文本 ---- */
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const isEmailAddress = (v) => EMAIL_RE.test(String(v || '').trim());
const clipNotifyText = (text, max) => {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(0, max - 20) + '\n…（内容过长，已截断）';
};

/* 统一状态口径：通知、统计、页面共用同一套映射，避免同一天两处数字对不上。
   成功=checked；已处理=already/skipped；待处理=冷却/无活动/待开放等非故障状态；
   失败只有 error/token_dead。 */
const STATE_SUCCESS = new Set(['checked']);
const STATE_DONE = new Set(['already', 'skipped']);
const STATE_FAIL = new Set(['error', 'token_dead']);

function tally(d) {
  const rs = Array.isArray(d?.results) ? d.results : [];
  let ok = 0, skip = 0, bad = 0, avail = 0, pending = 0;
  for (const r of rs) {
    const st = String(r?.state || '');
    if (STATE_SUCCESS.has(st)) ok++;
    else if (STATE_DONE.has(st)) skip++;
    else if (st === 'available') avail++;
    else if (STATE_FAIL.has(st)) bad++;
    else pending++;
  }
  return { ok, skip, bad, avail, pending, total: rs.length };
}

/**
 * 汇总一次运行结果：总体/各平台的成功率、失败率，以及具体失败账户的名字+原因。
 * 失败账户优先展示，不会被「只取前 N 条」的截断规则挤掉——这是之前的隐藏问题：
 * 如果失败账户排在结果数组后面，截断会先显示成功的、把失败的漏掉。
 */
function summarizeResult(result) {
  const lines = [];
  const at = String(result.at || '').replace(' +08:00', '');
  lines.push('📋 签到完成 · ' + (at ? at.slice(5, 16).replace('T', ' ') : ''));

  let anyBad = false;
  let totalDone = 0, totalBad = 0, totalAll = 0, totalPending = 0, totalAvail = 0;
  const failedAccounts = [];
  const platformStats = [];

  const overallLineIndex = lines.length;
  lines.push(''); // 占位，最后回填总体成功率/失败率

  for (const key of PLATFORM_KEYS) {
    const d = result[key];
    const name = PLATFORM_LABEL[key];
    if (!d) continue;
    if (d.error) {
      lines.push(`${name}  ❌ ${String(d.error).slice(0, 90)}`);
      anyBad = true;
      platformStats.push({ name, error: String(d.error) });
      continue;
    }
    const t = tally(d);
    if (!t.total) { lines.push(`${name}  — 没有账号`); continue; }
    const mark = t.bad ? '⚠️' : (t.avail || t.pending ? '⏳' : '✅');
    if (t.bad) anyBad = true;
    // 分子用「已处理」= 新签 + 今日已签；否则全是已签时会显示成 0/1，看着像失败
    const done = t.ok + t.skip;
    totalDone += done;
    totalBad += t.bad;
    totalAll += t.total;
    totalPending += t.pending;
    totalAvail += t.avail;
    const rate = t.total ? Math.round((done / t.total) * 1000) / 10 : 0;
    const failRate = t.total ? Math.round((t.bad / t.total) * 1000) / 10 : 0;
    platformStats.push({ name, done, total: t.total, rate, failRate, bad: t.bad, pending: t.pending });
    const extra = [];
    if (t.ok) extra.push(`新签 ${t.ok}`);
    if (t.skip) extra.push(`已签 ${t.skip}`);
    if (t.avail) extra.push(`可领取 ${t.avail}`);
    if (t.pending) extra.push(`待处理 ${t.pending}`);
    if (t.bad) extra.push(`失败 ${t.bad}`);
    // 只有「全部是新签」时才不写后缀；其余情况都说明清楚
    const suffix = extra.length > 1 || t.avail || t.skip || t.pending || t.bad ? ' · ' + extra.join(' · ') : '';
    lines.push(`${name}  ${mark} ${done}/${t.total} · 成功率 ${rate}%${suffix}`);

    const rows = d.results || [];
    const failRows = rows.filter((r) => r && STATE_FAIL.has(String(r.state || '')));
    const okRows = rows.filter((r) => r && r.state === 'checked');
    // 失败的账户永远优先列出，不受「只取前几条」截断影响
    for (const r of failRows.slice(0, 8)) {
      const reason = String(r.msg || r.state || '未知原因').slice(0, 60);
      lines.push('   · ⚠️ ' + (r.label || r.id || '账号') + ' ' + reason);
      failedAccounts.push({ platform: name, label: r.label || r.id || '账号', state: r.state, msg: reason });
    }
    if (failRows.length > 8) lines.push('   · …还有 ' + (failRows.length - 8) + ' 个失败账号');
    for (const r of okRows.slice(0, 3)) {
      if (r.msg) lines.push('   · ' + (r.label || r.id || '账号') + ' ' + String(r.msg).slice(0, 60));
    }
    if (okRows.length > 3) lines.push('   · …还有 ' + (okRows.length - 3) + ' 个成功账号');
  }

  const overallRate = totalAll ? Math.round((totalDone / totalAll) * 1000) / 10 : 0;
  const overallFailRate = totalAll ? Math.round((totalBad / totalAll) * 1000) / 10 : 0;
  lines[overallLineIndex] = totalAll
    ? `总体 ${totalDone}/${totalAll} · 成功率 ${overallRate}% · 失败率 ${overallFailRate}%`
      + (totalAvail ? ` · 可领取 ${totalAvail}` : '')
      + (totalPending ? ` · 待处理 ${totalPending}` : '')
    : '今天所有平台都没有账号';

  if (anyBad) lines.push('', '需要处理的部分可以打开控制台看一眼。');
  return {
    text: lines.join('\n'),
    totalDone, totalBad, totalAll,
    overallRate, overallFailRate,
    anyBad, failedAccounts, platformStats,
  };
}

/** 兼容旧调用：只要文本 */

async function notifyRun(env, result, only = null, { failuresFresh = true } = {}) {
  const ch = await notifyChannels(env);
  if (only && only.length) {
    for (const k of Object.keys(ch)) if (!only.includes(k)) delete ch[k];
  }
  if (!ch.telegram && !ch.qq && !ch.bark && !ch.email) return { skipped: true, sent: 0 };

  const summary = summarizeResult(result);
  const text = summary.text;
  const jobs = [];
  const skippedOnSuccess = [];
  // 通知失败重试一次：网络抖动/5xx 值得再试；4xx 是配置问题，重试只会重复失败
  const retryOnce = (fn) => fn().catch((e) => {
    const msg = String(e && e.message || e);
    if (/HTTP 4\d\d/.test(msg) || /达到上限|正在发送|已跳过/.test(msg)) throw e;
    return new Promise((r) => setTimeout(r, 800)).then(fn);
  });
  // failuresFresh=false 表示这些失败今天已经推送过（例如 08:40 的补跑又失败），
  // 「只在失败时发」的渠道就不再重复推，避免同一天同一问题刷屏。
  const sendFail = summary.anyBad && failuresFresh;
  if (ch.telegram) {
    if (!ch.telegram.onlyOnFailure || sendFail) {
      jobs.push(retryOnce(() => sendTelegram(ch.telegram, text)).then(() => null, (e) => 'Telegram：' + (e.message || e)));
    } else {
      skippedOnSuccess.push('telegram');
    }
  }
  if (ch.qq) {
    if (!ch.qq.onlyOnFailure || sendFail) {
      jobs.push(retryOnce(() => sendQQ(env, ch.qq, text)).then(() => null, (e) => 'QQ：' + (e.message || e)));
    } else {
      skippedOnSuccess.push('qq');
    }
  }

  const mark = summary.anyBad ? '⚠️' : '✅';
  const title = mark + ' 签到完成 · ' + summary.totalDone + '/' + summary.totalAll
    + (summary.totalAll ? ' · 成功率 ' + summary.overallRate + '%' : '');

  // Bark / 邮箱默认「只在有失败时才发」，省得每天刷屏；全部成功就安静跳过，不算错误
  if (ch.bark) {
    if (!ch.bark.onlyOnFailure || sendFail) {
      jobs.push(retryOnce(() => sendBark(ch.bark, title, text)).then(() => null, (e) => 'Bark：' + (e.message || e)));
    } else {
      skippedOnSuccess.push('bark');
    }
  }
  if (ch.email) {
    if (!ch.email.onlyOnFailure || sendFail) {
      jobs.push(retryOnce(() => sendCloudflareEmail(ch.email, title, text)).then(() => null, (e) => '邮箱：' + (e.message || e)));
    } else {
      skippedOnSuccess.push('email');
    }
  }

  const outcomes = await Promise.all(jobs);
  const errors = outcomes.filter(Boolean).map((e) => redactNotifyError(env, e, ch));
  const out = errors.length ? { errors } : { ok: true, channels: Object.keys(ch) };
  // sent = 真正送达的渠道数；调用方据此决定是否落失败去重标记
  out.sent = outcomes.length - errors.length;
  if (skippedOnSuccess.length) out.skippedOnSuccess = skippedOnSuccess;
  return out;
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

/**
 * 手动签到（平台「立即签到」/ 单账号「签到、重签」）也要能推送失败。
 * 之前只有 /api/run-all 和 cron 会通知，所以手动跑出来的「签到失败」不会发 Bark/邮件。
 * 这里只处理 error / token_dead，并且同一账号当天只推一次，避免反复点「重签」刷屏。
 */
/**
 * 失败推送去重（只读）：同一平台、同一账号、同一天只推送一次。
 * 返回 { fresh, keys }：fresh 是本次还没推送过的失败条数，keys 是待落盘的标记。
 * 标记不在这里写：必须等至少一个渠道真正发出去之后由 commitFailureMarks 落盘，
 * 否则「签到失败 + 通知渠道抖动」这一最需要提醒的场景会静默丢掉当天唯一的一次提醒。
 */
async function collectFreshFailures(env, result) {
  const day = bjDay();
  const store = kvFor(env, 'notify:');
  let fresh = 0;
  const keys = [];
  const seen = async (key) => {
    // 读去重标记失败时 fail-open（视为未推过），避免 KV 抖动静默吞掉失败提醒
    try { return !!(await store.get(key)); } catch { return false; }
  };
  for (const [platform] of platformModules(env)) {
    const d = result && result[platform];
    if (!d) continue;
    const rows = Array.isArray(d.results) ? d.results : [];
    for (const r of rows) {
      if (!r || !STATE_FAIL.has(String(r.state || ''))) continue;
      const id = String(r.id || '').trim();
      if (!id) { fresh++; continue; }
      const key = 'fail:' + platform + ':' + id + ':' + day;
      if (await seen(key)) continue;
      keys.push(key);
      fresh++;
    }
    // 平台整体失败（runAll 里的 d.error）没有账号行，用平台级 key 去重
    if (d.error) {
      const key = 'fail:' + platform + ':__platform__:' + day;
      if (!(await seen(key))) {
        keys.push(key);
        fresh++;
      }
    }
  }
  return { fresh, keys };
}

/** 至少一个通知渠道发送成功后才落去重标记 */
async function commitFailureMarks(env, keys) {
  const store = kvFor(env, 'notify:');
  for (const key of keys || []) {
    await store.put(key, '1', { expirationTtl: 3 * 86400 }).catch(() => null);
  }
}

async function notifyManualFailure(env, platform, res) {
  let data;
  try {
    data = await res.json();
  } catch {
    return;
  }
  // 平台级失败（整个 /api/run 直接返回 {error}）没有账号行，也要能推送
  let rows;
  if (data && typeof data === 'object' && data.error && !data.results) {
    rows = [{ id: '__platform__', label: platform, state: 'error', msg: String(data.error) }];
  } else {
    rows = Array.isArray(data)
      ? data
      : (Array.isArray(data && data.results) ? data.results : [data]);
  }
  const bad = rows.filter((r) => r && STATE_FAIL.has(String(r.state || '')));
  if (!bad.length) return;

  const result = {
    at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    [platform]: { results: bad },
  };
  // 同一账号当天已经推过就不再重复（反复点「重签」不会刷屏）；
  // 标记在至少一个渠道发送成功后才落盘，发送失败时下一轮还能再提醒一次。
  const pending = await collectFreshFailures(env, result);
  if (!pending.fresh) return;
  const n = await notifyRun(env, result);
  if (n && n.sent > 0) await commitFailureMarks(env, pending.keys);
}

/* ------------------------------------------------------------------ */
/* 积分统计                                                            */
/*                                                                     */
/* 数据来自各模块签到后写的按天统计键（旧版整月键继续兼容），这里只做聚合， */
/* 不再回查平台接口，所以打开统计页不会消耗任何签到配额。                */
/* ------------------------------------------------------------------ */

const STAT_PLATFORMS = PLATFORMS.map((p) => ({ key: p.key, name: p.label }));

/* 成功 / 失败 / 其它（无活动、冷却）三类，成功率只算前两类 */
const STAT_OK = new Set([...STATE_SUCCESS, ...STATE_DONE]);
const STAT_FAIL = STATE_FAIL;

function dayRange(days, end = bjDay()) {
  const out = [];
  const base = Date.parse(end + 'T00:00:00Z');
  for (let i = days - 1; i >= 0; i--) {
    out.push(new Date(base - i * 86400e3).toISOString().slice(0, 10));
  }
  return out;
}

async function readStatMonth(env, platform, month) {
  try {
    const raw = await env.KV.get(`${platform}:stat:${month}`);
    return raw ? JSON.parse(raw) || {} : {};
  } catch (e) {
    // 统计是旁路，读坏了不能把整页拖垮；但返回 null（区别于「确实没有数据」），
    // 让 buildStats 把结果标成不完整且不写入缓存，避免把故障当成真零值缓存 2 分钟。
    logEvent(env, 'warn', 'stats.read_failed', { platform, month, error: String((e && e.message) || e) });
    recordMetric(env, 'stats_error', [platform, 'read'], [1]);
    return null;
  }
}

/**
 * 写入跨平台月度聚合统计键 stat:all:YYYY-MM（5 平台 × 整月合为一键，30 天最多读 2 个键）。
 * 结构：{ [day]: { [platform]: { __at, [id]: [state, points, balance, label] } } }，
 * 每个平台桶带 __at，供 buildStats 与分平台日键按时间戳合并（避免陈旧快照盖掉新数据）。
 */
async function writeStatAllDay(env, platform, day, rows) {
  if (!env || !env.KV || !platform || !rows || !rows.length) return;
  const month = String(day).slice(0, 7);
  const key = 'stat:all:' + month;
  const apply = async () => {
    let all = {};
    const raw = await env.KV.get(key);
    if (raw) {
      let parsed;
      try { parsed = JSON.parse(raw); } catch { throw new Error('stat:all 月键 JSON 损坏'); }
      all = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    }
    const dayBox = all[day] && typeof all[day] === 'object' ? all[day] : (all[day] = {});
    const box = dayBox[platform] && typeof dayBox[platform] === 'object' ? dayBox[platform] : {};
    for (const r of rows) {
      const pt = Number(r.points ?? r.lastCredit ?? 0) || 0;
      const bal = r.credits == null ? NaN : Number(r.credits);
      const label = String(r.label || '').slice(0, 40);
      const prev = box[r.id];
      const prevPt = prev ? Number(prev[1]) || 0 : 0;
      const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
      const balNow = Number.isFinite(bal) ? Math.round(bal * 100) / 100 : null;
      box[r.id] = [
        mergeStatState(prev ? prev[0] : '', r.state),
        Math.max(prevPt, pt),
        balNow == null ? prevBal : balNow,
        label || (prev ? prev[3] || '' : ''),
      ];
    }
    box.__at = Date.now();
    dayBox[platform] = box;
    await env.KV.put(key, JSON.stringify(all), { expirationTtl: STAT_TTL });
  };
  let locked = { busy: true };
  let failed = null;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 80 * (1 << attempt) + Math.random() * 80));
      locked = await withKvLock(env.KV, key, apply, 15000);
      if (!locked.busy) break;
    }
  } catch (e) {
    failed = e;
  }
  if (failed || locked.busy) {
    // 不能静默：月度聚合会停留在旧快照，buildStats 只对最近 3 天及缺失日期回读分平台日键；
    // 写失败/抢锁失败本身必须可观测，否则这类「某天少一个平台」的漏数据永远查不到原因。
    logEvent(env, 'warn', failed ? 'stats.all_write_failed' : 'stats.all_lock_busy', {
      platform,
      month,
      error: failed ? String((failed && failed.message) || failed) : '',
    });
    recordMetric(env, 'stats_error', [platform, failed ? 'all_write' : 'all_busy'], [1]);
  }
}

/** 读取跨平台月度聚合键 stat:all:YYYY-MM；读失败/JSON 损坏返回 null（区别于「确实没有数据」的 {}） */
async function readStatAllMonth(env, month) {
  try {
    const raw = await env.KV.get('stat:all:' + month);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    logEvent(env, 'warn', 'stats.read_failed', { platform: 'all', month, error: String((e && e.message) || e) });
    recordMetric(env, 'stats_error', ['all', 'read'], [1]);
    return null;
  }
}

/** 新格式：stat:YYYY-MM-DD = { [id]: [state, points, balance, label], __at } */
async function readStatDay(env, platform, day) {
  try {
    const raw = await env.KV.get(`${platform}:stat:${day}`);
    return raw ? JSON.parse(raw) || {} : {};
  } catch (e) {
    logEvent(env, 'warn', 'stats.read_failed', { platform, day, error: String((e && e.message) || e) });
    recordMetric(env, 'stats_error', [platform, 'read'], [1]);
    return null;
  }
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * 统计写入抢不到整月锁时留下的按天 delta。
 * 正常路径不会产生这些键；只有并发冲突才会写，读取时按时间先后合并回来。
 */
async function readStatDeltas(env, platform, days) {
  const prefix = platform + ':statd:';
  // 无冲突脏标记时跳过 list（正常路径 99.9% 无 delta，省下 5 次 list/次）
  try {
    const dirty = await env.KV.get(prefix + 'dirty');
    if (!dirty) return [];
  } catch (e) { /* 读失败兜底走 list，但要留痕：dirty 读失败会放大成每次冷读都 list */
    warnThrottled(env, 'stats.dirty_read:' + platform, 'stats.dirty_read_failed', e, { platform });
  }
  const keys = [];
  try {
    let cursor;
    do {
      const r = await env.KV.list({ prefix, cursor });
      for (const k of r.keys) {
        const rest = String(k.name).slice(prefix.length);
        const day = rest.split(':')[0];
        if (days.has(day)) {
          keys.push(k.name);
          if (keys.length >= 200) break;
        }
      }
      cursor = r.list_complete || keys.length >= 200 ? null : r.cursor;
    } while (cursor);
  } catch (e) {
    warnThrottled(env, 'stats.delta_list:' + platform, 'stats.delta_list_failed', e, { platform });
    return [];
  }
  if (!keys.length) return [];
  const vals = await runPool(keys, 5, async (k) => {
    const raw = await env.KV.get(k).catch((e) => {
      warnThrottled(env, 'stats.delta_get:' + platform, 'stats.delta_read_failed', e, { platform });
      return null;
    });
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw);
      if (obj && Array.isArray(obj.rows)) { obj._key = k; return obj; }
    } catch (e) { /* 损坏的 delta 跳过 */
      warnThrottled(env, 'stats.delta_parse:' + platform, 'stats.delta_corrupt', e, { platform });
    }
    return null;
  });
  return vals
    .filter(Boolean)
    .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
}

/* 统计结果缓存 2 分钟：签到后统计页会被反复打开，不必每次都重读几百个 KV 键。
   recordStats 写入时会清掉缓存，保证签到后第一次请求拿到最新数据。 */
/* 统计缓存同样按 KV 命名空间隔离，避免不同环境相互影响 */
const _statsCaches = new WeakMap();
function statsCacheOf(env) {
  const key = env && (env.KV || env[ROOT_KV]);
  if (!key) return null;
  let m = _statsCaches.get(key);
  if (!m) {
    m = new Map();
    _statsCaches.set(key, m);
  }
  return m;
}
function invalidateStatsCache(env) {
  const m = statsCacheOf(env);
  if (m) m.clear();
}

async function buildStats(env, days) {
  if (!env.KV) throw new Error('未绑定 KV：统计需要 KV 命名空间');
  const n = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 30);
  const cacheKey = String(n);
  const statsCache = statsCacheOf(env);
  const cached = statsCache && statsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 120000 && cached.value && !cached.value.partial) {
    return cached.value;
  }
  let degraded = false;
  const list = dayRange(n);
  const months = Array.from(new Set(list.map((d) => d.slice(0, 7))));
  const recentSet = new Set(list.slice(-3));

  // 1) 先读跨平台月度聚合键 stat:all:YYYY-MM：30 天最多 2 个键，
  //    取代原先「每天一个 stat:all:YYYY-MM-DD」的 30 次读取。
  const monthAgg = {};
  await runPool(months, 5, async (m) => {
    const agg = await readStatAllMonth(env, m);
    if (agg === null) { degraded = true; monthAgg[m] = {}; }
    else monthAgg[m] = agg;
  });

  const boxes = {};
  const dayAt = {};
  for (const p of STAT_PLATFORMS) {
    boxes[p.key] = {};
    dayAt[p.key] = {};
    for (const m of months) boxes[p.key][m] = {};
  }
  const haveDay = {};
  const mergeDayBucket = (platform, day, bucket) => {
    if (!bucket || typeof bucket !== 'object') return false;
    const ids = Object.keys(bucket).filter((k) => k !== '__at');
    if (!ids.length) return false;
    const month = day.slice(0, 7);
    const box = boxes[platform][month] || (boxes[platform][month] = {});
    const target = box[day] || (box[day] = {});
    const at = Number(bucket.__at) || 0;
    const prevAt = dayAt[platform][day] || 0;
    // 已经合并过更新的来源（例如月度聚合比陈旧的分平台日键新）时，旧来源只补积分最大值，
    // 不覆盖状态/余额/备注，避免「聚合已有新数据又被旧快照盖回去」。
    const preferNew = at >= prevAt;
    for (const id of ids) {
      const row = bucket[id];
      if (!Array.isArray(row)) continue;
      const prev = target[id];
      const prevPt = prev ? Number(prev[1]) || 0 : 0;
      const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
      const balNow = row[2] == null ? null : Number(row[2]);
      const nextState = preferNew
        ? mergeStatState(prev ? prev[0] : '', row[0])
        : (prev ? prev[0] : String(row[0] || ''));
      target[id] = [
        nextState,
        Math.max(prevPt, Number(row[1]) || 0),
        preferNew && Number.isFinite(balNow) ? balNow : prevBal,
        (preferNew ? String(row[3] || '') : '') || (prev ? prev[3] || '' : ''),
      ];
    }
    if (at && at >= prevAt) dayAt[platform][day] = at;
    haveDay[platform + '|' + day] = true;
    return true;
  };

  // 2) 合并月度聚合里的数据；历史日期直接信月度聚合，只有缺失平台/日期才回退旧来源。
  for (const p of STAT_PLATFORMS) {
    for (const d of list) {
      const m = d.slice(0, 7);
      const dayBox = monthAgg[m] && monthAgg[m][d];
      const bucket = dayBox && typeof dayBox === 'object' ? dayBox[p.key] : null;
      mergeDayBucket(p.key, d, bucket);
    }
  }

  // 3) 旧整月键 platform:stat:YYYY-MM 只在对应月份存在未命中月度聚合的日期时惰性读取
  //    （兼容旧格式历史数据，正常情况下完全不读）。
  const missingByMonth = new Map();
  for (const p of STAT_PLATFORMS) {
    for (const d of list) {
      if (haveDay[p.key + '|' + d]) continue;
      const m = d.slice(0, 7);
      const tag = p.key + '|' + m;
      if (!missingByMonth.has(tag)) missingByMonth.set(tag, { platform: p.key, month: m });
    }
  }
  if (missingByMonth.size) {
    await runPool(Array.from(missingByMonth.values()), 5, async ({ platform, month }) => {
      const oldBox = await readStatMonth(env, platform, month);
      if (oldBox === null) { degraded = true; return; }
      for (const d of list) {
        if (d.slice(0, 7) !== month) continue;
        mergeDayBucket(platform, d, oldBox[d]);
      }
    });
  }

  // 4) 最近 3 天额外读分平台日键按 __at 合并，修正月度聚合失败/陈旧时的补签数据；
  //    历史日期只在聚合与旧整月键都缺失时才回退读分平台日键。
  const dayTasks = [];
  for (const p of STAT_PLATFORMS) {
    for (const d of list) {
      if (!recentSet.has(d) && haveDay[p.key + '|' + d]) continue;
      dayTasks.push({ platform: p.key, day: d });
    }
  }
  if (dayTasks.length) {
    await runPool(dayTasks, 5, async ({ platform, day }) => {
      const bucket = await readStatDay(env, platform, day);
      if (bucket === null) { degraded = true; return; }
      mergeDayBucket(platform, day, bucket);
    });
  }

  // 合并锁冲突时留下的 delta：积分取最大、余额缺失保留旧值、状态按时间后写覆盖
  const daySet = new Set(list);
  const mergedDeltaKeys = [];
  const dirtyToClear = [];
  await runPool(STAT_PLATFORMS, 5, async (p) => {
    const deltas = await readStatDeltas(env, p.key, daySet);
    for (const delta of deltas) {
      if (delta && delta._key) mergedDeltaKeys.push(delta._key);
      const day = String(delta.day || '');
      if (!daySet.has(day)) continue;
      const month = day.slice(0, 7);
      if (!boxes[p.key][month]) boxes[p.key][month] = {};
      const bucket = boxes[p.key][month][day] || (boxes[p.key][month][day] = {});
      const mainAt = dayAt[p.key][day] || 0;
      const newer = (Number(delta.at) || 0) >= mainAt;
      for (const row of delta.rows) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const [id, state, pts, bal, label] = row;
        if (!id) continue;
        const prev = bucket[id];
        const prevPt = prev ? Number(prev[1]) || 0 : 0;
        const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
        const balNow = bal == null ? null : Number(bal);
        // 比主记录更旧的 delta 不能覆盖状态/余额/备注，只补积分最大值
        const nextState = newer
          ? mergeStatState(prev ? prev[0] : '', state)
          : (prev ? prev[0] : String(state || ''));
        bucket[id] = [
          nextState,
          Math.max(prevPt, Number(pts) || 0),
          newer && Number.isFinite(balNow) ? balNow : prevBal,
          (newer ? String(label || '') : '') || (prev ? prev[3] || '' : ''),
        ];
      }
    }
    if (deltas.length) dirtyToClear.push(p.key + ':statd:dirty');
  });
  // 合并成功后清理 delta 键与 dirty 标记，避免 8 天内每次冷读都重复 list/get 已合并的 delta
  if (mergedDeltaKeys.length) {
    await runPool(mergedDeltaKeys, 5, async (k) => {
      await env.KV.delete(k).catch((e) => {
        warnThrottled(env, 'stats.delta_delete', 'stats.delta_delete_failed', e, { key: k });
      });
    });
  }
  for (const dk of dirtyToClear) {
    await env.KV.delete(dk).catch((e) => {
      warnThrottled(env, 'stats.dirty_delete', 'stats.dirty_delete_failed', e, { key: dk });
    });
  }

  // 排行只展示当前仍存在的账号：删除账号后历史记录还留在 stat 里，但不再出现在排行
  const currentIds = {};
  await Promise.all(STAT_PLATFORMS.map(async (p) => {
    const prefix = p.key + ':acct:';
    const ids = new Map();
    try {
      let cursor;
      do {
        const r = await env.KV.list({ prefix, cursor });
        for (const k of r.keys) {
          ids.set(String(k.name).slice(prefix.length), String((k.metadata && k.metadata.label) || ''));
        }
        cursor = r.list_complete ? null : r.cursor;
      } while (cursor);
      currentIds[p.key] = ids;
    } catch {
      currentIds[p.key] = null; // 列表读失败就不做过滤，宁可多显示也不误删
    }
  }));

  const dayRows = [];
  const accountMap = new Map();
  const agg = {};
  for (const p of STAT_PLATFORMS) agg[p.key] = { points: 0, ok: 0, fail: 0 };

  for (const d of list) {
    const m = d.slice(0, 7);
    const row = { d, total: 0, ok: 0, fail: 0 };
    for (const p of STAT_PLATFORMS) row[p.key] = 0;
    for (const p of STAT_PLATFORMS) {
      const bucket = (boxes[p.key][m] || {})[d] || {};
      let pts = 0;
      let pOk = 0, pFail = 0;
      for (const id of Object.keys(bucket)) {
        const v = bucket[id] || [];
        const st = String(v[0] || '');
        const pt = Number(v[1]) || 0;
        const bal = v[2];
        const label = String(v[3] || '');
        pts += pt;

        const good = STAT_OK.has(st);
        const bad = STAT_FAIL.has(st);
        if (good) {
          row.ok++;
          pOk++;
          agg[p.key].ok++;
        } else if (bad) {
          row.fail++;
          pFail++;
          agg[p.key].fail++;
        }

        // 已删除账号不参与排行（历史日汇总仍保留）
        if (currentIds[p.key] && !currentIds[p.key].has(id)) continue;
        // 备注以当前账号记录为准：改名后历史统计里的旧备注不应继续显示
        const currentLabel = currentIds[p.key] ? currentIds[p.key].get(id) : '';

        const k = p.key + '|' + id;
        const acc =
          accountMap.get(k) ||
          { platform: p.key, id, label: currentLabel || label || id, points: 0, okDays: 0, failDays: 0, last: '', balance: null };
        acc.points += pt;
        if (currentLabel) acc.label = currentLabel;
        else if (label) acc.label = label;
        if (good) acc.okDays++;
        if (bad) acc.failDays++;
        if (d > acc.last) acc.last = d;
        if (bal != null && Number.isFinite(Number(bal))) acc.balance = Number(bal);
        accountMap.set(k, acc);
      }
      row[p.key] = round2(pts);
      // 按平台拆开的当天成功/失败次数，给失败趋势图用；不拆开的话前端没法单独画某个平台的失败曲线
      row[p.key + '_ok'] = pOk;
      row[p.key + '_fail'] = pFail;
      agg[p.key].points += pts;
    }
    row.total = round2(STAT_PLATFORMS.reduce((s, p) => s + (Number(row[p.key]) || 0), 0));
    dayRows.push(row);
  }

  // 连续签到：从今天往前数，某天至少有一个账号成功就算；今天还没跑时允许从昨天起算
  let streak = 0;
  for (let i = dayRows.length - 1; i >= 0; i--) {
    if (dayRows[i].ok > 0) streak++;
    else if (i === dayRows.length - 1) continue;
    else break;
  }

  const sumOf = (rows) => round2(rows.reduce((s, r) => s + r.total, 0));
  const today = dayRows[dayRows.length - 1] || { total: 0, ok: 0, fail: 0 };
  const last7 = dayRows.slice(-7);
  const last30 = dayRows.slice(-30);
  const okTotal = dayRows.reduce((s, r) => s + r.ok, 0);
  const failTotal = dayRows.reduce((s, r) => s + r.fail, 0);
  const grand = sumOf(dayRows);

  const platforms = STAT_PLATFORMS.map((p) => {
    const a = agg[p.key];
    const tried = a.ok + a.fail;
    return {
      key: p.key,
      name: p.name,
      points: round2(a.points),
      share: grand > 0 ? round2((a.points / grand) * 100) : 0,
      ok: a.ok,
      fail: a.fail,
      rate: tried ? round2((a.ok / tried) * 100) : null,
      failRate: tried ? round2((a.fail / tried) * 100) : null,
    };
  });

  const accounts = Array.from(accountMap.values())
    .map((a) => ({ ...a, points: round2(a.points) }))
    .sort((x, y) => y.points - x.points || y.okDays - x.okDays);

  const best = dayRows.reduce((m, r) => (r.total > m.total ? r : m), { total: 0, d: '' });

  const result = {
    range: { days: n, from: list[0], to: list[list.length - 1] },
    summary: {
      today: today.total,
      week: sumOf(last7),
      month: sumOf(last30),
      // month 是历史字段名，实际是「最近 30 天」；新代码/页面用 lastNDays 更准确
      lastNDays: sumOf(last30),
      windowDays: last30.length,
      all: grand,
      streak,
      successRate: okTotal + failTotal ? round2((okTotal / (okTotal + failTotal)) * 100) : null,
      failRate: okTotal + failTotal ? round2((failTotal / (okTotal + failTotal)) * 100) : null,
      activeDays: dayRows.filter((r) => r.ok > 0).length,
      failTotal,
      bestDay: best.d,
      bestDayPoints: round2(best.total),
    },
    platforms,
    days: dayRows,
    accounts,
    generatedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
  };
  if (degraded) {
    result.partial = true;
    result.warning = '部分统计数据读取失败，结果可能不完整，请稍后重试';
  }
  if (statsCache && !degraded) {
    if (statsCache.size >= 8 && !statsCache.has(cacheKey)) {
      const oldest = statsCache.keys().next().value;
      if (oldest !== undefined) statsCache.delete(oldest);
    }
    statsCache.set(cacheKey, { at: Date.now(), value: result });
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 控制台页面                                                          */
/* ------------------------------------------------------------------ */

/* 页面版本号：改这个就能确认线上跑的是不是新代码（问「改了怎么没生效」时先看它） */
const BUILD = '2026-12-25a';

/* ------------------------------------------------------------------ */
/* 站点图标                                                            */
/*                                                                     */
/* favicon 用 SVG（任意尺寸都清晰）；iOS 主屏图标不认 SVG，           */
/* 所以额外放一张 180×180 的 PNG，base64 内嵌，不依赖外部图床。        */
/* ------------------------------------------------------------------ */

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<defs>
<linearGradient id="g" x1="7" y1="3" x2="57" y2="61" gradientUnits="userSpaceOnUse">
<stop stop-color="#18c78f"/><stop offset=".55" stop-color="#0d9a6b"/><stop offset="1" stop-color="#076a4b"/>
</linearGradient>
<radialGradient id="h" cx=".26" cy=".06" r=".9">
<stop stop-color="#fff" stop-opacity=".28"/><stop offset=".62" stop-color="#fff" stop-opacity="0"/>
</radialGradient>
</defs>
<rect width="64" height="64" rx="14" fill="url(#g)"/>
<rect width="64" height="64" rx="14" fill="url(#h)"/>
<path d="M16.6 33.6l9.9 9.9L47.8 21.6" fill="none" stroke="#fff" stroke-width="6.8"
 stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/* 180×180 PNG（渐变底 + 白勾），由上面的 SVG 渲染后 base64 内嵌 */
const ICON_180_B64 = 'iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAQAElEQVR4nMx9CdRtR1Xm3uddMhGGBEgCYXpARBCQQQMJBBKIBKNCG0BoZQlRARFdqxdrdbe9utfqXstu26FRUERUbLShlQCRScGAgsSBltkoDoBJDESGJMgQQkjeO7vvrdrDt6vq3P//3/tRKy/3P/ecql276uzvq1276py7OvvDr2JiIuL1h6w/y/Hmm9j5eobsfPlTD+ohlLWT5UNkYpb6VYR5Kp8lJ5U/5DXqcf3YfBcpx5tvIrOeI78Ql4XmcqIed1nqn1JW5k3F81oH2nzqVfvSlBWrb6aSZdYKZSRfy84bTWYivzqL6lY+ZyirRb3sWj5v6qpfJNo11z6Jsq6/9VoVl/qwPxahnN/SQtmaf0V+d9UMNt/jFLllbL5bhmoDYRn2X3eSNhZBbjZuPez1iNWpapnokqOoO/PEgpazLrOxXdGyU71ltWqxPMU4xex2842KpU6sLQ/DnCiEuaDaR2v9NxJlrUK5R9o0r0WLCZc800ZyvZ+butaCWUq1UkWp6ahkqvAr8qd1E9etkrno43XJRsTGRLTDTKYoYuttZo7bzw4j1u4TVnWsPy1/Ma/aA3o+2l/zr0jRaVQQNqXauCng+SYTtWW1/VzBWXqKveO1FJiCVr/RdHaos95pBrhlG6dopB1D9Zg/jit/YH4zvMAxBd1EHuQzx7EJmqMzFKOKe1FSYwd7LiuS2KWenpNaZuYEHCPBr4F7UBr6yE5w9I83niE/9q3KXRGAnhx0A5JwAuE+G1FDGzC+FNARDkCVVqLG4Bza8IDhfvMxbbpj82fdhWrj7M2gik4qfMDWU+VryU9mWc4ogD8Coi2CCyHo7VP114Sg9DAV1FUaqXbiLSjVVj7aSJuq5rWGTX618c0Qq3eHC5fUdpTRthrMRu16azYyZhbjL62+Gtc0leG6mJR2sxGENaMQGUHjjDMsf6mEoz/FmutZ' +
  'a/5VRYUQMgdyCdCCIkPs1gtIrAguDBGkUAvM7lawmSuIK1VJZfvAgSSDBibQI2HgBytguCiju6birsyG+/I5B4JBvImbq80VMq9nZwlka1VRFkBe88zIN4IcMzum59oV88zGQxsVQ45XFlQo6nupQ5I5wLqJgj+ItvsZngmoOBFQMQ53F4A8AuLUcwknV9SBn9miDBLC7npsRmS1blYrLhzBNsSR4saJiClugXOJYnbSlot7LbMqUo0PAF6dio0wrr4Js+PSOMDAUs5MzkYMeDKDj9FdKQNIgFoOMxipZ2BamSbT+kyx1wbrOhyXe8J1iGH3GYqPL24VtY0+PLjfoKxJ5H4GhbkoZwjkh24G/liJkScgujp8RDtyCVytfSV6W1V9JjBdMGPvbak3VUm9Nl88i7r+NpiydgfPYPsywgRBvazTCMk8Ue/JLANseZaWn/q6nNTYcQ9zH/UztOwMTRG/aAIqIbhoBDAB2cW8ieCPEPZtfDD1foZdH+QXhZelqeWNRAlwjnCKYWcZ/8YEdyqMgRzD+mnsE3SlkyDejNtcCk6lbAUOHGrVbKrphck8mJDsGutf1uoJGqCaTZy8JiDNVAtb3Zz7hNmp0UsxR87qNIFo6NpNewnEei1EINRkWqkNM0FOAlVzK9yR4+g7vye5Izw/N/kXmEOcaZ13dFYGhLux4onRBBlZwUyXgAUtR8wzk8ONTBMfaaSX9owzAlwgYxfP71cRPE2Eg7NMYAJFmpi3QIH+mRp2qTRVq5iVLqTkdFwqTyihGXWQpHlTzSKBfouURIOI3G8IP4wp0w5F91h+VXUhfxyvAFFktsfZ+MCmKCFzKhMRFrdKHb3NWedAtIrdXJ4MAdU4vPrqadfJO5exn8Jsq+LVOHF4K3lJZyNUh6gqv56LEZTBwK1Ti2mDwUt1iYTVoSeqgTx1Bln9Bm2bbGqZzLU1SEwlDlGBoFGKTYGplAXrV2mIIBaP05T5/8Y7maUyh2asTeXA' +
  'W9w1/GSwHIesRYu0wyWXYstfZw9SmYM4TlaRNolCLqEc9NjMQabNWGgemVSnUDu1OhHuJHFW1OY1RNhIlS2t1RumFSFCtBSNCGBwwzS1EQPmgFKAbL3hos0KTVq/AX0FAZlJw+oriPhkTVIrAqqpFT65ATYSpQ+iDuvOAY3fAEIFfTLIn3wWVGKq+MXBNA13+Qxk2gym7kEQK3HYeGiDZLAQU4RHuRvhYpQ1cThqWg5zZJiCyqI+oymcVTF4IZHLm8fhRVT3AF2b0IoHPROtolRHcqigrsk1sExTODemHyCZ4SYw+BnWAZji/jkN+z88CefwEnf59XNVuZcb5rCgcJVr9qj07RY6e8yZnOXL3EwJlOs4Pdl8ihTTVaho5JsdIJX4C86KcnOY9AYxwuBUbFIZgwuY535mEWM/wDycd1u5YEl+huCorEzgILX5BXgnsAJCiuyoV5J3InhGKDwYcYKQmR3N6A8pi3h7o1lMxseZLXyYIJ35KMMt549jj5yumFpD5I4pOGwZjH0TT6h2F1F6NX9bbiP1LRABVlyveLcSIS7je70KrlE0q1ZbCLDG8Qg6RYdOLV6yCsVEuwgriyHV/N1g3VbVAyhq1tsz6TqAL9QQRSTUnZ1SzVz9bfYOn9gR4lOAKZwAqfIncyjKao4oVmpwQ6r3X4MjtQ3YV/WLOkvMbgpVhS7yoarVRljkQzvUzrvPEbei9zB8JAO7o2AON0WOm2wTng2yatP0YujrvGP3SryXHOqA48o6acQ1OkirlA0TuL5xmUJZxWXwRNBEcvCVREhinaNnI/eBYromblg1BOoLzOYHC7BmtMKZQ2uevdkiEPvp/AZL2QWD031+Z5dB/knhCCBuvFE9l4YudypwuAsXIEYtZiAUz0hpODZLFZ8Vw/lq8O6H+LgsdqyVchAdR3KyMlmsMyLOZRmZ0aro9Zw8f6lNRXB0iqAs16fEkjQeMw1ke/9klrXudRHee6CU3ZdFvwHvLp60' +
  'zJxuK6W0gqhGwxM+6Svh5g1PkK8vqY9illa6fbOwXD2KtXVD/CPWsdxXZyvrbMHAT66cADdgzEAUx5sReja/gcj9gJJvVoi5UzCXFs2wYmK4r0poAQGsK4IZ2Iuy36CLNwjyopWqH3TnhDN3crRR5H5Sx2ezeValvXlVNjoLjoP7FthFOj/D2g75pzD/SIGjwAAnZDXRT0dvPlKQUpgk95XJyNMepHDYM2KqRPflIxP6Uky6Ouy4n6w6JDevir28zcKYo7HeetIQKGg8lVmIg9K7wOmGM9W6WLboJwH5MChUZjzWCm9V9BjzoOd4R3aBviXK7BLMAbes+CF1l4qZV/XO2OYR5Q/7WM4VEswRZykbGCbN6Au1JTJiJYiMl2CtKfjGMQSzGJvLOJgLPHmwmwsmNmx+CTE1HKMYhSoTptkhFvIl3FxbKUVvZg4xo7IzBbfFxCP5SaC5wTtIM7WCoK9UFBwar2PktM+vHASFPP/m9oEpYuL4GCC7L8ATwbgoeWyrxmnRN28E61HUNUwceWFC4vhTBghVHbdBgAT5gWDC9YBcabIWjGStSFphNyk/QSSmfk7goU0unsAPAx/Jm4TdB8oG/6X8HEo5BWhTmBJ3kVVl9xEb5M0sx6uWJ9j2x5Qg59pOJ0NqunmCO2LUBtdFlS08BlvYQjQP6+YO8fCIeu1E4IqCt4/HdW1Cd1AS8MqMgEG/QXd0+hRHd3LMBuFAKs2GY51MpB2jRI5U27blKMf5iOaHaKbSheHeqQDcGBJYGRYgirRTRH2g0gO4dtNyQNOFzayEh34GKUdyjpZu/kyZIgIebtJq7mioxL6aa/kZ83OM52a8HE6xG5qOZdnqxWmqXBKtxnZNIgIIK3MRdoS4dMRQIArEEAFPEJmfEYN0lGNCxNsldvWVOygRRMC/ipy8FmsAx20IOqCAOpVbNZG3IpgpA7+9xNBXuYPgW2o79O1KSUANa647ZdgHIzNKjlnJPGt+j174LIOB' +
  'AphgaK4aePhJmcmRKjWyUh2Qqol6EuREhkjqXBKS1udI6CScGESeGMahLBM4JkSwAiKEu8K0POx9rz0gMA9KPo3Cn6LVsGICFEB95UXyLMh21gDLQ2O/AejbMwFlLORXORMlS5rctFhHR4UJmrRCXI/d6Nmj5EEYFLaqgXe2yktUoDJIye+WVK+qyoJuE2JbvyizSMKEqimACcANNzmjCdWCo4mANr0+5eLkI3rkZ0YSAGxPRI13g8ju9E9MwKQ7Vyg4nTIL9FrZMXc9QLms9yllJlupXTmQOPYrsHID2wBWhUQUZK7r74oYJ4u6d14t0Ua7Mn/ZlJ0qonRFR0BHM26hQACZRc80J02pGZbrQx+JOSiYgyj7DcEuXCMHy+wCfoY/w9Llx61m+fmUDeArZSSVXUVYnVFWap+soWYSk7eCeeeZ34A9mbNQ52ekjNSVXant+IBotiZpbDN46gkmCJsZegSzu6lwnaTUZTsATgaK7oUM5Xzxvw5fRL7pMwiQbTuH8YbvzNC66lW9bUoKKteftrLFBHimQ7PVFRBYqyrLGqRbzfOaQ5Nfrc27VnQdxTZSVze/LkhWSVOpogw6U7RXFMPVdrTtXgnl9QfOvUowKxikoN7IDze5XF2pEZdwWLFZ3R9fYMJuTaw4iNgHq4/Cul9bt9Pqdm+zBvBXuM41ROXZ02+6KSd0DCUd944kyzJ7RgTSrE5LwZC5BwmwG+3Hq6bigQgtq/1FwApzRad0z9hZ/maWgTw02xJwvdjMekjJVO8FO0NUmpHoGgLqxPsuPQm3vZqO/e50+eOjzlba8Ulvvv4xc4TRNrFCFcbDIZDJ70Q6Xz1QFu4zaidVODhn1ZFQoi52o7PtAQWjTO43xLhdJgaCgrxB5htxTH6IGDCY4jc1R5Ofk59hkSPvPOtHmwJFR0NZuwGQf+Im7qvKgh8FejJIwkzNvfBqoMJUPzZ+pTGM8BtEt+sV+BcbN1e2OBpzfWRIwvMI34KN' +
  'F0idySpXIx+ihE6wIloQhBvfxP0VakxZXQ/d8kCOSLJpTUVnzHfgSTIy4DvWB36JcoAFLrib9ajJAjdI9jP0qOJeG9PL97K2+OMyNR4yippUUps3JyEmO1qPxWOMRJM6ji1b5PxJzjShEZq1KTTALmMQV/jFLCYBJOenxC5wDnJLGJSyhVBkZ1SBdGJDwEbGYfVi0irXkloUbBH5gEZqRIHIChHOLKYJT3qHcTOXqBzD+hm9GupNUDaeAmBbnKk8NIXvl6KrriwjZ5ARm9+W/oZkzgPGB06tDVjhHgJ11urfsihiMYzZudoexcDgRol7zu6RgT0WBE/VL6EKQ/ELdmeJfOrKLLZ4wOwwrHXANBywONtchskXRzu8CrJF5LeFEc+aJyhVWPZpXA5B4LPhBi87p91oOi0RkGD9QM3Sr5DkGRO5RyLBGSzts/aeN/Ut2R+B4HMikM4jqWmKea3Um0bIE+1pDW+yXWCHlEHZ8SpmHsp+5JLJ9ISkdUnUQrBcq75CzzGeZgAAEABJREFU7LpOzEHqyIfDhJ9QLxMwjSjGJI3QSSm1V0rjfHSRAlEAthS+Dhnu2TrGfRWXJ97Z4cf4yixHkJcp2hecQdmvoi0rJonbTBj7XeVEIN4Lq7pmESsgPoWoj+uWbXLVwzAaITN4zV8jGuwA5NgtxaKzEvceKrm4m1BEBTOp2cTNKZqQ4wyJo2GFyi6xTUowZmpsRLhq6jMXI4LgjyKkujczcokAxwQRLPsx4n4IJSKAp11mSfFfwexUyYcl7eRo+cB5GrhPO8ypdpQfOhF6XtJ+Dg6r3UyxcdAhvxZGlxAwgVMcsKooMcTYQ2WBgPpniuU3ZqY8s/ALOJ0RL5vRA7pVG676uwOh+90IAEnhLVE0GLwVsmo4VcmcqcWa5kTicUxVkLV6BoeHghLIvDcQF25Jkh9A5+BI4DzvJq8Fvo/ycyoX/RNtX9ke6Ho3iHETB5l/4BbHnKyvvEEAfOBi2VPY' +
  '46aiWWc9lkk5hSwCS9zaONh+O6aCU+GsUKtFZNY8NvgzNTvCa87ZPx2vwC5M5veIhMvcByfTvKb6ZLAq2+0gr3XNtjzM0ZbKds3qSeORzJy6IdobdAr3TXa9VzSOhXCdJSYrMGJnw+U47XfcYe4dlwq0ZimOVI/tuUqhLhRqzLOKaNwUhQIHRCCzeCaRhGzXD0oBXcBJtrLokWBW0xn6R5BvJCEV6p8CnQ2+GVTl3FIqa6KcmQA/mQb900hOpXJe1yn6alVNn0pYI7mJOiwTvv+ESbFokNTxcMLop7KCaF0auZiNBBgso3z36KpVxokhuE6cghoskmEDvSM1gCQ0jHZY9JOzTxAjPdmsRCiTkQmAZ19n4XjDWGxkzcSkfVkip7C/pI1kMEZB6r5YYxfiVhVBHHR8ucOKCVAfOa6l32da4xwEfIAW63NoinN6WBGjQqo3Czk2B+6kgymZSOUAGOJrvWJTFPVF1JDsMVez/6LV5CgQMHRKnDflVoQDAFwFwz36KBGfIHeFXB/rqwn9hglRX6qzp/9DNZA/cUQ/pym6HSIfm+eQp+gfRp8MOAB7Pdq7S3bh9DeVLbWs9PYV2y8cILb7S08X1d0v2dg6x/Oxm9nHbK8hYoNk3Ylu9gllReyZOZ6VeyLKIk5TFKccJbNGPohiMhSYRs6w/DDXIAQe8oFxGFt+rTZWTyjWXJCB8rOs/fPv4TcEG5WmaHxFvGzMsNLLwGZ4AZHEe394wc8QyU8VeRaKyR4P/AzLEp0NeSa9cWyPPVENKOioyWk2DH8AT2WFEwDoVsGJT4SirDjvNLinyF//1KiZWLHKFo4hKOtV6AEbPzleDU1MUVbbFrbudYXf4JlCOSFO04+EVGsjpeuGzs5vYMBy+H3I4hb5ALeFWthT71dlPwM7t025bHTNaj2RnnTFZC4BzHhosN79EqtYG7zeI6kP5Nn7hyzSWR0TW04WCxaUiGedrEy6isDk0T1fSGvR4JFZRVJG' +
  'AwNPMDyT4mN2gCohvuOMZucEWUTB3/5Jyh8SECZ702h6xsTYKteS456dR1IVLRtVLJIRq05z2kOKkdboKxnvFSWw4yZ/YhcmGsRYQc6ECFCTUbvHAdz/aG7mZKdufoToqW2zErbRQdDlh1YgCMn7iICm1PK81YZzoRw0IEwMGON8npKTEJQCvJV7wIHIUZV3iNfBqa+ImiBn9Ug40ySD9lXs1PgZ3mfJTyLPb36JiYj8BPPM9q4x3K0oaw1ZFY8h7lJZeK2TB90rKhGUiEFM9MUnEeEn8sAFqXX6+mQ5ra9LNKx7feK3uB//0sAqFkqMmKlYVXXuIHlqQWPOqGfSVRuV9QKA3OdHFeQQmZAmv/sctmBjdaVn4OaK23hLWVo2SZHT0JwiAMLIDbKw95OMPOOb+JhJ3nnAIrmY6T8BNNht043LGIkpbfKMVQkCymAnirgHRLoBK8ZgwLJNTFi7UrCsaQX5YdQwrUinwH0FHKQTADHt2EdkDWVUcwZa87Jm6myHnCphpDyu3VDLSjCHzU0spmwc4CXNTyJqVkA4uAxZMXOGkQVnH5F56M/BCbvR7IMGgaeyqoMhR6jBtqcJbgm3+xK+SG3QzN4qM7+Z67OytiNL/RgNibB7atnPcCu2p99ibqLQ0HlKGHcTYSTKIiPOwUgoeSaCD7lqADIFKSGaSQ0DpX2jff76jIl2nNcFpMP4EEzn/RDMgAhnENI+Y0KUOaPpiGAIaZgm/qcsx5XQN/vYa2ZimMOxicPYmGN8igv2GRlFvwS7+NvnuqYQ2eguBCO/2PjHCkOBqiTohKmd8LBjMXJZt3khq8dx6dI8K2eJzic10yRRS5S1/K44digCX7VhJRTo26a7o36QTKgVNycxJccIxHO62V1vlCsrm6HEhtEqx2cT7O/hUFD7Fk0TogC35tpcxjZg+IqA509AIJibMOH+aUdaPeHg1DRDfp+DAEVgZKI7EwMrLcQ/mPBNgXG5xCOI8rymkdBE' +
  'S+MzqMYaZO8KUHxXDhOXGY/D0R79DOgr/9v7GQJZpZUwmacOAKnZIlIpYGG+SgLGn41V67avqayL9gX6MFV3PxwQTnaS5BFEPqxOgGRIzmsxAsgfgcyWc0XL1o7ynDoV8M4F9cU7zrTCVlBm2WiJEKKZXYq5KEo+ErQYbV72M6hzgqJqzp885h7wOeAtd6XhrLOMefOmZ3ayoOqFlB5jzSNgzHVCU2YxJdJasOGbQzQSihYq8YsThG649RwCQCRGWSlMZg4IWdlYmxWdQZTm6RO2BlLbH+qKt+jPY3+VGU6Iz2tqaEV8p8XAY6DgG1K3wltlPFFK4LO7odpcF2wczIB4sLF8DASxwC7Qq6MzwB/lgj3xZpP2as51uN9oMwH22SfiAhxD4CYUs0lThPAbOgTU5zUqyjhRDGloVly+s0R5KSgn96dchif3hAHiVpYJo8HRJKHYWVLzi2/44Oh+gBMHwAKF2tTOg8EUzXO/hL3jjZnixgHmW18hVZoke02UGAI9RWbMwFiS4fvmeGWmoysg4WfE8/LVGxAt48sDxjHiOK6/dqOBStbcIpKelWUCxtb4h0D42h7RF/Xnc37ba243sy5xcjPgFpDO7i3NtlBkwJQY0Tn5BJHf0aw4Qg+mlvVVVsKn0PTfnHehMiXWFGWpRrKpknwdWuAMlUSUB6q2r0SMUq2XCOvyAllC/ViB1ZgJig0FRKM31SkTmKnYfN6QZNg0JRTEos6GPaxib7ZjR4m2mTkaweyKsi7e4WNr2nT2/q9gLyzOrOu54qd1DgQdNIHHqvmDCgkUVG5h8VA66auOjZ+0W+MmmLNcwwKE99CBoEqUzvmmk+76zXe6x4NPPv1+t7/LR67/5Idv+OQHr7v6Uzd+wbo5QdwjDkQgmZ1p4yboMadpld5HMbNzOUz4FN1KJIIPUvyMjd9gq6wF9mLt9570mBHOSmzJXWc0QjFSss9KpvSTRWZKZU8IePJMCTG1IRGxQOtWpIp6' +
  '+BwrGkTUzEpqUdsoYefDY+BmT2gV0K7H1mdrLfLRsAs7afgzJqIflZNUvlPH+vhRp9znlx/zvfc48SS/c+fd7f714F3X/u0PX/6az9z0RbSBKgC/UccT7NkXWCEaGGeAdYqEA6f+0IVsj2mE9wtMUkdo9Ajc4+c0DWejGE5xxhAVX6gd/2JAxbFSj1hXAylWiVlrcTTpCfczTDFoiagbo6fAz1AfWzWxt8tU+WrE2Hoi32GiagrlPN4jklvPxAIdyLe7zXE/feZFP/XI777DMcfTKB28/Z2fff+zbrj5K1fc8ClK7YUvudeICKee0c9KrXATuKkt9fn648CpF1/opFndauVMEYNlQIPAIDmf8NERQeofBm8txxx7GsQLR1mJ/MEHegwAEFupyaQgAS339qMBc4wM4GdsXBed6pCIxSB05qPH2TvxSIZlgsiEH0OTfMpifHPHY054+7f/mJPEUjr2wG0uvNeDb7z15vd99qq4F96p0G3K34KMS0AMTdnm7vitjlFvcgB5YmACP2cuZuRSDaAUHKSsZmLE0JLGbLmtn8C+SIJajCJsXkUcUQ5m90h84cX+qLddDMH1UM7Qsr47K/Lb1Eu6ZrFBkrWwXVf5MBez/BTzOF5TxZuf+IIz7nAK7S7912998oNOPp1pwBl46MEYci4ngqEgfVIq7WwS/LGq3n7pteollJ/bqu6juoZiHVmMZI5fi3WIlUVccb9P0W6AMbeSGy5B7rGitofU3jDGusKiNAHxDK9E1eo4TIwLyeOVElxShMVp5BL2dY2S3/wGzrMSnGvUfxa24Nhh2j8Xs/l2woFjL/22H37ASXelXadjpgO/8fiLz770J2+ZD5MJFfIVE3xmYJEVMkNTkuOcAaWm+jQ3KQJgP6OBwtYYDf3wxCaCrT7zYoqwgzem1WpiJh/WU7R/2dFM6h3o0GxoJlPDYagiBXENcRaBWhE8avUctMKuFRPB2E7WUJUc4Q62ZlPCsfVMPcY3' +
  'ASmAT1jd5nee+PyHnHw67TF9wx1PfdK9HuwqmarURGCafxQ9R8gQISZlw11nm7WVuV6oKyZlhGXzr7VjbA5b5y51EicMv0RXoUThy/mOjViVZTZYxXyk3ld8q7rE20upn9kTGX156yASEBFJVd9EiPtSgfj6Tp/EGdWDqZsvzOcI6mGPTJhvUeuKEKl7IUQpkgH+zTEHDlzyhOc9/M73pCNKZ55y8C1Xftj7XHLvBSG0/Vb9KG5YhKAPGXjI80xhX+bIEFqZv+s/+Q1pnkK5EvGySvyWTSL6xiBSkOSqmVKKBnLEHWJcQJWcCYjawVMIV0yiHLOFSKKIeiRQARNokjuH8BJ1UQRq0FyuroeG33r8Dz3ylIN0pOnMUw+CvkgJQWY+B8wR25YM8c5x5iGXsKrW7YGF8sPYHt6rO7g0TkpqhfDGY3/k3kcd2/PNjPtA7QbpZhpjDqeLHNGLNLJuO2aPaqjZMD7PQs37PRm8Ac8kHROYor2voHKoiYXMEYBM6y9BULE17FXnPvuc0+5HR5EeeNJdrR+grzJPGIig46IvBTPiDo8sQU9NxIxrgGHx6qoXHOPbSh0INaSlRuMGjfuggoBcfqGW4pG430Ax9hP1a4zq7hGszrA9Qyse+QAR9TxwiOZ3zjMxnofNPSBMhkiYHnC6qFrFqehCDrxu/q54+j/nXXz+6Q+go0vX3Ph514qcIbBGa1Ac5xtABE2BbEyJM9TnkHkGVrTn1krbCy7ZmMPHrZIMGTrnU9e+rr6qRVYaqq9Ep+RMV/bIrMC6GU18I3lx98lENO/qYHNa/H1c5KhVVqhHim8VRvbQWmpE5Cd806i9Mxnl2LFk36JItp0ZlkdduLWT/4pzvu9Jd/8mOur00RuuFZzl9Yin1AV4vV4kaHvISTwUeSbFgGIUTU13dUesHbYkEjgCxHWioWV9lq+Cyx/hhEunQ2NyFuBtci9Qy+Yoi41EpIqzDRPRFTgPouoSwJwZFD26BQsA' +
  'ABAASURBVMlcYcp4Ezs/Aw/Dm7H+ZRGMMejByx79zO+610NoP9Jf3XAtxiGQMwLxPg74jIoHojh9Ag+hz2FLqOJglPqb3eA32GCrN07M14ObCJtQWUldOzqPf4H+drbCMoq6gtG7szhcYYFjqQu6voRC8Iogtyrc1VHRr9HVolrQkfgPnJDPekr+Ofsx3PCQfv7c2U9/6sGH036krx669bUf+3NjhsQWfT9L2ykEfUhDnuhk6num2JDmI5EbIAxRceSbrBxb/m5y5pQXeKzxMyJY0Yx9BHeeQFRQB4PJS8DdyhpqBMd+TvhxTYLnDDWunObPfpUAp1KEh2p+w2z5ss7/04966vfe70zap/QzH3rbZ7/6JcS3V9nRW5OCxqiZCSZ/xWTa8ao8zOa8XVc+9RUbwQek8xSrxn58peRp94oqf3DjVrBNlqXf/SV9+LS1aLR3CchL/YEooAaC8Gl9XzgTuuq48YtavyE9i9YzAXgeM6wAN2//qYGYn/jWJz/nG86ifUpXf+n6l37kDwiXY8U6bmE+AsfiY0Jwc88Z3mJr6kTeUZvkwxW5701OKWCavmTg8wKOP2Jk4mZKBPMLckwLINsEhCKpLLACY4VCHDtC9KayY10Yh91gJXbycT7QEpzwj/o4ZxByRugj7DvlhP7jQy943gPOof1LL3zPaw6VwHn4BIxMV/upHqdOtEO8s3rCOQNlEkxZV4F7Cb+hBpU45qzxgIrb5+SrceWi3Tpxnik6iM1ElC1YMd162jaQcvaoZ6a0v5yiEMK7fmV/SSlbdFKH4xl3lNXCuGKC0c9SyF6HTsoHPPAzAmXIGRte+bEHPf5FDzmf9ikdlvl7L/vVy6/9WO8T+ABsvWc9389KqI1+Qje2Mr2bpmRNaj4IGcAcRD/9HjAYJY7yUVvd+hNGHbMcFZosPQpi5JR8lPWBrZQVKIvRWIFRuX5jt6YIBQepRFuqvuxeWO1VrdF7iZr8zn9Cz3vAY//zwy+k' +
  'fUprE7z4nb/+9quvYNC4ah3H2Z0iwo6EPmfCmQgF01Aj006UtRXbzSVqZx6+pia2MdtKafVLyuqLONNIDnDWmEfgGP0Mtp1dYMw8tvf8AlL70+wK07LmXwDTOPURDqbpPR8eP8VSc5u/yl/wM2q2Wb7//mevXQ3ap7SW+bx3/eabrvwwxi6yWhDvcPQHMehp3OEB0tOMBmV6lhWnZQHmVj+eDHMc+58UbeQ2qkN9wJ0B9zbAGIyJHIdCERTPiV1pMGaIbrQ5QRnIgY9bWcBGN696L7Bu3ZDaCNY3ets6UWVj3bBQxk32Wms1uvT1zDPO/OlHXkT7lNaV/ugf/d/Xffx95F2uA4P2c1UF9oFaHwREjc7NP+DFukBmUPPm/RwS7auyRV9FXLtkLvC295dX9lYd7Q6LR0iKPa6jJPMUb/9Rq7fjMMaAbSmsm1mHsxggH+LkK0iCDR7PYQKLPOG15DeOA/mIRj+NP/p4Ril70X0e/nNnPZ32L73w3a959d/+GfYU9GWPe84xjBT9tDKJFZozTXuroaxwnqEXbN822ehUw1qGmGKPE9xyndJU4ywnkGPqUQWaRPDEjBsy4U+0soov4sS1SiMkdCVDe4mIG3ZJ7KgsaIcCM68kr3Zw9Dj53I0ZaYdkHQB92aP/LS8ic8/pRX/82tf87XvZUIIKeMXlo94FptQx/afLQYYguBIy9V0J5bjs5xC9B+UBMbu71Yoq486+H50sHlqkbaYTRq/1d5sMkfoyUs4P1WY7daXAWltPQnL+TDpIMZgxAiOmdN10EUhK6ynNIE7JX8G3quO6qzk/8sR7fNOvPPZZE++bZfz4n77hlX91eYP4ph/8iw+2QmmVNYwgCJFpwbfoZOrHZBP7YoW2rUkx6mNWuxfSwgSMmXwnWDFwHYx1oAo+sDySVlkDywzTjJw/dHDlJH+X0JEpPJR6Lx3XgTPKHCMgmZTHK+l5OIETHIXOO/0b//e5zz7A+afyjiL9zw/8' +
  '3sv/8l2UghBRcXRK2w7Lps0n+6Z3iJlbOuFMrUmmXllZPECss9nIQhliMsPV7Vw6W4m9XtH7aQoSK7RFcuaM+ou1bE/KC1K1wEdMgCy6GpEP9XPMKSBGX4F9wgHskp4tKw2KvaKx9kvx5o8AkqQn2IqTJY857X6/ed7Fq/2zjF+64l0/+f7f1S/AXt5vEmckWpd5wrshyaFEv4kxxzI30nyTI2AR30pOdeXNI/mKIgspFsKqlllLTLrhiyM6qbTAgFZd7yXSyGmQRvBELavmyk43OBV3bwkhVCsUA0wQASMpMccsx8BVeU7QCwuugAYUY3jkKQd/6wk/dMx0gPYpvfyKd/2nP30DxCG4b1mmvFCNkBIoRT9DDsdxK6yXWY7L7nN/AtHsjm1E2Mw7hOPZV6H6cIht1nALrWi1Z9p0BhnPwlP4JWz51S3y/SIi+U2jeQ+HLZgWiplthCWitIEhGgorLDSnlZd2hbZMkwh+AMlf8qOFCTij6vbwO9/zkvOfe+yBFe1TeuVHL//xP309AJgGfoYCXTAPQVuUPzzSIemvgMx8lhJb43Mr5JaBitlXn3c0wbOYzuqaRPgiZkhGFpVGar1ATxXH7GWrtYpXw+gm2LENUAX3sY3E/1hdovVaOxmAzxyhHeUkrjMiX/0J8Io0nLHO/ZCTT3/DE59//OoY2qe0nrK+6PLXkvsHDQ2QdY73jPcLeMGQzeUgZwxkQgqZDPyhv7digxVxvF3UXg9bjcF2aVC9ybArU/SJWQt9lCycDFdFFz+j7LSIB+7D9pPB1+1Wyfcm5JvIb28rlGr1THnZNXEMGR/gG0t9H9fmRDxfz+DAkL1bmB5w0l0vfeILbrs6lvYpXfLx961DGtL5W5k5yFdMrNua9SkezD66/kSZ6Fu4TCxF8Vv2vkfBEvIErDUgxwQUKxVQtmpJknTPhPoZFAP7yKKTFVNmsuCQqgbu4txYSZS1zGbgxi4C5Y2eRB0MbhRwFG10PuMO' +
  'p7zxiS+4/THH0T6ldWj8+X/4GxQaoZ/BLcJVfW2dkS9xppwt/ZkZQuuDzNoDzjor34TJ+h4fMQBKBKvqzy6S7/GsjalwZacAi28yJbfa7p0Q+hkSCy0cSy8cGyuKzzH73tLZjgkoi9gfkYlx1+ZZ4SuQzS8q3VHilfRODkrTAqkuVr1w8HZ3fvMFP3LSsSfQPqW3XX3Fc97xysNzuA+Gb3QB4qJ1Z1plhciQkUzTvGgKL/kWsvTcigA67Q/3w1oETsyyS3EWNFKJ/EZdBGQX45lYCVXTPsWC8+bTxCe7ty2oEMhWFcSYAM46ISBxGhGy7f3McVTPv7lyjxNPfsuTXnin406kfUpry3jWZb86mxvGyBk4s0uNq4fsLA2zQT3r5II8pIeNyMwZKNOpSN99bqO7dl71Quz9xVyeRpmqG1AiHyLKIuhmiHVoRDbJn631Laq1Ah0jtRmCuI8llI574liqTyCU/JJZIuZBYXJeVBxPVfNZEGCAOStb5d/thDu85YIfOeX429E+pXde89Hvu+xXDh2e+9Z589BvSPiOPnReac4ILURUGx+u2+HRcpWGcOxtO/V8DaH7r8fXwcZW9mJ9kvMKi94Rox79As+YOAtVuZtvx06rJ5z6DQ896fQH3fGuD7rDaZ+86Qt//cXPXPGFf3zPZz7xD1/5PFg744oANsjzRL11wg2w0KcbKfoWcWOy2IYkJ7zN9buecPu3PulH73bbO9I+pT/85F8/9fde5rV7v7F2pKkDx8HNAUbIafCKYYIbTiVFvK7CmEyI9XhOX5vd3OC7vf2/Txr8THONGCMKJIOYyzNwbmp63zcwVOFMSTP/5UeNtHoLZjrrLvf+mYc++fQT7kBdunU+/PKP/cnL/u49h8wXoG6Kbj6HRmzZnjGxPHhsQQwm2+QFv0Nb88Auc+eS9Tjytif92MHb35n2Kb3305948lt/4eZDt9Zq/CPzR3tGtj1jwtSgP0ZNSQKJ9rpyy6e//X9Q' +
  'taZKF+TOB2IMYKpmh0YgAMKogIm6ZqsVH3/gNj/xkAsvuscOT3P8/Zev/3cfuPSvvvBpGncNxVgBdUnqCGRWi/PH/56/yDH8VSO703G3fcsFL9z9KzR2TO//7FXf9daX3nTr1yiPJDvepDCC8Y3Xplj/cD8pXZCJMLbegH4+cOL3nVdPS337l+h82iKD4msn2n31o5bw3q4db//EJgeF30VsX4VYpv/6oCc9414Po53SyceecNE9v/nPPnfVp2/6goiWjoNS8+zaFYbQHKTv5KrqzqGV5y86l9f5uKKkcjYkcvvbHPemC37kG+94Gu1T+sh113zHm1/ylVtvJtoWk4iP/hmT3jgQnAsyZXHHOeRc0MQXjVKwrcwXJp9ZoE9LEXWLYU+gunLRdmmX4wiAlkKPuvPBZx38FtpdOu7AbX7rnGc//E73JHb/NWZTQjo35zoYM4RyJ+VDifxs+a39Ftko/0++6nviMce+8YIXPHAvL1fZnv7iuk9+x1tectOhr9E4ruPJe5UwUskwHyGcibCvmCwmy6wy26AINw5NisMeOPF7H29GZZ6OiG3SqMsOLImDxb+AYds4Uggw8jvNWIzvxNWxlzz6+/cUYVxNB55yjwf/2eeu/MebvujeACm2pL7iS3xrl5g6+kMoxh7m0uq7vySoV6lSX7xDa90ufeLzH3akr9Do00dvuPZJb/65L33tpl1yxk6IbwYU7ocYlCkRCWXZPsR0EqagBV0lqTszzDwmXxFlCwU41siMIlZYhM0nRnKheOT+wrs98JTj9jwnXPPHbz/24kcU/jDLJbK3DfuGC7HaSGdXQXZK1R7/cEIDH2p9eb1icukFz3/EXe5F+5Q+9oXPXPjmn//yLV8dcQbnBSvGw5QZwr2BfuCMQDv8IeQeiF8jZ3DWBHJtUn0nmPYO2e+xkdma27KuZzH7brGayawxZiVlRigR67KVmjoZOOPEI/T8i30855nvedUHr79mjhdxMKWn5sPs' +
  '55jFNBBNkVPSQO9mpnPcgdXrzn/uI+68b5Zx5Revu+CNL/78zTfW6oP0MgGC/ksrHeSFGqZBmfYhAznU80o6g1r54ZSy6aRlk5roWzmlxlqtwQtWuThGUt53pNZTDs64/V3oSNPaPl77uIsfced7VgpTIiv1StONxoOcRnHiJpuuxWxOHzsdeO35z33UqfehfUrXfPmGJ77xf93w1RsDl5QIglAtPeQt/gHBTUmsw23VTfTTmQZlNtlaVcrxFPMIqaPxXEdl/VLOzvpGzurdl7G8+vlmcOXsplC57hlt8hDTCLr7CUcVTVrbxyWP+4FHnXKfucw7Zp+6zP6n1DrrPGQO3apWc0VJbVVRq2ahXz/v2efc9Qzap1Qs48WfvemL5nS5M6TzPYOjHcf8K+aGPhmUkCDuWEmIAjlkU0kin9NFXpCZtHLXy/+VMzFbqZzhwOJkl3qpHtvQbbpYWSIcKWM/6oRHAAAQAElEQVTjoXHS5vPKG2+go0vHHlj91uOec/Yp96lzFN1YELrrzgxft5T8W2vBkRYdPDBNr37CD377PR5E+5SuvfELaz/jH2/8p3bFpKoRGXnsH8A1+BeP/YJMHlQftK0y0b3IPOSfrSb16MDxz3xcYYLqkIkPE25YxPjgqds/1WCL5vF5gViIwyhcYlDbnL7f7e5y9l0O0tGlAzz9m3s95P997qpP3vh5n3eQga6+GlksuAEwCxTV/GVdiV75uGd/Z7zC8WjTZ2/60vm/87PXfPl6GNqbUf9onzGJ4/A/WLbuzNi9TIEgmDIHT7FX1CkjzNJsERlC7IAjTwWsEPSE6m5W/Ncl3Hn06Zhp9drzfuCsU+4DKjgpkMPH1pwZVkw0q2w2208vP+dZT773N9M+peu/euPaz/jkl28IDYoywL/2//gTfQJgiIG/wtapY5m81VNJYijJjKDU2iiqF7HGUHUkZjJvwt2K6j6UIdsG9xpznMscxDyMOr5vytvYpn7GXKYOGwnr' +
  'K+/67CeuOuqRpSazj4PleRvzk0o1pT71l2bVkwiZY5NJXvLoZzz9Po+gfUr/9LWvXPCmF1/5hc+FfwDjd/gHQHRGuMGs7h+YbxEuIXon4CK4v0IU7GiOCQmebGSScyjI9BGAyga/OkyzxLZrqpDjxk4rXxkGcF7D0dyUyvCTvJmbD9/yo+97vZDQfqS1fVzy+B88+9T7iq3yV5LwWQwBq4hvBSmD5c+e9bRnnfFI2qf0pVu+euGbfv7j//QZ7w5EKvmJlJio8w8o2Bs5A2U2PESYTStVYgkeGj230mhieoRWa5/jseEBN641UXqwQ3RsM8OCEd0uu0diJwTgwDWQ+embvnSnY2/7sJPvTvuR1v7HRfd66Hs/e+U1a/8jAGW7RMV2l4m3YhP5+B9n/pvnPfCxtE/pK7d+be2BXnHdJ+NUN+qLb3CzEV22RD9bCe2ZLGG7v9J4PHlwpdbPEJAwZWtlZA+i+kZzxZ6/foco+SYyUdh97OHWTOxDmc0O1hl+4orf/8AN19A+pWPWwasnPPfcu53BQWkcbOWzPE387x96wQu+6Vzap7ReZf3Ot7z0L667hrghB+QMj1QSLUc/s0/AC2RT/2SZjZ/Rr5hQG/1EBQfsVUrV2QqpJ2dmbMNTsIktBLsjbIMcURoLi1HQDHHJMhSl/CSH5sNvuuaKc08747Tjb0/7kVbT9JTKH1+5geYYy+1/VWX9/w8/8Nz/9i3fRfuUbjp0y3e85aUf+MyVcUqWZgr1Y8vODJfQnxnLlPwWRr0quRTR4Axt4aHIM5nlcju2MSFnCFEa0HL+ksmHd905Rv7DHOBWu/1+5fAt3/1Hv/bhz3+K9imt4x+vP/955552f21cqVJSf/APfONj/ucjv5v2Kd18+NbvfusvfrD8Rg6SQSAXkcrUZOuR2mXYQWYsKSNzbH1uZZiWIrMbn2NzrrdKCjsSd4jdJzG2KJ6/eiDs7oe52I3/7IVruvXwoUuv/shjTr3v6Sfs' +
  'zya8NX9cdPBhH7ju6qs2YYbieMxVm42vs3Y/X/roZ9I+pVvmQ0/93Zf9ybUf23zpcW8zEFZ8A4vRLtdmBbOgHAYCt1JHskck6TYqVX/dLY2OfkStdXsmFxBDKLNHQYRjbGVQEAd+vbqm5Yve9Wvvv/4faJ/SbaYDl5z/vPNO/8aqpevxPfd9xC+e829pn9KheX7m215xebEMw2aHzHGkMi2XdAyRu7m5F4zOhDp0wfot0yRVKGuSZIYy6lTq/dz4HM8Apz1Z62gnEsUATkEIRKQzkXo/NDrps2orW+c7RPbuvXL2kMxvuPpD55x2v/3ij8385eDD3v+5q6/+0vU1WvqUez/0lec+e79eoXFY5u/7/VdcdvVfbr7sgPgmErrL31Nqz8i2Z0x22M8BWvEWmUMJ+ruQfWqsrLP0iF5UYX5J1D1hHtlysRh89GRjQJvB+w9/5X3XX037lNb88bpve/65p99/3YoL7/ngV533nH20jIvf8etvL5ZRB/xWMDduAvIHZdrgPnbZSNATmTPIHb5M6hDc7Hioa34OpZifwaFJ9TnKu1Szn8HNOKTH8Cd7uWRWEtE58yz0ugUmq8j6UjYXv/5c88elV31kvZx2j9ueRPuR1vzxzPt969pKfu7s79nH1+489w9edenHP7A5ajkgnvOLPtwFK9BCnEMkP2NypDKlfUIuZO7ENMQnv/G/jJs6MgImSsEWGjaP+wkbVD/13eGD1/EHbvOm85935l3uTf/60roha8t43cfev3yTxuYCZ/xwabFtbzJl4TFGl7o7mYsmOFH4DTaz0EOBIL0L8YiS5PxAFAQheitbP+quENxdMZfVGVsBmW86/LUnv/OX//y6q+lfX3rhu199yd+9zydfypVGmG0fih45mZoXJjaJo9SfNp0jLdT2Lcr0+V6qyO+LSBjBVpkSTqPEXfPbCPs5NskGv3oc812ioS+dXAobRNMIykk2d/mpz3/z4UNPeecr/rXZx4su/+3X' +
  '/M17KXfRMGmGGP4jjpn8gzjn5dgvUNe3KHPbiknSbgeZvNX72fgcx33POZy5h5bGofp96OUuluXl/OOy69OH58Ovv+pDj73rGXffv4cQjyb9+J+8/hVXvHtzJOOekd08Y0LOuF+PZ0x4d8PWnmTSxGkFpF9hYSJu3V43WNvEXTNym58tP43yc+x4gLrq5a8dvvUp7/jlP/nMJ+hfOq0t4+V/8YfpFPsfx2rixejMBov+sZCWIpX57oBM6OdeQdAnxUwZM3DL7tg6Y45dcEbjPG7Nr7kIcMAZMLTorKm9H5bD6/nLWaccvOeJJ9O/UPqp9//eiz/0+6oWjVq6A+K3uZO9TPn6rLKaVkx7lGm/mhCxNh5xQGTK+RPf0MiWnTMo4yBlQhTC55o/vvOyX7r80x+nf4n0Cx9550++763UIFW1S5yXkIo9k5DKW1pNyBnQkdjDQx5q5aWKUGYmIWrU5vgLMtfM8ZjWpo7Wz6BmaoSChmWlX6WE/L9z9YfPOvU+/8z88cq/es9/+OPXdegMT6Lrkz08zUaL/sqShJ1lNjzBkXFnphmxV9lDyjtYdFxye+xmMTRGAMhqrD4nNqwwxXqBWffG/zj01He+4p/T/3j13/zZi97z20QjB4GdPbClHS4NmW2r266lJvq5zT+IjNSyF7XsRdSxF4cmDAVRl4Z1KnPQ7vwMtMc+v+DHyH55OX+O3FHDMXJolkuv+uBZp973n4E/1pbxwne9WkaogtGad/AzdsEZPVKt30DODjKjV4N9x6vBu5WJmkyIUTO1lgh83KJ2bkLDeU2fH561R6P3/Az84fnNxsvhmj8u+vrPXy752Pt+dG0ZJDAviI6AY1piRwUrJ85g6mFKPVIXpFkGJm40AWYLfZafW2nUbjShTpMDxz29/k7dwKIj7cVvgPPbyo7yL4zceiiH5/kNV37w7LX/cbs70dchvenvP/SD73jlnAZpkiN7xoTGcQ6xl6ugzFRqi8yuZ6R/YQvW' +
  'uGuZTev8MkZIM12M7ZcyhqKsW+vII/GEFkpNfh4N8Y1F31L54+swf3nbVVc857JX1l8m6qtPn9xq7kwxKKlHSLOLrJOYhjqZ3H4BX23AN4l1lu4doybsLamtO3B853NsGfvJr/Rj1cJcgyDjcv5tnNHkX/PHpVd+6FtOuffB2+3bq7rWlvGM3/slyZyxJeYYmu+Azq73tiKV9iRzz6usvCRzaQGvMkfLGUQwfCZb7lM7VvU4GKacf28zprX/8Yx3/Mq7r/1b2o/0nk/93fdf9qtLqEracqd5+F72mc5w7tumLU0PbJO5zENwvwL03b3j7t71rTOZLuHA8U/fMIcs7/si+FMOOwTs3c9YqKXPv6jVoQ1/fPDMUw4e5av+1pbxtLf+4jraNuK2wW8fLXv++xr9bCXEmSNnL9nWuqEEe1bWZhbUWC7OYjQFJBwBe/Qz8OxotI6SGRlQLW9eRzk/7bJXHA1/vPfTn3ja775svQ4cjWm05U5n5pHm2ziVsBXWAP/XMM02/wAqatkLcndqB9NsaV3LXupzPO3RtCNn9PZLW+0XclISs1vOyGNzz096PMt86d8fIX984LNXPflNL/nqoVtMXtbHx/DdvP1zFzOFHVizcXeWZe6wYkJLq8GtTNn2blNNE3WcwTacRUyNGxhQb7+EkQ/MCqm3U2rGviHacrWIMCqvs33aZb/87k/tjT8+ct013/Xml9x06FaVmVEVtdKgpdwp1nxCHwBSuWkLZcZl0CT3WpaZ2JQHk0p4mMWjLUNxW1pnPsdxhTlo68wiY4i6/OOyssfIxxGzy5o/3vCJD5556m7546M3XPvtv/PiL99y88gn6KLAu2CFsV81jlSWc7timj09Y3Kk7zbdWmrjkLY4ZhhCOcaqHMFEv6TfmVEOjYJYXRoC+ZApl2U4bR+NPoMv68jVG/7+A+vPR5123y2/1XhY5l/48Dsvfuevb14jHAlZCjHU/gv9h031DCkbyOQx6zSaUC4V' +
  'mbH/U8/wgjQUO5BpKlFiL45jvuNr/0MI2Ykzqv1C/m18sxi5Wyi7l8hHh1TDxIPvdPff/LYfPOOOp1KXrvzidc+57Nc+/Ll/SNr6uLzHp8GMM7pWD58xcf9gVzy0g0yK65lZ2zMNt+20HtRJ4JNe+x/j9FI4dqHKpgvGao3Mpe30rWVheOLFDqW03/oRp9z73Lvf/7Gn338dK1u7F+/+1N9c/qm/+/PPXBmdkhq3K5mqv3Q3ifZwmweO9mJvHLE58m5ufN+61Nv1LYvKHJ3fK3t4HKETTUvd3ZaVHSIfMkSbfJ3XFLZhUYat2P2KyXbdBlodAXtRPyuh/vGFUeuyBH/irZ2p48lRJIN5NMaN8m+blTQDcJefRzV83dcUGIbkRsneHcsVYVuS/0/uiPQdzbl1qBVk4dyiJJOobx01cpja+9i2jpuZ5qoYOYfREgEHyJBCw157ihutsAgKjfN9fjs1zh/02A5PCwjQZzEyI25BVdJcGn0kKupYdgHxkiOhjRwaayWdbomHxCXU/hncu8xt1rqF+5i1avp8ooGvyzSIMQyR3abe26dsm005E9ghbCDf62+RCqDv5fBQz0Zbk5k4g7ehaigNMpumjHGgPltGKsru+n/8HtJBX/WzOab+Pi7f07hHK0S2bNvPyD2SdjeLCeuW8kr0PMZrzfrXC0tiMaKRd9LykNAyMuJDRm/DIaKxTBowX+a8ru3Wooxgb1jllLbP99I6oR736PHIHvaddDIlvYcUwOwz6XLcPGNSTpIbFhNEPmrZQFvex5XkO165R2druXEhMvB2pmmRxElp0oobJC16SKAHNSoln4CzpxKYTTJBcCNssXWpf5K/Yl3PSe7wk7f4f9zoklaeV52fQbv3G7bMNRbyL66yOgJoYfaxBanSaWh0Q4kVNPMOq6zSyWw0SX21A+Kbfts+82plRo3D/pfUChkksQAADCVJREFUOvMthjwUfhK2rtGkl9k/K0tb/AY75JyfaHd+' +
  'wy488MWUy7ZIJW6UYdCRGykELW3eoNUilXKrQaZxBrU8lBixGcu7Ng3nJkAKnDmDsUVM7b3oWhf3pX+qtm9dJ3MlsqtnWd2cFthFlhCzwC6cJgYdMtzOGfgmtBrJ6Ufi+Nj73m7IldlLln2ykUzJYnZiwSWtxowI/bPb6Kdsb13u82lHv6FcCJuCGEP/jImhhGN4HOXnFg0BG8p4QgmBbxfRoqFNjipuGStB02RaH3QC4BsD6yS+DMQBcFP3+WHTOs6tcxS3/kFSCJmGiTqZwAZM3lnbW4e9tDleLaCTk70v2Vfk10sD1LaR1hHWrXRb1/KaQvL5kXCSBB1rjwBVzeg7RGpc7VlTewLzdHIWn1EDOaCaqdTUy61M6e4L0L40bd/a51NY37ZnTAK8nPjD8zMFf1j1g/zMQCsDfsoJBlpAFXdI1Wy5YhCaUEUtZ3BGFY+VaVDVyKGkDwUPJc6gdNgjtZOTM3PXOnDSIjN3/h/30gato06r1db4RJxGS6/nkAMwv3SjoJ12Ox3mb/1tinJjG6d2fiHZX9ky1+ehzA5bqiY37LWsCVFwRuq+1LrdrgfJLlpnWVofDmWaBBr4gltbN3FrTYi5hCK0bsrjPeWynPGarJgGKayVOwxxgyReYIhWiSAVpjSWIy9Sh+9OZgM4Dg2gRbt4bgVaR9z9a1rHI020Hwl6jFse5U7hrEp3T1NX6PDh92vl5hXDbz8OjfyGdkSEsrK8opvzJ9wkTIxsGREAEkAOZhzOqiTL6fDdy1xAqmticsa6AQ3lldum7VlC6vqRnJ1ZFrUyLkl8Kdvebap5Jh4gsk3N6NjZ5gLaGtS6kYYwCjjwwOQzGhKqWqS29Y+eMaF+9GXccTlAKnVIJco81MnkljMoJDTtauY7TFkmDcTQEbJsK7HlDJTpWoXP0Vi97LQzoxmhZccnX4SClUiGawpMJMusEDWO1xS2+xkhEzVHmdgNQyRhAzqtmLq5gOz9GRPUCjNi60YS' +
  'uDnTylHd80xTiJbubym1opTYM2ViEP8G3dOUrJYXZetpVQgkY008KBs5tdGMBscqlai+4JQH0lrNy3qfdY3JbHXRKWBuBfuvxERe61yU2eKyZsUW6Qvj226I1nW9NL4X3F2t59xAxq0rslna1uWbqffXW2fG0eE1ReaTffX5hboX01p+CRm5rBztmsLgnd+yuzUF6VuRMeScwQtIlU5m0zo7m1rXyvGObrXKuhE1e0SAhwQ5QygLSq0DOTuxrPd5/K4sZfM3O+1GxEH+AYK5i/Rl2e38nmAU9H/EoxG0USS+DWMGMSTTmFpQJmN7oC3U+QettLaBPGgdU/Nv4EUNk2bgrnU8al3jz1GoyIuf3N8vrvs5iEh2u2LCGWFbIhnSjMoUNquWi5IJsqIcgcIISQYcRMExgqnDqGq9J4+nl9kwB7ROhpHKAecR0W7Xg7a3DuePkv2VPbdO7Is/K1ttsppjmlnkZ0xMEAc8YLbNhJ42wxdGtghhLS6ZiPYUqeQOjhlJbF44DVrRyKGWIQYgo6TZcutcLjKEf/QyqZWZtdIvMMXA3u6mIlniltZxz83QuhXYF8vYcx7NkglHQc2vf2lkj3bYIb7hG6x3jH7qUDXmoXauH0KTTMljMDlS2xbJSJOddGv6s40PbZG5ZT0ItEPWGbXO79Fu1oOws8rHRMEZZByQOAPAXFLmGEr5CfLnAnZEBrPEGVjv3lHlCiakMqABZTQyuzdo0VZUtTK5lel9QhmpI87ouhUO29ZlHmLaI8sCf2LrOGvSsOxKRqOXfZHei97iZwQa9LuNsYM1BVlihYytLId6H5t37xP42Y4nlj2nFp2S5iJJwrboJ4Umic863Zaiw9tlSusL7v0JOdTK07TFuu1wbNELfgYWdvsmN/Dhv4wA7sCYsEiU13iTHMr6D9RyLEJmlRmsk7O1yjStI0pF4l+0KI67xuUOTjJ54P20ModaNq1zpsn3OmVrVSlpteBnEPWebTod2xVG' +
  '+Rs07Pw0GKIqrg5RtTXSlxEw8JYGPESDp8FwRKeBVjshVUsiQ3StW9QK5GB/qpIN63Ars/OigCq6ez3QKtLEi8jrjZyIBr4CNajMZRtUUYuJhKoOAnjImYfAP+AxUlsRneBG5hKqut7gBWmeb8RD2Y2ggUzu5CQe4uzxsGvZatN6Udkh2/29XjNHgxhSm2qtjwINkB/xSuV32wYrJiVPx0O78JYbnsAaRzKFFtcmGs+ftyM45FGCsOz2eRCBTqFufnEk60HGgtE6Sfq3z61sb512Sm5dnyZqPF5NnfXtxuK4ZYgom3c8dEji+JtYJ2VzLA5YZ2j5ViwxDXOHJF5gnYEwIicV0IQz60A20J2ARGjhs/H/2h4jbhu2JJPT/Wpbx02TFtJqwc8Q+Rd4xgTkmBK7QVWLgA43srtVVtCqrwXl7H09SI93fm4FdZMtrUNFd2JZm3Uytf7KDil+V9ZsyFELaBsjbDFt97rVW0Fb5rEJL6Gq9Q8oCCb05ThusiXO4DFSiRqVKkF0reNWJiU/bLv3k3qJgoc6jyfLjL/QcdgJg14aPbeyY2qelaV23a+mXcxoZHn3s9n46FmVndcUaImfYoRt9NmJvZZkin9BNRsvqm8dtayAjCigGtOQezpN7BgktCwr7c71bdFP+Jtk7pimMNTAgaKEeYQGyA/opRE6DYv+gdlS4m2MhZoQRla2sxftwF4pW2IalMJbW8dtRZ0KJrNhmpDZt65hiJHMxosibBo1VaS7MJK5mFaDMZ7cohnGLUqoyqPaqCwIpf1ZU4C/GQF59AWkxpoCL/AQnGs1SYjfCakj9pIdWjfSSiTL6c52fd7t8gcJskXmLlLzrCxntIWloQ3q9wYmCRONf7AsBwWxfwCqqEMqEzX+Qf5DuRUos/m3iKpWqbZnqJWTPqMjtrfOZHrrTJOhTOplNs+66b+tz63sKa3G1keUxqXklyzN0ccIbkZBR7zsYvczLctEZHi2HeOwpgnTIiPq' +
  '4Tb2GsmUpKxU0U3ryGUvy5SudZIYa6l1u3tuZY9p1WDL/0qzE5H8Ws0v3TH2eT1kdq2Y4zaTniAhbmSy7nOMjow9mwQlBPQFmd2nZYEWFWCFQbdycouGgNNWaeuqzKZ12ippW0fSynNT3dI651GiJBP30mY5I433nlZCC7EEGo98hu8dbBkRABLiYpKJt3/RY2/x3cuUzGdxWZraoKmSNPHDhHgac0aSM9JNdvMSyL37c0ssi63LEo7EMgh/V5Z0EtDuBIM5Afvo3GOU4R9lr5sb+PUyOcnkVtpAJvUyCXlol28H5EYTwhYx6mM9g2N5I6AVQ9s9FV7qpb5xqX/wLjDMmEatawTtMa1GCNMxLCxy98+Y0JK3HOOiSd/lmgLRtpnOkfxeGuoW+i0/Ide3rtcqt26ZvUa6ZTkhnjtOXZBp14etO4o0Da24yZQNE9CwxzWFJC19NjEDThm4k8kE0E3SmJBvWly2SoDMpnXONK3M6CDE5bB1adYQAht8c1Pa2Qv6eUGmSeDxDTvq1KzKyq5XTAaIHyIAUYUyZS9rCklmRrOPvtyhauc1BZApu3sazLRi2u5n5FjzSLdoKbWtAzmZM7p3m6bWEYjelzTeCQZpwZYBwJzx3SG1N2PEBCC1d2VypA/koVYpW4vUAfhGreMWqQ1ndP7BYtIMnFpHWSDlXmo0oU7h6PPcOuJR67Zpt7fke0jBsAc8MUYbLXvLLnQ0R89yOpkgIWTKOFKZgL3EeR1z8I6RyiWZ2Lr46J8xodE8yH2S/V8PSj4i7VOyxyGruVX51ULj0GxRK7UvG31grl+vJMUq1MoVrvN8IYR8tMbkFJlYmWcDpqHBM6hWhuETlAWZ1dNfkFnPCT5VO2yWQD8MWweaN63j5bvXty7ltVvELhPiHF+PtBpghbJPAFGNnI2WELAFVR3iEQEgJ19ttTqyZ0zIsQtI7VtHREseTy9zB8Q3Wg2exB+1TnseaunYi8DRWLK1o05pVRbM' +
  'HlAFexJ9dYNHgyKl0k4QTM3Az0RN/D/78AsJ5SSZTI2/YjL9GGUkiaPWufYjmVBnHDatA/di4M/xqJdS60wmY+uizxlWTHiHPju69P8BAAD//+epx/0AAAAGSURBVAMAYbcETO7v2yIAAAAASUVORK5CYII=';

let ICON_180_BYTES = null;
function appleIcon() {
  if (!ICON_180_BYTES) {
    const bin = atob(ICON_180_B64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    ICON_180_BYTES = out;
  }
  return ICON_180_BYTES;
}

const PAGE_CSS = `
  /* ==========================================================================
     shadcn/ui 设计令牌（neutral）
     颜色统一使用 rgb()/rgba()，避免 hex 简写在不同浏览器里解析不一致
     ========================================================================== */
  :root{
    color-scheme:light;
    --background:rgb(255,255,255);
    --foreground:rgb(9,9,11);
    --card:rgb(255,255,255);
    --popover:rgb(255,255,255);
    --primary:rgb(24,24,27);
    --primary-foreground:rgb(250,250,250);
    --secondary:rgb(244,244,245);
    --secondary-foreground:rgb(24,24,27);
    --muted:rgb(244,244,245);
    --muted-foreground:rgb(82,82,91);
    --accent:rgb(244,244,245);
    --accent-foreground:rgb(24,24,27);
    --destructive:rgb(220,38,38);
    --destructive-foreground:rgb(250,250,250);
    --border:rgb(228,228,231);
    --border-strong:rgb(212,212,216);
    --input:rgb(228,228,231);
    --ring:rgba(24,24,27,.16);
    --sidebar:rgb(250,250,250);
    --sidebar-border:rgb(228,228,231);
    --radius:.75rem;

    /* 字号体系：收敛为 6 级，避免 10.5/11.5 等半像素碎片 */
    --fs-xs:12px;--fs-sm:13px;--fs-base:14px;--fs-md:18px;--fs-lg:20px;--fs-xl:24px;

    /* 层级令牌：避免 z-index 魔法数字散落 */
    --z-base:1;--z-header:50;--z-sidebar:60;--z-bottomnav:90;--z-backdrop:95;
    --z-drawer:100;--z-modal:110;--z-toast:140;--z-menu:150;--z-skip:200;

    /* 兼容历史变量名：页面脚本与部分内联样式仍在使用 */
    --bg:var(--background);
    --surface:rgb(255,255,255);
    --surface-2:var(--muted);
    --line:var(--border);
    --line-2:var(--border-strong);
    --txt:rgb(9,9,11);
    --dim:var(--muted-foreground);
    --pri:var(--primary);
    --pri-ink:var(--primary-foreground);
    --fill-ink:var(--primary-foreground);
    --r:var(--radius);
    --sh-1:0 1px 2px rgba(9,9,11,.05);
    --sh-2:0 8px 24px -12px rgba(9,9,11,.18);
    --bar:rgba(255,255,255,.86);

    /* 语义色 */
    --ok:rgb(4,120,87);--ok-bg:rgba(5,150,105,.10);
    --warn:rgb(146,64,14);--warn-bg:rgba(217,119,6,.12);
    --bad:rgb(185,28,28);--bad-bg:rgba(220,38,38,.09);
    --idle:rgb(82,82,91);--idle-bg:rgba(24,24,27,.055);
    --c-trae:rgb(5,150,105);--c-wb:rgb(37,99,235);--c-qoder:rgb(124,58,237);--c-doubao:rgb(8,145,178);--c-mm:rgb(234,88,12);
    --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  }
  @media (prefers-color-scheme:dark){
    :root:not([data-theme=light]){
      color-scheme:dark;
      --background:rgb(9,9,11);
      --foreground:rgb(250,250,250);
      --card:rgb(16,16,19);
      --popover:rgb(16,16,19);
      --primary:rgb(250,250,250);
      --primary-foreground:rgb(24,24,27);
      --secondary:rgb(39,39,42);
      --secondary-foreground:rgb(250,250,250);
      --muted:rgb(30,30,34);
      --muted-foreground:rgb(161,161,170);
      --accent:rgb(39,39,42);
      --accent-foreground:rgb(250,250,250);
      --destructive:rgb(239,68,68);
      --destructive-foreground:rgb(250,250,250);
      --border:rgb(39,39,42);
      --border-strong:rgb(63,63,70);
      --input:rgb(46,46,51);
      --ring:rgba(250,250,250,.20);
      --sidebar:rgb(12,12,15);
      --sidebar-border:rgb(39,39,42);
      --surface:rgb(16,16,19);
      --txt:rgb(250,250,250);
      --sh-1:0 1px 2px rgba(0,0,0,.4);
      --sh-2:0 12px 32px -16px rgba(0,0,0,.8);
      --bar:rgba(9,9,11,.82);
      --ok:rgb(52,211,153);--ok-bg:rgba(52,211,153,.13);
      --warn:rgb(251,191,36);--warn-bg:rgba(251,191,36,.13);
      --bad:rgb(248,113,113);--bad-bg:rgba(248,113,113,.13);
      --idle:rgb(161,161,170);--idle-bg:rgba(255,255,255,.07);
      --c-trae:rgb(52,211,153);--c-wb:rgb(96,165,250);--c-qoder:rgb(167,139,250);--c-doubao:rgb(34,211,238);--c-mm:rgb(251,146,60);
    }
  }
  :root[data-theme=dark]{
    color-scheme:dark;
    --background:rgb(9,9,11);
    --foreground:rgb(250,250,250);
    --card:rgb(16,16,19);
    --popover:rgb(16,16,19);
    --primary:rgb(250,250,250);
    --primary-foreground:rgb(24,24,27);
    --secondary:rgb(39,39,42);
    --secondary-foreground:rgb(250,250,250);
    --muted:rgb(30,30,34);
    --muted-foreground:rgb(161,161,170);
    --accent:rgb(39,39,42);
    --accent-foreground:rgb(250,250,250);
    --destructive:rgb(239,68,68);
    --destructive-foreground:rgb(250,250,250);
    --border:rgb(39,39,42);
    --border-strong:rgb(63,63,70);
    --input:rgb(46,46,51);
    --ring:rgba(250,250,250,.20);
    --sidebar:rgb(12,12,15);
    --sidebar-border:rgb(39,39,42);
    --surface:rgb(16,16,19);
    --txt:rgb(250,250,250);
    --sh-1:0 1px 2px rgba(0,0,0,.4);
    --sh-2:0 12px 32px -16px rgba(0,0,0,.8);
    --bar:rgba(9,9,11,.82);
    --ok:rgb(52,211,153);--ok-bg:rgba(52,211,153,.13);
    --warn:rgb(251,191,36);--warn-bg:rgba(251,191,36,.13);
    --bad:rgb(248,113,113);--bad-bg:rgba(248,113,113,.13);
    --idle:rgb(161,161,170);--idle-bg:rgba(255,255,255,.07);
    --c-trae:rgb(52,211,153);--c-wb:rgb(96,165,250);--c-qoder:rgb(167,139,250);--c-doubao:rgb(34,211,238);--c-mm:rgb(251,146,60);
  }

  /* ==========================================================================
     基础层
     ========================================================================== */
  *,*::before,*::after{box-sizing:border-box}
  [hidden]{display:none!important}
  html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
  body{
    margin:0;min-height:100vh;min-height:100dvh;background:var(--bg);color:var(--txt);
    font:14px/1.55 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,
         "Helvetica Neue","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
    -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;
    font-feature-settings:"cv11","ss01";text-rendering:optimizeLegibility;
  }
  ::selection{background:rgba(24,24,27,.16)}
  :root[data-theme=dark] ::selection{background:rgba(250,250,250,.22)}
  @media (prefers-color-scheme:dark){
    :root:not([data-theme=light]) ::selection{background:rgba(250,250,250,.22)}
  }
  *{scrollbar-width:thin;scrollbar-color:var(--border-strong) transparent}
  ::-webkit-scrollbar{width:10px;height:10px}
  ::-webkit-scrollbar-thumb{background:var(--border-strong);border-radius:999px;border:3px solid transparent;background-clip:content-box}
  ::-webkit-scrollbar-track{background:transparent}
  a{color:inherit}
  img,svg{vertical-align:middle}
  .skip{position:absolute;left:-9999px;top:12px;z-index:var(--z-skip);padding:8px 12px;border-radius:8px;
        background:var(--popover);color:var(--txt);border:1px solid var(--border-strong);
        text-decoration:none;font-size:var(--fs-sm);box-shadow:var(--sh-2)}
  .skip:focus{left:12px}
  :focus-visible{outline:2px solid var(--txt);outline-offset:2px}

  .login-wrap{position:relative;max-width:1480px;margin:0 auto;padding:22px clamp(16px,3vw,34px) 64px}

  /* 品牌区 */
  .brand{display:flex;align-items:center;gap:11px;min-width:0}
  .mark{width:36px;height:36px;flex:0 0 auto;border-radius:10px;display:grid;place-items:center;
        background:var(--primary);color:var(--primary-foreground);
        box-shadow:0 1px 2px rgba(9,9,11,.12),inset 0 1px 0 rgba(255,255,255,.14)}
  .mark svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:2.4;
            stroke-linecap:round;stroke-linejoin:round}
  .eyebrow{font-size:var(--fs-xs);letter-spacing:.01em;color:var(--dim);display:flex;align-items:center;gap:8px}
  .eyebrow .ver{display:inline-block;padding:1px 7px;border-radius:999px;border:1px solid var(--line);
    background:var(--muted);color:var(--dim);font-size:var(--fs-xs);font-family:var(--mono);letter-spacing:0}
  h1{font-size:var(--fs-md);line-height:1.3;margin:1px 0 0;font-weight:600;letter-spacing:-.015em}

  /* 登录 */
  #loginView{min-height:calc(100vh - 44px);min-height:calc(100dvh - 44px);display:flex;align-items:center;justify-content:center;
    padding:28px clamp(16px,3vw,34px)}
  .auth-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,400px);gap:64px;align-items:center;
    width:100%;max-width:1120px}
  .auth-intro{min-width:0}
  .auth-intro .brand .mark{width:42px;height:42px;border-radius:12px}
  .auth-intro .brand .mark svg{width:22px;height:22px}
  .auth-title{margin:30px 0 0;font-size:clamp(30px,4vw,44px);line-height:1.16;letter-spacing:-.035em;font-weight:600}
  .auth-lead{margin:16px 0 0;color:var(--dim);font-size:var(--fs-base);line-height:1.7;max-width:46ch}
  .auth-points{list-style:none;margin:26px 0 0;padding:0;display:grid;gap:10px}
  .auth-points li{display:flex;align-items:flex-start;gap:9px;font-size:var(--fs-xs);color:var(--dim);line-height:1.6}
  .auth-points svg{width:15px;height:15px;flex:0 0 auto;margin-top:2px;fill:none;stroke:var(--ok);
    stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
  .auth-platforms{display:flex;flex-wrap:wrap;gap:8px;margin-top:28px}
  .plat-chip{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 10px;border:1px solid var(--line);
    border-radius:999px;background:var(--surface);font-size:var(--fs-xs);font-weight:500;color:var(--dim)}
  .plat-chip .plat-icon{margin:0;width:20px;height:20px;border-radius:5px}
  .plat-chip .plat-icon svg{width:100%;height:100%}
  .login-card{width:100%;max-width:400px;justify-self:end;padding:28px;background:var(--surface);
    border:1px solid var(--line);border-radius:14px;box-shadow:var(--sh-2)}
  .auth-card-title{margin:0;font-size:var(--fs-md);font-weight:600;letter-spacing:-.02em}
  .auth-sub{margin:6px 0 22px;font-size:var(--fs-xs);color:var(--dim)}
  .auth-foot{margin-top:18px;padding-top:14px;border-top:1px solid var(--line);font-size:var(--fs-xs);color:var(--dim)}
  .login-card .hint{font-size:var(--fs-xs);line-height:1.7;margin-top:12px}
  .lbl{display:block;font-size:var(--fs-sm);font-weight:500;color:var(--txt);margin-bottom:8px}
  .field{display:flex;gap:8px}
  .field input{flex:1;min-width:0}
  @media (max-width:900px){
    #loginView{min-height:auto;padding:12px 16px}
    .auth-grid{grid-template-columns:minmax(0,1fr);gap:28px;max-width:440px;margin:0 auto}
    .auth-title{font-size:var(--fs-xl);margin-top:20px}
    .auth-lead{font-size:var(--fs-sm);margin-top:12px}
    .auth-points{display:none}
    .auth-platforms{margin-top:16px}
    .login-card{max-width:none;justify-self:stretch;padding:22px}
  }

  /* ==========================================================================
     表单与按钮
     ========================================================================== */
  input,select,textarea{font:inherit;color:var(--txt)}
  input:not([type=checkbox]):not([type=radio]):not([type=file]),select{
    width:100%;height:36px;padding:0 11px;border:1px solid var(--input);border-radius:8px;
    background:var(--surface);outline:none;
    transition:border-color .15s,box-shadow .15s;
  }
  textarea{width:100%;padding:9px 11px;border:1px solid var(--input);border-radius:8px;
    background:var(--surface);outline:none;resize:vertical;transition:border-color .15s,box-shadow .15s}
  input::placeholder,textarea::placeholder{color:var(--dim);opacity:1}
  input:not([type=checkbox]):not([type=radio]):not([type=file]):focus,
  select:focus,textarea:focus{border-color:var(--txt);box-shadow:0 0 0 3px var(--ring)}
  input[type=file]{font-size:var(--fs-xs);color:var(--dim)}
  input[type=file]::file-selector-button{font:inherit;font-size:var(--fs-xs);margin-right:10px;padding:6px 12px;
    border:1px solid var(--line-2);border-radius:7px;background:var(--surface);color:var(--txt);cursor:pointer}
  input[type=checkbox],input[type=radio]{width:15px;height:15px;accent-color:var(--pri);cursor:pointer;margin:0}
  select{cursor:pointer;appearance:none;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),
    linear-gradient(135deg,currentColor 50%,transparent 50%);
    background-position:calc(100% - 16px) 15px,calc(100% - 11px) 15px;background-size:5px 5px;background-repeat:no-repeat;
    padding-right:32px;color:var(--txt)}
  button{font:inherit;font-size:var(--fs-sm);font-weight:500;display:inline-flex;align-items:center;justify-content:center;gap:7px;
    height:36px;padding:0 14px;border-radius:8px;border:1px solid var(--line-2);background:var(--surface);color:var(--txt);
    cursor:pointer;white-space:nowrap;box-shadow:var(--sh-1);
    transition:background .15s,border-color .15s,color .15s,opacity .15s,transform .08s}
  button:hover{background:var(--muted);border-color:var(--line-2)}
  button:active{transform:translateY(.5px)}
  button:focus-visible{outline:2px solid var(--txt);outline-offset:2px}
  button.pri{background:var(--pri);border-color:var(--pri);color:var(--pri-ink);box-shadow:var(--sh-1)}
  button.pri:hover{opacity:.9;background:var(--pri);border-color:var(--pri)}
  button.ghost{background:transparent;border-color:transparent;box-shadow:none;color:var(--dim)}
  button.ghost:hover{background:var(--muted);color:var(--txt);border-color:transparent}
  button.danger{color:var(--bad)}
  button.danger:hover{background:var(--bad-bg);border-color:var(--bad);color:var(--bad)}
  button:disabled{opacity:.5;cursor:not-allowed;transform:none;box-shadow:none}
  .row{display:flex;gap:9px;flex-wrap:wrap;align-items:center}

  /* ==========================================================================
     应用外壳：可折叠侧边栏 + 顶栏 + 移动端底部导航
     ========================================================================== */
  .app{--sidebar-w:248px;display:flex;min-height:100vh;min-height:100dvh;background:var(--bg)}
  .sidebar{position:sticky;top:0;z-index:var(--z-sidebar);display:flex;flex-direction:column;flex:0 0 var(--sidebar-w);
    width:var(--sidebar-w);height:100vh;height:100dvh;padding:12px 10px;background:var(--sidebar);
    border-right:1px solid var(--sidebar-border);overflow:hidden;
    transition:width .18s ease,flex-basis .18s ease}
  .sidebar-head{display:flex;align-items:center;gap:6px;padding:4px 4px 12px}
  .sidebar .brand{flex:1;min-width:0;text-decoration:none;border-radius:8px;padding:2px}
  .sidebar .brand:hover{background:var(--accent)}
  .sidebar .brand .mark{width:30px;height:30px;border-radius:9px}
  .sidebar .brand .mark svg{width:16px;height:16px}
  .brand-text{display:flex;flex-direction:column;line-height:1.25;min-width:0}
  .brand-text b{font-size:var(--fs-sm);font-weight:600;letter-spacing:-.01em;white-space:nowrap}
  .brand-text small{font-size:var(--fs-xs);color:var(--dim);white-space:nowrap}
  .sidebar-nav{display:flex;flex-direction:column;gap:16px;flex:1;min-height:0;overflow-y:auto;
    overflow-x:hidden;padding:2px 2px 4px}
  .nav-group{display:flex;flex-direction:column;gap:2px}
  .nav-label{margin:0 0 4px;padding:0 8px;font-size:var(--fs-xs);font-weight:500;color:var(--dim);letter-spacing:.02em}
  .nav-item{display:flex;align-items:center;gap:9px;width:100%;height:34px;padding:0 8px;border:1px solid transparent;
    border-radius:7px;background:transparent;box-shadow:none;color:var(--dim);font-size:var(--fs-sm);font-weight:500;
    text-align:left;text-decoration:none;cursor:pointer;flex:0 0 auto}
  .nav-item svg{width:16px;height:16px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round}
  .nav-item:hover{background:var(--accent);color:var(--txt);border-color:transparent;transform:none;box-shadow:none}
  .nav-item.on{background:var(--accent);color:var(--txt);font-weight:600}
  .nav-item .nav-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .nav-count{flex:0 0 auto;font-family:var(--mono);font-size:var(--fs-xs);color:var(--dim);background:var(--idle-bg);
    border-radius:999px;padding:1px 6px;line-height:16px;font-weight:500}
  .nav-item.on .nav-count{background:var(--surface);color:var(--txt)}
  .sidebar-foot{border-top:1px solid var(--sidebar-border);padding-top:8px;display:flex;flex-direction:column;gap:2px}
  .sidebar-user{display:flex;align-items:center;gap:8px;padding:4px 6px;margin-top:2px;border-radius:8px}
  .sidebar-user:hover{background:var(--accent)}
  .avatar{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;flex:0 0 auto;
    background:var(--primary);color:var(--primary-foreground);font-size:var(--fs-xs);font-weight:600}
  .su-meta{flex:1;min-width:0;line-height:1.3}
  .su-meta b{display:block;font-size:var(--fs-xs);font-weight:500;white-space:nowrap}
  .su-meta small{display:block;font-size:var(--fs-xs);color:var(--dim);white-space:nowrap}
  .sidebar-user .icon-btn{width:28px;height:28px;flex:0 0 auto}

  .app-body{flex:1;min-width:0;display:flex;flex-direction:column}
  .app-header{position:sticky;top:0;z-index:var(--z-header);display:flex;align-items:center;gap:10px;height:56px;
    padding:0 clamp(16px,2.4vw,28px);border-bottom:1px solid var(--line);
    background:var(--bar);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
  .header-crumbs{display:flex;align-items:center;gap:7px;font-size:var(--fs-sm);color:var(--dim);min-width:0}
  .header-crumbs svg{width:13px;height:13px;opacity:.6;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round}
  .header-crumbs strong{color:var(--txt);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .mobile-brand{display:none;align-items:center;gap:8px;min-width:0}
  .mobile-brand .mark{width:26px;height:26px;border-radius:8px}
  .mobile-brand .mark svg{width:14px;height:14px}
  .mobile-brand b{font-size:var(--fs-sm);font-weight:600;white-space:nowrap}
  .header-actions{margin-left:auto;display:flex;align-items:center;gap:7px;min-width:0}
  .header-search{display:flex;align-items:center;gap:7px;width:230px;height:34px;padding:0 10px;
    border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--dim)}
  .header-search:focus-within{border-color:var(--txt);box-shadow:0 0 0 3px var(--ring)}
  .header-search svg{width:14px;height:14px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round}
  .header-search input{flex:1;min-width:0;height:auto;border:0;background:transparent;padding:0;
    font-size:var(--fs-xs);box-shadow:none!important}
  .header-search input:focus{border:0;box-shadow:none}
  .icon-btn{width:34px;height:34px;padding:0;flex:0 0 auto;border-color:transparent;background:transparent;
    color:var(--dim);box-shadow:none}
  .icon-btn:hover{background:var(--muted);color:var(--txt);border-color:transparent}
  .icon-btn svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round}
  .mobile-only{display:none}
  .content{width:100%;max-width:1480px;margin:0 auto;padding:22px clamp(16px,2.4vw,30px) 72px;flex:1}

  .chip{display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 12px;border-radius:999px;
        border:1px solid var(--line);background:var(--surface);font-size:var(--fs-xs);color:var(--dim);white-space:nowrap}
  .chip b{color:var(--txt);font-family:var(--mono);font-variant-numeric:tabular-nums;font-size:var(--fs-xs);font-weight:600}
  .chip .dot{width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-bg)}

  .sidebar-backdrop{display:none;position:fixed;inset:0;z-index:var(--z-backdrop);background:rgba(9,9,11,.5);
    -webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px)}
  .sidebar-toggle{display:none}

  /* 移动端底部导航 */
  .bottom-nav{display:none;position:fixed;left:0;right:0;bottom:0;z-index:var(--z-bottomnav);
    height:calc(58px + env(safe-area-inset-bottom));padding:0 4px env(safe-area-inset-bottom);
    background:var(--bar);
    background:color-mix(in srgb,var(--background) 92%,transparent);
    -webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border-top:1px solid var(--line)}
  .bottom-item{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;
    height:100%;padding:0 2px;border:0;border-radius:0;background:transparent;box-shadow:none;color:var(--dim);
    font-size:11px;font-weight:500;overflow:hidden;white-space:nowrap}
  .bottom-item>span:not(.bi-ico){max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .bottom-item .bn-short{display:none}
  @media (max-width:375px){ .bottom-item .bn-full{display:none} .bottom-item .bn-short{display:inline} }
  @media (max-width:390px){ .bottom-item>span:not(.bi-ico){font-size:11px} }
  .bottom-item svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round}
  .bottom-item .bi-ico{display:grid;place-items:center;height:26px;width:44px;border-radius:999px;
    transition:background .15s}
  .bottom-item .plat-icon{width:24px;height:24px;border-radius:7px;margin:0}
  .bottom-item .plat-icon svg{width:100%;height:100%}
  .bottom-item:hover{background:transparent;border-color:transparent;color:var(--dim);transform:none;box-shadow:none}
  .bottom-item.on{color:var(--txt);font-weight:600}
  .bottom-item.on .bi-ico{background:var(--muted)}

  /* 移动端「更多」底部弹层 */
  .sheet-mask{align-items:flex-end;padding:0}
  .sheet{width:100%;max-height:88vh;max-height:88dvh;overflow:auto;background:var(--popover);
    border:1px solid var(--line);border-bottom:0;border-radius:16px 16px 0 0;
    padding:8px 10px calc(14px + env(safe-area-inset-bottom));box-shadow:var(--sh-2);
    animation:sheet-up .22s ease}
  @keyframes sheet-up{from{transform:translateY(14px);opacity:.6}to{transform:none;opacity:1}}
  .sheet-grip{width:36px;height:4px;border-radius:999px;background:var(--line-2);margin:4px auto 10px}
  .sheet-title{margin:0;padding:0 8px 8px;font-size:var(--fs-xs);font-weight:500;color:var(--dim)}
  .sheet-item{display:flex;align-items:center;gap:10px;width:100%;height:44px;padding:0 10px;border:0;
    border-radius:8px;background:transparent;box-shadow:none;color:var(--txt);font-size:var(--fs-base);font-weight:400;
    justify-content:flex-start;text-align:left;text-decoration:none}
  .sheet-item svg{width:17px;height:17px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round;color:var(--dim)}
  .sheet-item:hover{background:var(--muted);border-color:transparent;transform:none;box-shadow:none}
  .sheet-item.danger{color:var(--bad)}
  .sheet-item.danger svg{color:var(--bad)}
  .sheet-sep{height:1px;background:var(--line);margin:6px 8px}

  @media (min-width:901px){
    .app[data-sidebar=icon]{--sidebar-w:64px}
    .app[data-sidebar=icon] .brand-text,
    .app[data-sidebar=icon] .nav-label,
    .app[data-sidebar=icon] .nav-text,
    .app[data-sidebar=icon] .nav-count,
    .app[data-sidebar=icon] .su-meta{display:none}
    .app[data-sidebar=icon] .sidebar-head{flex-direction:column;gap:6px;padding:4px 0 10px}
    .app[data-sidebar=icon] .sidebar .brand{flex:0 0 auto;padding:2px}
    .app[data-sidebar=icon] .nav-item{justify-content:center;padding:0}
    .app[data-sidebar=icon] .sidebar-nav{padding:2px 0}
    .app[data-sidebar=icon] .sidebar-user{justify-content:center;padding:4px 0}
    .app[data-sidebar=icon] .sidebar-user .avatar{display:none}
    .app[data-sidebar=icon] .sidebar-user .icon-btn{width:34px;height:34px}
  }
  @media (max-width:900px){
    .app{display:block}
    .sidebar{position:fixed;top:0;left:0;bottom:0;width:280px;flex-basis:280px;height:100vh;height:100dvh;
      transform:translateX(-100%);transition:transform .2s ease;z-index:var(--z-drawer);
      padding-top:calc(12px + env(safe-area-inset-top))}
    .app.nav-open .sidebar{transform:none;box-shadow:var(--sh-2)}
    .app.nav-open .sidebar-backdrop{display:block}
    .sidebar-toggle{display:inline-flex}
    #sidebarCollapse{display:none}
    .bottom-nav{display:flex}
    .app-header{height:54px;gap:8px}
    .header-crumbs{display:none}
    .mobile-brand{display:flex}
    .mobile-only{display:inline-flex}
    .header-search{display:none}
    .content{padding-bottom:96px}
  }
  @media (max-width:640px){
    .header-actions{gap:4px}
    .header-actions .chip{display:none}
    .header-actions button:not(#runAll) .btn-label{display:none}
    #runAll{padding:0 9px;max-width:132px}
    #runAll>svg{display:none}
    #runAll .btn-label{display:inline-block;max-width:114px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--fs-xs)}
  }

  /* ==========================================================================
     页面标题、面板与卡片
     ========================================================================== */
  .panel{min-width:0;container-type:inline-size;scroll-margin-top:72px}
  .card,.page-head{scroll-margin-top:72px}
  .page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:18px}
  .page-head-text{min-width:0}
  .page-head-text h2{margin:0;font-size:var(--fs-lg);line-height:1.3;font-weight:600;letter-spacing:-.02em}
  .page-head-text p{margin:4px 0 0;font-size:var(--fs-xs);color:var(--dim);max-width:72ch}
  .page-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
  .page-actions button{height:34px;font-size:var(--fs-xs);padding:0 12px}
  .page-err{margin:0 0 14px}
  .page-err:empty{display:none}
  .panel-grid{display:grid;gap:20px;grid-template-columns:minmax(0,1fr);align-items:start}
  .side-col{display:grid;gap:20px;min-width:0;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))}
  .side-col:has(> :only-child){max-width:520px}
  .card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:20px;
        box-shadow:var(--sh-1);min-width:0}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;flex-wrap:wrap}
  .card-head h3{margin:0;font-size:var(--fs-base);letter-spacing:-.005em;color:var(--txt);font-weight:600}
  .card-head h2{margin:0;font-size:var(--fs-base);letter-spacing:-.005em;color:var(--txt);font-weight:600}
  .card-head .meta{font-family:var(--mono);font-size:var(--fs-xs);color:var(--dim);font-variant-numeric:tabular-nums}
  .table-card{padding:0;overflow:hidden;scroll-margin-top:72px}
  .table-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 0}
  .table-title{min-width:0}
  .table-title h3{margin:0;font-size:var(--fs-base);font-weight:600;letter-spacing:-.005em}
  .table-title p{margin:3px 0 0;font-size:var(--fs-xs);color:var(--dim);font-variant-numeric:tabular-nums}
  .table-tools{display:flex;align-items:center;gap:10px;padding:12px 18px 14px}
  .table-tools .list-count{margin-left:auto}
  .search-field{position:relative;flex:1;min-width:0;max-width:360px}
  .search-field svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);width:14px;height:14px;
    fill:none;stroke:var(--dim);stroke-width:2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
  .search-field input{height:34px;padding-left:32px;font-size:var(--fs-sm)}
  .side-card{padding:18px}
  .side-card .card-head{margin-bottom:12px}
  .side-card .hint{margin-top:10px}
  .badge-soft{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;
    background:var(--muted);color:var(--dim);font-size:var(--fs-xs);font-weight:500;border:1px solid var(--line)}
  .block{width:100%}
  .side-note{margin-top:12px;padding-top:12px;border-top:1px dashed var(--line);
    font-size:var(--fs-xs);line-height:1.65;color:var(--dim)}
  .side-note + .side-note{margin-top:8px;padding-top:0;border-top:0}
  .side-sep{height:1px;background:var(--line);margin:14px 0}

  /* ==========================================================================
     数据表（shadcn data-table 风格，第三批继续重构结构）
     ========================================================================== */
  .list{min-width:0}
  .table-scroll{overflow-x:auto;scrollbar-width:thin}
  .list table{width:100%;border-collapse:separate;border-spacing:0;font-size:var(--fs-sm)}
  .list thead th{background:var(--muted);color:var(--dim);text-align:left;padding:9px 10px;
    font-size:var(--fs-xs);font-weight:500;letter-spacing:0;text-transform:none;white-space:nowrap;
    border-bottom:1px solid var(--line);user-select:none;position:relative}
  .list th.sortable{cursor:pointer;transition:color .15s,background .15s}
  .list th.sortable:hover{color:var(--txt);background:var(--accent)}
  .list th .sort-icon{display:inline-block;width:13px;height:13px;vertical-align:-2px;margin-left:3px;
       opacity:.45;transition:opacity .15s}
  .list th.sortable:hover .sort-icon{opacity:.8}
  .list th.sort-asc .sort-icon,.list th.sort-desc .sort-icon{opacity:1;color:var(--txt)}
  .list th.sort-asc .sort-icon .si-dn,.list th.sort-desc .sort-icon .si-up{display:none}
  .list th.sort-asc .sort-icon .si-up{transform:translateY(4.5px)}
  .list th.sort-desc .sort-icon .si-dn{transform:translateY(-4.5px)}
  .list tbody td{padding:11px 10px;border-bottom:1px solid var(--line);vertical-align:middle}
  .list tbody tr{transition:background .12s}
  .list tbody tr:hover{background:var(--muted)}
  .list tbody tr:last-child td{border-bottom:0}
  .list td.labcell{font-weight:500}
  .list .sel{width:36px;padding-left:10px;padding-right:2px;text-align:center}
  .list .sel input{width:15px;height:15px;accent-color:var(--pri)}
  .list .lab-wrap{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
  .list td.labcell{white-space:nowrap}
  .list .lab{cursor:pointer;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
             border-bottom:1px dashed transparent;transition:border-color .15s}
  .list .lab:hover{border-bottom-color:var(--dim)}
  .list .pen{width:24px;height:24px;padding:0;flex:0 0 auto;display:inline-grid;place-items:center;
             border:1px solid transparent;border-radius:6px;background:transparent;
             color:var(--dim);cursor:pointer;box-shadow:none}
  .list .pen svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2;
                 stroke-linecap:round;stroke-linejoin:round}
  .list .pen:hover,.list .pen:focus-visible{color:var(--txt);border-color:var(--line);background:var(--surface)}
  .list .lab-edit-wrap{display:inline-flex;align-items:center;gap:4px;max-width:100%;flex-wrap:nowrap}
  .list .lab-edit{font:inherit;font-weight:500;font-size:var(--fs-sm);padding:4px 8px;width:auto;min-width:110px;
                  max-width:190px;flex:1 1 auto;border:1px solid var(--txt);border-radius:6px;background:var(--surface);
                  color:var(--txt);box-shadow:0 0 0 3px var(--ring);outline:none}
  .list .lab-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;
                 flex:0 0 auto;border-radius:6px;font-size:var(--fs-sm);line-height:1;border:1px solid var(--line);
                 background:var(--surface);color:var(--dim);cursor:pointer;box-shadow:none}
  .list .lab-btn:hover,.list .lab-btn:focus-visible{background:var(--muted);color:var(--txt)}
  .list .lab-btn.lab-ok{color:var(--ok);border-color:var(--ok)}
  .list .lab-btn.lab-ok:hover,.list .lab-btn.lab-ok:focus-visible{background:var(--ok-bg);color:var(--ok)}
  .list .lab-btn.lab-cancel{color:var(--bad)}
  .list .lab-btn.lab-cancel:hover,.list .lab-btn.lab-cancel:focus-visible{background:var(--bad-bg);color:var(--bad)}
  .list .thint{color:var(--dim);font-size:var(--fs-xs);margin:0;padding:0 18px 16px}
  .sort-sel{display:none;flex:0 0 auto;height:34px;font-size:var(--fs-xs);max-width:46%}
  .list-count{color:var(--dim);font-size:var(--fs-xs);white-space:nowrap;font-variant-numeric:tabular-nums}
  .pager{display:flex;gap:8px;align-items:center;justify-content:flex-end;font-size:var(--fs-xs);color:var(--dim)}
  .list .pager{margin:0;padding:12px 18px 16px;border-top:1px solid var(--line)}
  .pager button{height:30px;padding:0 11px;font-size:var(--fs-xs);font-weight:500;box-shadow:none}
  tr.off td{color:var(--dim)}
  tr.off td .tag{opacity:.85}
  .bulk-bar{display:flex;align-items:center;gap:9px;padding:8px 10px;
            background:var(--muted);border:1px solid var(--line);border-radius:8px;font-size:var(--fs-xs)}
  .list .bulk-bar{margin:0 18px 12px}
  .list > .err{margin:0 18px 12px;max-height:none}
  .bulk-bar[hidden]{display:none}
  .bulk-bar .cnt{color:var(--txt);flex:1;font-weight:500}
  .bulk-bar button{height:30px;font-size:var(--fs-xs);box-shadow:none}

  /* 开关 */
  .sw{position:relative;display:inline-block;width:32px;height:18px;vertical-align:middle}
  .sw input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer;z-index:var(--z-base)}
  .sw i{position:absolute;inset:0;background:var(--line-2);border-radius:999px;transition:.15s;pointer-events:none}
  .sw i::after{content:'';position:absolute;width:14px;height:14px;left:2px;top:2px;background:#fff;
    border-radius:50%;transition:.15s;box-shadow:0 1px 2px rgba(9,9,11,.25)}
  .sw input:checked + i{background:var(--pri)}
  .sw input:checked + i::after{transform:translateX(14px);background:var(--pri-ink)}
  .sw input:disabled + i{opacity:.5;cursor:not-allowed}
  .sw input:disabled{cursor:not-allowed}
  .sw input:focus-visible + i{outline:2px solid var(--txt);outline-offset:2px}
  @media (pointer:coarse){
    .sw{width:42px;height:24px}
    .sw i::after{width:20px;height:20px}
    .sw input:checked + i::after{transform:translateX(18px)}
    .list .pen{width:32px;height:32px}
    .pager button{min-width:34px;min-height:34px}
    .broken-item button{min-height:28px;padding:4px 10px}
  }

  .list .num{font-family:var(--mono);font-variant-numeric:tabular-nums;font-size:var(--fs-xs)}
  .list .time{font-family:var(--mono);font-size:var(--fs-xs);color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
  .list .na{color:var(--dim);font-size:var(--fs-xs);font-weight:400}
  .list table button{height:28px;padding:0 9px;border-radius:7px;border-color:transparent;background:transparent;
    color:var(--dim);font-size:var(--fs-xs);font-weight:500;box-shadow:none;gap:4px;transition:background .15s,color .15s}
  .list table button:hover{background:var(--surface);border-color:var(--line);color:var(--txt);transform:none;box-shadow:none}
  .list td.ops{white-space:nowrap}
  @media (min-width:1101px){
    .list th:last-child,.list td.ops{position:sticky;right:0;z-index:1}
    .list th:last-child{background:var(--muted)}
    .list td.ops{background:var(--surface);box-shadow:-8px 0 12px -10px rgba(0,0,0,.18)}
    .list tr:hover td.ops{background:var(--surface)}
  }
  .list td.ops button{padding:0 8px}
  .list td.ops button + button{margin-left:2px}
  .op-t{display:inline}
  @media (min-width:1101px){
    /* 桌面端：次要行操作收成纯图标，避免表格被撑出横向滚动 */
    .list td.ops button[data-bal] .op-t,
    .list td.ops button[data-info] .op-t,
    .list td.ops button[data-reauth] .op-t,
    .list td.ops button[data-machine] .op-t,
    .list td.ops button[data-cookie] .op-t,
    .list td.ops button[data-mode] .op-t{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
    .list td.ops button[data-bal],
    .list td.ops button[data-info],
    .list td.ops button[data-reauth],
    .list td.ops button[data-machine],
    .list td.ops button[data-cookie],
    .list td.ops button[data-mode]{padding:0 7px}
  }
  .list table button.go{background:var(--pri);border-color:var(--pri);color:var(--pri-ink)}
  .list table button.go:hover{background:var(--pri);border-color:var(--pri);color:var(--pri-ink);opacity:.88}
  .list table button.go:disabled{background:var(--muted);border-color:transparent;color:var(--dim);opacity:1;cursor:not-allowed}
  .list table button.go svg,.list table button.re svg,.list table button[data-info] svg,
  .list table button[data-reauth] svg,.list table button[data-bal] svg,.list table button[data-machine] svg,
  .list table button[data-cookie] svg,.list table button[data-mode] svg{
    width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
  .list table button.re{color:var(--warn)}
  .list table button.re:hover{background:var(--warn-bg);border-color:transparent;color:var(--warn)}
  .list table button[data-info]{color:var(--dim)}
  .list table button[data-info]:hover{background:var(--surface);color:var(--txt)}
  .list table button[data-reauth]{color:var(--dim)}
  .list table button[data-reauth]:hover{background:var(--surface);color:var(--txt)}
  .list table button[data-reauth].warn{color:var(--warn)}
  .list table button[data-reauth].warn:hover{background:var(--warn-bg);border-color:transparent;color:var(--warn)}
  .list table button[data-bal]{color:var(--dim)}
  .list table button[data-bal]:hover{background:var(--surface);color:var(--txt)}
  .list table button[data-bal]:disabled{opacity:.5;cursor:progress}
  .list table button[data-mode],.list table button[data-cookie],.list table button[data-machine]{color:var(--dim)}
  .list table button[data-mode]:hover,.list table button[data-cookie]:hover,.list table button[data-machine]:hover{
    background:var(--surface);color:var(--txt)}
  .list table button[data-machine].shared{color:var(--warn)}

  .list .rgn{display:inline-block;margin-left:6px;padding:0 6px;border-radius:5px;line-height:17px;
       font-size:var(--fs-xs);font-weight:500;letter-spacing:.01em;vertical-align:1px;
       background:var(--idle-bg);color:var(--dim)}
  .list .rgn.vip{background:var(--warn-bg);color:var(--warn)}
  .list .mid{display:inline-block;margin-left:5px;padding:0 6px;border-radius:5px;line-height:17px;
       font-size:var(--fs-xs);font-weight:500;vertical-align:1px;
       background:var(--ok-bg);color:var(--ok)}
  .list .mid.shared{background:var(--warn-bg);color:var(--warn)}
  .list .mid.none{background:var(--bad-bg);color:var(--bad)}

  /* 徽标 */
  .tag{display:inline-flex;align-items:center;gap:6px;padding:1px 9px;border-radius:999px;
       font-size:var(--fs-xs);font-weight:500;line-height:19px;white-space:nowrap;border:1px solid transparent}
  .tag::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor;flex:0 0 auto}
  .t-ok{background:var(--ok-bg);color:var(--ok)}
  .t-warn{background:var(--warn-bg);color:var(--warn)}
  .t-bad{background:var(--bad-bg);color:var(--bad)}
  .t-idle{background:var(--idle-bg);color:var(--idle)}
  .hint{color:var(--dim);font-size:var(--fs-xs);margin-top:9px}
  code{font-family:var(--mono);font-size:var(--fs-xs);background:var(--idle-bg);color:var(--txt);
       padding:2px 6px;border-radius:5px}
  .empty{color:var(--dim);text-align:center;padding:30px 16px;font-size:var(--fs-sm)}
  .err{color:var(--bad);font-size:var(--fs-xs);margin-top:10px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto}
  .broken-box{max-height:none}
  .broken-list{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .sessions-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
  .sessions-list .nv-row>span{flex:1;min-width:0;white-space:normal;word-break:break-all}
  .sessions-list .nv-row>button{flex:0 0 auto}
  .sessions-list .nv-row{align-items:flex-start}
  .sessions-list small{display:block;margin-top:2px}
  .cur-tag{font-size:var(--fs-xs);padding:0 6px;border-radius:999px;background:var(--ok-bg);color:var(--ok);margin-left:4px}
  .broken-item{display:inline-flex;align-items:center;gap:6px;background:var(--surface-2);border:1px solid var(--line);
    border-radius:6px;padding:2px 6px;font-size:var(--fs-xs);max-width:100%}
  .broken-item code{word-break:break-all}
  .broken-item button{font-size:var(--fs-xs);padding:0 7px;height:26px}
  .db-lab{display:block;font-size:var(--fs-xs);font-weight:500;color:var(--txt);margin:14px 0 6px}
  .db-inp{width:100%;font-size:var(--fs-sm)}
  .db-cookie{width:100%;min-height:96px;resize:vertical;font-size:var(--fs-xs);line-height:1.6;font-family:var(--mono)}
  .db-inp:focus,.db-cookie:focus{border-color:var(--txt);box-shadow:0 0 0 3px var(--ring)}

  /* 工具类 */
  .hint-mt{margin:5px 0 0}
  .hint-m0{margin:0}
  .hint-bad{color:var(--bad);margin:3px 0 0}
  .hint-warn{color:var(--warn);margin-bottom:8px}
  .cb-auto{flex:0 0 auto;width:auto}
  .lbl-pointer{cursor:pointer}
  .ico{width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:2;
       stroke-linecap:round;stroke-linejoin:round;vertical-align:-2px}
  .ico-lg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;
          stroke-linecap:round;stroke-linejoin:round;vertical-align:-2px}
  .fill-right{flex:1;text-align:right;word-break:break-all}
  .mt8{margin-top:8px}
  .mt10{margin-top:10px}
  .err-mb{margin-bottom:10px}
  .card-w420{width:min(420px,100%)}
  .card-w460{width:min(460px,100%)}
  .pre-wrap{white-space:pre-wrap}
  .db-lab-flex{display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;font-size:var(--fs-xs)}
  .db-sel-full{width:100%}
  .qr-box{margin-top:12px;padding:12px;border:1px solid var(--line);border-radius:12px;text-align:center;background:var(--bg)}
  .qr-img{display:block;width:200px;height:200px;margin:0 auto 8px;padding:6px;box-sizing:border-box;border-radius:10px;background:#fff}
  .qr-box .hint{margin:0}
  .qr-box .db-lab{margin-top:0}
  .nv-show-secrets{display:flex;align-items:center;gap:5px;cursor:pointer;font-size:var(--fs-xs);color:var(--dim)}
  .ui-textarea{display:none;width:100%;min-height:120px;padding:10px;border:1px solid var(--input);
               border-radius:8px;background:var(--surface-2);color:var(--txt);
               font-family:var(--mono);font-size:var(--fs-xs);resize:vertical}
  .bar-fill{background:var(--c-trae)}
  .lg-trae{background:var(--c-trae)}
  .lg-wb{background:var(--c-wb)}
  .lg-qoder{background:var(--c-qoder)}
  .lg-doubao{background:var(--c-doubao)}
  .lg-mm{background:var(--c-mm)}
  .db-pre{font-family:var(--mono);white-space:pre-wrap;font-size:var(--fs-base);line-height:1.6}

  @keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .login-card{animation:rise .28s ease both}
  @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  @media (forced-colors:active){
    :focus-visible{outline:2px solid CanvasText;outline-offset:2px}
    input:not([type=checkbox]):not([type=radio]):not([type=file]):focus,
    select:focus,textarea:focus{outline:2px solid CanvasText;outline-offset:1px;box-shadow:none}
  }
  @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))){
    .app-header,.bottom-nav,.sidebar-backdrop,.nv-mask{-webkit-backdrop-filter:none;backdrop-filter:none}
    .app-header,.bottom-nav{background:var(--bg)}
    .sidebar-backdrop,.nv-mask{background:rgba(9,9,11,.72)}
  }
  @media (prefers-reduced-transparency: reduce){
    .app-header,.bottom-nav,.sidebar-backdrop,.nv-mask{-webkit-backdrop-filter:none;backdrop-filter:none}
    .app-header,.bottom-nav{background:var(--bg)}
    .sidebar-backdrop,.nv-mask{background:rgba(9,9,11,.72)}
  }

  @media (max-width:1400px){
    .list th,.list td{padding-left:8px;padding-right:8px}
    .list td.ops button{padding:0 7px;font-size:var(--fs-xs)}
  }
  /* 内容区宽度足够时再并排显示侧栏卡片：侧栏折叠会改变内容宽度，按容器而不是视口判断 */
  .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
  @supports not (container-type: inline-size){
    @media (min-width:1600px){
      .panel-grid{grid-template-columns:minmax(0,1fr) 340px}
      .side-col{grid-template-columns:minmax(0,1fr)}
    }
  }
  @container (min-width:1240px){
    .panel-grid{grid-template-columns:minmax(0,1fr) 340px}
    .side-col{grid-template-columns:minmax(0,1fr)}
  }
  @media (max-width:1180px){
    .header-actions .chip{display:none}
  }
  @media (max-width:1100px){
    .sort-sel{display:inline-block}
    .table-scroll{overflow-x:visible}
    .list th:last-child,.list td.ops{position:static;box-shadow:none}
    .list table,.list tbody,.list tr,.list td{display:block}
    .list thead{display:none}
    .list tbody{display:grid;gap:10px;padding:0 18px 16px}
    .list tr{position:relative;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
    .list tr:hover{background:var(--surface)}
    .list td{display:flex;align-items:center;justify-content:space-between;gap:14px;
             padding:5px 0;border:0;text-align:right}
    .list td::before{content:attr(data-label);flex:0 0 auto;text-align:left;font-size:var(--fs-xs);color:var(--dim)}
    .list td.labcell{font-size:var(--fs-base);padding:0 36px 9px 0;margin-bottom:5px;border-bottom:1px solid var(--line);
                     justify-content:flex-start;gap:8px;text-align:left;white-space:normal}
    .list td.labcell .lab-wrap{flex-wrap:wrap;row-gap:4px}
    .list td.labcell::before{display:none}
    .list td.sel{position:absolute;top:10px;right:12px;width:auto;padding:0;border:0}
    .list td.sel input{width:20px;height:20px}
    .list td.st{flex-wrap:wrap;justify-content:flex-end}
    .list td.st>div{flex:1 1 100%;text-align:right;margin-top:4px}
    .list td.ops{flex-wrap:wrap;justify-content:flex-end;gap:6px;padding-top:10px}
    .list td.ops button + button{margin-left:0}
    .list > .err,.list .bulk-bar{margin-left:18px;margin-right:18px}
    .list .pager{border-top:0;padding-top:0}
  }
  @media (max-width:640px){
    .page-head-text h2{font-size:var(--fs-md)}
    .page-actions{width:100%}
    .page-actions button{flex:1 1 auto}
    .table-head,.table-tools{padding-left:14px;padding-right:14px}
    .table-tools{flex-wrap:wrap}
    .table-tools .search-field{flex:1 1 100%;max-width:none}
    .list tbody{padding-left:14px;padding-right:14px}
    .list .thint{padding-left:14px;padding-right:14px}
  }

  /* ==========================================================================
     统计仪表盘
     ========================================================================== */
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(146px,1fr));gap:12px;margin-bottom:16px}
  .kpi{padding:15px 16px;border:1px solid var(--line);border-radius:var(--r);background:var(--surface);box-shadow:var(--sh-1)}
  .kpi-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .kpi .k{font-size:var(--fs-xs);letter-spacing:0;color:var(--dim);font-weight:500}
  .kpi-ico{width:15px;height:15px;flex:0 0 auto;fill:none;stroke:var(--dim);stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round;opacity:.7}
  .kpi .v{font-size:var(--fs-xl);font-weight:600;letter-spacing:-.025em;font-variant-numeric:tabular-nums;margin-top:4px;line-height:1.2}
  .kpi .v.bad{color:var(--bad)}
  .kpi .v.ok{color:var(--ok)}
  .kpi .s{font-size:var(--fs-xs);color:var(--dim);margin-top:3px;text-wrap:balance;min-height:2.6em}
  .card-desc{font-size:var(--fs-xs);color:var(--dim);margin:3px 0 0;line-height:1.5}
  .seg{display:inline-flex;gap:2px;padding:3px;border:1px solid var(--line);border-radius:9px;background:var(--muted)}
  .seg button{height:28px;padding:0 11px;border:0;border-radius:6px;background:transparent;font-size:var(--fs-xs);
    font-weight:500;color:var(--dim);box-shadow:none}
  .seg button:hover{color:var(--txt);background:transparent;transform:none;box-shadow:none}
  .seg button.on{background:var(--surface);color:var(--txt);border:1px solid var(--line);box-shadow:var(--sh-1)}
  .chart-card{padding:18px}
  .chart-card .card-head{margin-bottom:12px}
  .chart-card .chart-wrap{border:0;border-radius:0;padding:6px 0 0;background:transparent}
  .chart-wrap{border:1px solid var(--line);border-radius:10px;padding:14px 14px 4px;background:var(--surface);overflow:hidden}
  .chart-wrap svg{display:block;width:100%;height:auto}
  .legend{display:flex;flex-wrap:wrap;gap:8px;margin:12px 2px 0;font-size:var(--fs-xs);color:var(--dim)}
  .legend span{cursor:pointer;padding:3px 9px;border-radius:999px;border:1px solid var(--line);user-select:none;background:var(--surface)}
  .legend span:hover{background:var(--muted)}
  .legend span.off{opacity:.55;text-decoration:line-through}
  .legend i{display:inline-block;width:8px;height:8px;border-radius:3px;margin-right:6px;vertical-align:0}
  .legend b{color:var(--txt);font-variant-numeric:tabular-nums}
  .fr{color:var(--bad);font-variant-numeric:tabular-nums}
  .stats-two{display:grid;grid-template-columns:minmax(0,320px) minmax(0,1fr);gap:16px;margin-top:16px}
  .donut-card,.rank-card,.fail-panel{padding:18px}
  .donut-card{display:flex;flex-direction:column}
  .donut-card .card-head,.rank-card .card-head,.fail-panel .card-head{margin-bottom:10px;align-items:flex-start}
  .donut{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:4px 0;flex:1}
  .donut svg{width:190px;height:190px}
  .donut .cap{font-size:var(--fs-xs);color:var(--dim)}
  .rank{width:100%;border-collapse:separate;border-spacing:0;font-size:var(--fs-xs)}
  .rank th{text-align:left;padding:8px;font-size:var(--fs-xs);letter-spacing:0;color:var(--dim);
    border-bottom:1px solid var(--line);font-weight:500;white-space:nowrap;background:var(--muted)}
  .rank th:first-child{border-radius:6px 0 0 6px}
  .rank th:last-child{border-radius:0 6px 6px 0}
  .rank td{padding:8px;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums;vertical-align:middle}
  .rank tr:last-child td{border-bottom:0}
  .rank tbody tr:hover{background:var(--muted)}
  .rank .p{font-weight:500}
  .rank th.sortable{cursor:pointer;user-select:none}
  .rank th.sortable:hover{color:var(--txt)}
  .rank .bar{height:6px;border-radius:999px;background:var(--idle-bg);overflow:hidden;min-width:56px}
  .rank .bar-svg{display:block;width:100%;height:6px}
  .rank .bar-fill-trae{fill:var(--c-trae)}
  .rank .bar-fill-wb{fill:var(--c-wb)}
  .rank .bar-fill-qoder{fill:var(--c-qoder)}
  .rank .bar-fill-doubao{fill:var(--c-doubao)}
  .rank .bar-fill-mm{fill:var(--c-mm)}
  .rank .tag{margin-left:0}
  .rank-more{margin-top:12px;width:100%;font-size:var(--fs-xs);height:32px}
  .fail-panel{margin-top:16px}
  select.sel{font:inherit;font-size:var(--fs-sm);height:36px;padding:0 32px 0 11px;border:1px solid var(--input);border-radius:8px;
    background-color:var(--surface);color:var(--txt);outline:none;cursor:pointer}
  select.sel:focus{border-color:var(--txt);box-shadow:0 0 0 3px var(--ring)}
  .stat-table{margin-top:16px;padding:0;overflow:hidden}
  .stat-table summary{padding:14px 18px;cursor:pointer;font-weight:500;color:var(--txt);font-size:var(--fs-sm)}
  .stat-table summary:hover{background:var(--muted)}
  .stat-table-body{padding:0 18px 16px;overflow-x:auto}
  .stat-table table{width:100%;border-collapse:collapse;margin-top:4px;font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
  .stat-table th,.stat-table td{padding:7px 8px;text-align:right;border-bottom:1px solid var(--line)}
  .stat-table th:first-child,.stat-table td:first-child{text-align:left}
  .stat-table th{color:var(--dim);font-weight:500;font-size:var(--fs-xs)}
  .stats-foot{margin-top:18px;padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
  .stats-foot .hint{margin-top:6px}
  .stats-foot .hint:first-child{margin-top:0}
  @media (max-width:1100px){
    .stats-two{grid-template-columns:minmax(0,1fr)}
    .donut svg{width:170px;height:170px}
  }
  @media (max-width:640px){
    .rank .bar-cell{display:none}
    .rank th:nth-child(2),.rank td:nth-child(2){display:none}
    .rank-card,.fail-panel{overflow-x:auto}
    .rank td:first-child{white-space:normal;overflow-wrap:anywhere;max-width:112px;line-height:1.35}
    .rank th,.rank td{padding:7px 6px}
    .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
    .kpi .v{font-size:var(--fs-lg)}
    .chart-card,.donut-card,.rank-card,.fail-panel{padding:16px}
  }

  #toast{position:fixed;left:50%;bottom:26px;transform:translate(-50%,10px);z-index:var(--z-toast);
    padding:9px 16px;border-radius:9px;background:var(--txt);color:var(--bg);font-size:var(--fs-sm);font-weight:500;
    box-shadow:var(--sh-2);opacity:0;pointer-events:none;transition:opacity .18s,transform .18s;max-width:80vw}
  #toast.show{opacity:1;transform:translate(-50%,0)}
  @media (max-width:900px){
    #toast{bottom:calc(70px + env(safe-area-inset-bottom))}
  }

  /* ==========================================================================
     弹窗（第四批继续重构为移动端底部弹层）
     ========================================================================== */
  .nv-mask{position:fixed;inset:0;z-index:var(--z-modal);background:rgba(9,9,11,.5);
    display:flex;align-items:center;justify-content:center;padding:24px;
    -webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);animation:fade-in .15s ease}
  @keyframes fade-in{from{opacity:0}to{opacity:1}}
  @keyframes dialog-in{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}
  .nv-card{width:min(600px,100%);max-height:min(90vh,860px);max-height:min(90dvh,860px);display:flex;flex-direction:column;
    background:var(--popover);border:1px solid var(--line);border-radius:12px;box-shadow:var(--sh-2);
    overflow:hidden;animation:dialog-in .18s ease}
  .nv-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;
    border-bottom:1px solid var(--line)}
  .nv-head h3{margin:0;font-size:var(--fs-base);font-weight:600;color:var(--txt);letter-spacing:-.01em}
  .nv-x{border:0;background:transparent;font-size:var(--fs-md);line-height:1;color:var(--dim);width:28px;height:28px;
    padding:0;border-radius:6px;box-shadow:none;transition:background .15s,color .15s}
  .nv-x:hover{color:var(--txt);background:var(--muted)}
  .nv-body{padding:4px 20px 16px;overflow:auto}
  .nv-sec{padding:14px 0;border-bottom:1px solid var(--line)}
  .nv-sec:last-child{border-bottom:0}
  .nv-h{display:flex;align-items:center;gap:9px;font-size:var(--fs-sm);font-weight:600;margin:0 0 10px;cursor:pointer;
    color:var(--txt);padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--surface-2)}
  .nv-h:hover{background:var(--muted)}
  .nv-h input{width:15px;height:15px;accent-color:var(--pri);cursor:pointer}
  .nv-row{display:flex;align-items:center;gap:9px;margin-bottom:8px}
  .nv-row>span{min-width:86px;flex:none;font-size:var(--fs-xs);color:var(--dim);white-space:nowrap}
  .nv-row input:not([type=checkbox]):not([type=file]),.nv-row select{flex:1;min-width:0;height:34px;font-size:var(--fs-sm)}
  .nv-tip{margin:8px 0 0;font-size:var(--fs-xs);line-height:1.7;color:var(--dim)}
  .nv-tip code{font-family:var(--mono);font-size:var(--fs-xs);padding:1px 5px;border-radius:4px;background:var(--muted)}
  .nv-warn{color:var(--warn)}
  .nv-tip a{color:var(--txt);text-decoration:underline;text-underline-offset:2px}
  .nv-copy{flex:none;height:30px;padding:0 10px;font-size:var(--fs-xs);border-radius:7px;box-shadow:none;white-space:nowrap}
  .nv-cmd{display:flex;align-items:center;gap:8px;margin-top:8px;padding:6px 10px;border-radius:8px;
    background:var(--muted);border:1px solid var(--line)}
  .nv-cmd code{flex:1;min-width:0;font-family:var(--mono);font-size:var(--fs-xs);color:var(--txt);
    overflow-x:auto;white-space:nowrap;background:transparent;padding:0}
  .nv-os{display:inline-flex;gap:2px;margin-top:8px;padding:2px;background:var(--muted);
    border:1px solid var(--line);border-radius:7px}
  .nv-os button{height:26px;padding:0 11px;border:0;background:transparent;border-radius:5px;font-size:var(--fs-xs);
    color:var(--dim);box-shadow:none}
  .nv-os button:hover{color:var(--txt);background:transparent;transform:none}
  .nv-os button.on{background:var(--surface);color:var(--txt);box-shadow:var(--sh-1)}
  .nv-foot{display:flex;align-items:center;gap:9px;padding:12px 20px;border-top:1px solid var(--line);
    background:var(--surface-2)}
  .nv-foot button{height:34px;padding:0 15px;font-size:var(--fs-sm);font-weight:500}
  .nv-foot button.pri{background:var(--pri);color:var(--pri-ink);border-color:var(--pri)}
  .nv-foot button.pri:hover{opacity:.9}
  .nv-msg{flex:1;font-size:var(--fs-xs);color:var(--dim);min-height:16px}
  @media (max-width:640px){
    .nv-mask{align-items:flex-end;padding:0}
    .nv-card{width:100%;max-height:92vh;max-height:92dvh;border-radius:16px 16px 0 0;border-bottom:0;
      animation:sheet-up .22s ease}
    .nv-card::before{content:"";display:block;flex:0 0 auto;width:36px;height:4px;border-radius:999px;
      background:var(--line-2);margin:8px auto 0}
    .nv-head{padding:8px 16px 12px}
    .nv-head h3{font-size:var(--fs-base)}
    .nv-body{padding:0 16px 12px}
    .nv-sec{padding:12px 0}
    .nv-row{flex-direction:column;align-items:stretch;gap:6px;margin-bottom:10px}
    .nv-row>span{min-width:0;font-size:var(--fs-xs)}
    .nv-row.lbl-pointer{flex-direction:row;align-items:center;justify-content:space-between}
    .nv-row.lbl-pointer input{width:15px;flex:0 0 auto}
    .nv-row button{width:100%}
    .nv-row input[type=file]{width:100%}
    .nv-foot{padding:10px 16px calc(12px + env(safe-area-inset-bottom));flex-wrap:wrap}
    .nv-foot .nv-msg{flex:1 1 100%;min-height:0}
    .nv-foot button{flex:1}
    .nv-h{font-size:var(--fs-xs)}
    .nv-cmd code{font-size:var(--fs-xs)}
  }

  /* 平台图标 */
  /* 平台图标：彩色 SVG，容器只负责尺寸与圆角 */
  .plat-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;
    border-radius:5px;flex:0 0 auto;vertical-align:-4px;overflow:hidden}
  .plat-icon svg{display:block;width:100%;height:100%}
  .tab .plat-icon{width:19px;height:19px;border-radius:5px;margin-right:3px}

  /* 右键菜单 */
  .ctx-menu{position:fixed;z-index:var(--z-menu);min-width:184px;padding:5px;background:var(--popover);
    border:1px solid var(--line);border-radius:10px;box-shadow:var(--sh-2);
    font-size:var(--fs-sm);opacity:0;transform:scale(.97);pointer-events:none;
    transition:opacity .12s,transform .12s}
  .ctx-menu.show{opacity:1;transform:scale(1);pointer-events:auto}
  .ctx-item{display:flex;align-items:center;gap:9px;height:32px;padding:0 10px;border-radius:6px;cursor:pointer;
    transition:background .12s;color:var(--txt);border:none;background:none;width:100%;font:inherit;
    font-size:var(--fs-sm);font-weight:400;text-align:left;box-shadow:none}
  .ctx-item:hover{background:var(--muted)}
  .ctx-item svg{width:14px;height:14px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:2;
    stroke-linecap:round;stroke-linejoin:round;opacity:.7}
  .ctx-item.danger{color:var(--bad)}
  .ctx-item.danger:hover{background:var(--bad-bg)}
  .ctx-sep{height:1px;margin:4px 8px;background:var(--line)}
  .ctx-label{padding:5px 10px 3px;font-size:var(--fs-xs);color:var(--dim);letter-spacing:.02em;pointer-events:none}

  /* 触屏设备：放大点击区域并把输入字号提到 16px，避免 iOS Safari 聚焦时自动放大页面 */
  @media (pointer:coarse){
    input:not([type=checkbox]):not([type=radio]):not([type=file]),
    select,textarea,
    .list .lab-edit,
    .header-search input{font-size:16px}
    input:not([type=checkbox]):not([type=radio]):not([type=file]),select{min-height:44px}
    .list table button{min-height:44px;padding:0 12px}
    .list .lab-btn{min-width:38px;min-height:38px;padding:0}
    .pager button,.list .pen,.broken-item button{min-width:44px;min-height:44px}
    .ctx-item{height:44px}
    .icon-btn{width:44px;height:44px}
    .nv-x{width:44px;height:44px}
    .nv-foot button,.page-actions button,.bulk-bar button,.nv-copy{min-height:44px}
    .sheet-item{height:46px}
    .nav-item{height:44px}
    .sort-sel{height:44px}
    .seg button,.nv-os button{min-height:40px}
    .sw::before{content:"";position:absolute;inset:-10px}
    .list td.sel input{position:relative}
    .list td.sel input::after{content:"";position:absolute;inset:-12px}
    .list .sel{position:relative}
    .list .sel input::before{content:"";position:absolute;inset:-12px}
  }
`;

const PAGE_JS = [
`
/* ================================================================
   1. 基础状态、转义与通用工具（esc/fmt/toast/复制/确认框）
   ================================================================ */
const PLATFORM_KEYS = ${JSON.stringify(PLATFORM_KEYS)};
const PLATFORM_NAME = ${JSON.stringify(PLATFORM_LABEL)};
const $ = function(s){ return document.querySelector(s); };
const state = { tok:'', tab:'trae', data:{ trae:null, wb:null, qoder:null, doubao:null, mm:null, stats:null } };
/* 搜索 / 分页状态：按平台保存，切换标签不丢 */
const listSearch = { trae:'', wb:'', qoder:'', doubao:'', mm:'' };
const listPage = { trae:1, wb:1, qoder:1, doubao:1, mm:1 };
const LIST_PAGE_SIZE = 20;
/* 刚签成功的账号：KV 列表是最终一致，紧接着刷新可能还是旧数据，
   这里先记住 10 分钟，列表回来时把「已签」补上，避免按钮又变回可点。 */
const recentSign = new Map();

function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, function(c){
  return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
}); }
function fmt(n){ return n==null||n==='' ? '—' : esc(String(n)); }
/* 连续失败≥3次时在状态下方补一行红字提醒，不管当前 state 是什么都显示，方便一眼看出"这个账号已经连续坏了" */
function failBadge(a){
  const n = Number(a && a.failStreak) || 0;
  if (n < 3) return '';
  return '<div class="hint hint-bad">⚠️ 连续失败 ' + n + ' 次，建议检查或重新登录</div>';
}

/* 令牌临期预警：只认真正的 refreshToken 到期时间（存在 refreshTokenExpiresAt 时）。
   短效 accessToken（tokenExpiresAt，例如 24h JWT / MiniMax 1h）每次签到都会自动续期，
   用它在 12h~3d 窗口刷黄标只会制造告警疲劳，不再作为提醒依据。 */
function refreshTokenLeftMs(a){
  const raw = Number(a && a.refreshTokenExpiresAt) || 0;
  if (!raw) return 0;
  const ms = raw > 1e12 ? raw : raw * 1000;
  return ms - Date.now();
}
function tokenExpiryBadge(a){
  const left = refreshTokenLeftMs(a);
  if (left <= 0 || left > 3 * 86400e3) return '';
  const days = Math.max(1, Math.ceil(left / 86400e3));
  return '<div class="hint hint-warn" title="登录凭据（refreshToken）将在 ' + days + ' 天后过期，建议在此之前重新登录一次">⏳ 登录凭据约 ' + days + ' 天后过期</div>';
}

/* 状态由服务端按当天判定（signedToday / ranToday），前端不自行推测 */
/* 触屏设备没有右键：提示文案要跟着换 */
const HINT_MENU = (window.matchMedia && window.matchMedia('(hover:none)').matches)
  ? '点行尾「⋯」打开更多操作' : '右键行可打开快捷菜单';
const HINT_SORT = (window.matchMedia && window.matchMedia('(hover:none)').matches)
  ? '用上方下拉框排序' : '点表头可排序';
function bjToday(){
  return new Date(Date.now() + 8*3600e3).toISOString().slice(0,10);
}
/* 服务端返回的「今天」：客户端时钟有偏差时，跨天判断会提前或推迟，
   所以数据层一律优先用列表接口给的 today，客户端时钟只用来发现「可能跨天了」。 */
let serverToday = '';
function todayStr(){
  return serverToday || bjToday();
}

function tagTrae(a, now){
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.cooldownUntil && a.cooldownUntil > now){
    return '<span class="tag t-warn">限流 ' + Math.ceil((a.cooldownUntil-now)/60000) + ' 分钟</span>';
  }
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='pending' && a.ranToday) return '<span class="tag t-warn">待确认</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  if(!a.hasKeys) return '<span class="tag t-warn">缺设备密钥</span>';
  return '<span class="tag t-idle">今日未签</span>';
}
function msgTrae(a){
  if(a.signedToday) return a.lastState==='checked' ? (a.lastMsg||'') : '';
  if(a.lastState==='token_dead') return a.lastMsg || '';
  if(a.lastState==='pending' && a.ranToday) return a.lastMsg || '';
  if(a.lastState==='error' && a.ranToday) return a.lastMsg || '';
  return '';
}

function tagWb(a){
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='inactive' && a.ranToday) return '<span class="tag t-idle">无活动</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  return '<span class="tag t-idle">今日未签</span>';
}
function msgWb(a){
  if(a.signedToday) return a.lastState==='checked' ? (a.lastMsg||'') : '';
  if(a.lastState==='token_dead') return a.lastMsg || '';
  if(a.lastState==='inactive' && a.ranToday) return a.lastMsg || '';
  if(a.lastState==='error' && a.ranToday) return a.lastMsg || '';
  return '';
}

function tagQoder(a, now){
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.cooldownUntil && a.cooldownUntil > now){
    return '<span class="tag t-warn">限流 ' + Math.ceil((a.cooldownUntil-now)/60000) + ' 分钟</span>';
  }
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='blocked' && a.ranToday) return '<span class="tag t-warn">设备已领</span>';
  if(a.lastState==='pending' && a.ranToday) return '<span class="tag t-warn">待确认</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  if(a.lastState==='wait' && a.ranToday){
    return '<span class="tag t-idle">无可领</span>';
  }
  return '<span class="tag t-idle">今日未签</span>';
}
function msgQoder(a){
  if(a.signedToday) return a.lastMsg || '';
  if(a.lastState==='token_dead') return a.lastMsg || '';
  if(a.ranToday && ['error','blocked','pending','wait'].includes(a.lastState)) return a.lastMsg || '';
  return '';
}

function tagMm(a, now){
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.cooldownUntil && a.cooldownUntil > now){
    return '<span class="tag t-warn">限流 ' + Math.ceil((a.cooldownUntil-now)/60000) + ' 分钟</span>';
  }
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  if(a.lastState==='wait' && a.ranToday) return '<span class="tag t-idle">暂无可领</span>';
  return '<span class="tag t-idle">今日未签</span>';
}
function msgMm(a){
  if(a.signedToday) return (a.lastState==='checked' || a.lastState==='already') ? (a.lastMsg||'') : '';
  if(a.lastState==='token_dead') return a.lastMsg || '';
  if(a.ranToday && ['error','wait','rate'].includes(a.lastState)) return a.lastMsg || '';
  return '';
}

function tagDoubao(a, now){
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.cooldownUntil && a.cooldownUntil > now){
    return '<span class="tag t-warn">限流 ' + Math.ceil((a.cooldownUntil-now)/60000) + ' 分钟</span>';
  }
  if(a.lastState==='token_dead') return '<span class="tag t-bad">Cookie 失效</span>';
  // 今天还没跑过：不要把昨天的「需客户端 / 待确认 / 可领取」当成今天的状态
  if(!a.ranToday && ['official','confirming','available'].indexOf(a.lastState) >= 0){
    return '<span class="tag t-idle">今日未签</span>';
  }
  if(a.lastState==='official') return '<span class="tag t-warn">待开放</span>';
  if(a.lastState==='confirming') return '<span class="tag t-warn">待确认</span>';
  if(a.lastState==='available') return '<span class="tag t-warn">可领取</span>';
  if(a.lastState==='inactive') return '<span class="tag t-idle">无签到</span>';
  if(a.lastState==='wait') return '<span class="tag t-idle">无可领</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">查询失败</span>';
  return '<span class="tag t-idle">今日未签</span>';
}
function msgDoubao(a){
  if(a.signedToday) return a.lastMsg || '';
  if(!a.ranToday && ['official','confirming','available'].indexOf(a.lastState) >= 0) return '';
  if(['token_dead','official','confirming','available','inactive','wait','error'].indexOf(a.lastState) >= 0){
    return a.lastMsg || '';
  }
  return '';
}
function opsHtmlDoubao(a){
  const id = esc(a.id);
  const signed = !!a.signedToday;
  const off = a.enabled === false;
  const goLabel = a.autoClaim ? (off ? '停用' : signed ? '已签' : '签到') : (off ? '停用' : '查询');
  return '<button class="go" data-one="doubao|' + id + '|0" aria-label="' + goLabel + '"'
    + (signed || off ? ' disabled title="' + (off ? '账号已停用，请先启用' : '今日已完成，点「重签」可强制再查一次') + '"' : '')
    + '>' + ICON_CHECK + '<span class="op-t">' + goLabel + '</span></button>'
    + (a.autoClaim ? '<button class="re" data-one="doubao|' + id + '|1" aria-label="重签"'
      + (off ? ' disabled title="账号已停用，请先启用"' : ' title="忽略今日已签重新查询；今天已尝试领取则不会重复提交"')
      + '>' + ICON_REFRESH + '<span class="op-t">重签</span></button>' : '')
    + '<button data-cookie="' + id + '" title="更新 Cookie" aria-label="更新 Cookie">' + ICON_COOKIE + '<span class="op-t">Cookie</span></button>'
    + '<button data-mode="' + id + '" data-on="' + (a.autoClaim ? '1' : '0') + '" title="切换自动领取" aria-label="' + (a.autoClaim ? '自动领取已开启，点击切换' : '自动领取已关闭，点击切换') + '">'
      + ICON_TOGGLE + '<span class="op-t">' + (a.autoClaim ? '自动：开' : '自动：关') + '</span></button>'
    + '<button data-bal="doubao|' + id + '" title="查询活动里带的最新余额（只读，不会领取）" aria-label="查余额">' + ICON_BAL + '<span class="op-t">查余额</span></button>'
    + '<button data-info="doubao|' + id + '" title="查看积分/连签/累计等账户信息" aria-label="账户信息">' + ICON_INFO + '<span class="op-t">信息</span></button>'
    + '<button data-more="doubao|' + id + '" title="更多操作（含删除，触屏/键盘可用）" aria-label="更多操作">⋯</button>';
}

let sessionEpoch = 0;
let wbGen = 0, qoderGen = 0, mmGen = 0, dbQrGen = 0;
function safeHttpUrl(u){
  try {
    const p = new URL(String(u || ''));
    return (p.protocol === 'https:' || p.protocol === 'http:') ? p.href : '';
  } catch(e){ return ''; }
}
function copyText(txt){
  if(navigator.clipboard && navigator.clipboard.writeText){
    return navigator.clipboard.writeText(txt).catch(function(){ return copyTextFallback(txt); });
  }
  return copyTextFallback(txt);
}
function copyTextFallback(txt){
  return new Promise(function(resolve, reject){
    const ta = document.createElement('textarea');
    ta.value = String(txt || '');
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch(e){ ok = false; }
    document.body.removeChild(ta);
    if(ok) resolve(); else reject(new Error('copy failed'));
  });
}

/* ================================================================
   2. API 请求、登录态与通用交互（超时/中止、会话过期处理）
   ================================================================ */
function api(path, opts){
  opts = opts || {};
  const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
  const timeoutMs = Number(opts.timeout) > 0 ? Number(opts.timeout) : 30000;
  const timer = ctrl ? setTimeout(function(){ try{ ctrl.abort(); }catch(e){} }, timeoutMs) : 0;
  const clear = function(){ if(timer) clearTimeout(timer); };
  const headers = opts.body !== undefined ? { 'Content-Type':'application/json' } : {};
  const myEpoch = sessionEpoch;
  const req = fetch(path, {
    method: opts.method || 'GET',
    body: opts.body,
    credentials: 'same-origin',
    headers: headers,
    signal: ctrl ? ctrl.signal : undefined,
  }).catch(function(e){
    if(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))){
      throw new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒），结果请稍后刷新查看');
    }
    throw e;
  });
  return req.then(function(res){
    return res.json().catch(function(err){
      if(err && err.name === 'AbortError'){
        throw new Error('请求超时，请稍后重试');
      }
      // HTTP 200 但不是 JSON（网关错误页/空响应）不能当成成功对象继续渲染
      if(res.status === 401){
        const msg = '登录已失效，请重新登录';
        if(state.tok && myEpoch === sessionEpoch) logout(msg, false);
        throw new Error(msg);
      }
      throw new Error('响应无法解析（HTTP ' + res.status + '）');
    }).then(function(data){
      const obj = data && typeof data === 'object' ? data : {};
      // 401 只在管理员密码失效时登出；业务错误（如 Cookie 失效）用 422 + code，不能把管理员踢下线
      if(res.status === 401 && obj.code !== 'COOKIE_DEAD'){
        const msg = obj.error || '登录已失效，请重新登录';
        if(state.tok && myEpoch === sessionEpoch) logout(msg, false);
        throw new Error(msg);
      }
      if(!res.ok) throw new Error(obj.error || ('HTTP ' + res.status));
      return data;
    });
  }).then(function(v){ clear(); return v; }, function(e){ clear(); throw e; });
}

function setLoginErr(m){ $('#loginErr').textContent = m ? String(m) : ''; }
function showErr(p, e){ $('#err-' + p).textContent = e ? String(e.message || e) : ''; }
function setSkipVisible(on){
  const s = document.querySelector('.skip');
  if(s) s.hidden = !on;
}

/* ---------------- 登录 / 登出 ---------------- */

function login(password){
  const v = String(password==null?'':password).trim();
  if(!v){ setLoginErr('请输入登录密码'); return; }
  const btn = $('#loginbtn');
  btn.disabled = true; btn.textContent = '登录中…';
  return fetch('/api/ping', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type':'application/json' },
    body: JSON.stringify({ password: v })
  })
    .then(function(res){
      return res.json().catch(function(){ return { error:'响应无法解析' }; }).then(function(d){
        if(!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
        // 登录成功后服务端只下发 HttpOnly Cookie，前端不再保存任何令牌
        state.tok = 'cookie';
        $('#pwd').value = '';
        setLoginErr('');
        $('#loginView').hidden = true;
        $('#mainView').hidden = false;
        setSkipVisible(true);
        updatePageMeta(state.tab);
        loadAll();
      });
    })
    .catch(function(e){ setLoginErr(e.message || e); })
    .then(function(){ btn.disabled = false; btn.textContent = '登录'; });
}

let traeWatch = null;
let traeWin = null;
let wbWin = null, qoderWin = null, mmWin = null;

function logout(msg, notifyServer){
  if(traeWatch){ clearInterval(traeWatch); traeWatch = null; }
  try { if(traeWin && !traeWin.closed) traeWin.close(); } catch(e){}
  traeWin = null;
  try { if(wbWin && !wbWin.closed) wbWin.close(); } catch(e){}
  try { if(qoderWin && !qoderWin.closed) qoderWin.close(); } catch(e){}
  try { if(mmWin && !mmWin.closed) mmWin.close(); } catch(e){}
  wbWin = null; qoderWin = null; mmWin = null;
  sessionEpoch++;
  wbGen++; qoderGen++; mmGen++; dbQrGen++;
  stopWbQr(); stopQoderQr(); stopMmQr(); stopDbQr(); stopDbSms();
  const smsBtn = $('#dbSmsSend');
  if(smsBtn){ smsBtn.disabled = false; smsBtn.textContent = '发送验证码'; }
  wbState = ''; qoderNonce = ''; mmNonce = ''; dbQrNonce = ''; dbSmsNonce = '';
  ['backupPass','backupFile','tgToken','qqSecret','bkKey','emailApiToken','dbCookie','dbPhone','dbSmsCode','wbImpUid','wbImpToken','traeQrUrl','qdMachineToken','qdMachineType','qdMachineCode','qdMachineId','uiModalInput'].forEach(function(id){
    const el = document.getElementById(id);
    if(el) el.value = '';
  });
  ['tgToken','qqSecret','bkKey','emailApiToken','backupPass'].forEach(function(id){
    const el = document.getElementById(id);
    if(el && el.type === 'text') el.type = 'password';
  });
  const showSec = document.getElementById('nvShowSecrets');
  if(showSec) showSec.checked = false;
  ['traeQrStatus','traeQrErr','wbQrStatus','wbImportMsg','qoderQrStatus','mmQrStatus','dbQrStatus','dbSmsStatus','dbSmsMsg','dbAddMsg'].forEach(function(id){
    const el = document.getElementById(id);
    if(el) el.textContent = '';
  });
  const qrImg = document.getElementById('dbQrImg');
  if(qrImg){ qrImg.hidden = true; qrImg.removeAttribute('src'); }
  const qrBox = document.getElementById('dbQrBox');
  if(qrBox) qrBox.hidden = true;
  const smsBox = document.getElementById('dbSmsBox');
  if(smsBox) smsBox.hidden = true;
  document.querySelectorAll('.nv-mask').forEach(function(m){ m.hidden = true; });
  if(uiModalCleanup){ try{ uiModalCleanup(); }catch(e){} }
  const ctx = document.getElementById('ctxMenu');
  if(ctx) ctx.hidden = true;
  document.querySelectorAll('[data-tab]').forEach(function(t){
    const on = t.dataset.tab === 'trae';
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    if(on) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  const appEl = document.getElementById('app');
  if(appEl && appEl.classList.contains('nav-open') && window.closeSidebarNav){
    window.closeSidebarNav();
  } else if(appEl){
    appEl.classList.remove('nav-open');
  }
  const gs = document.getElementById('globalSearch');
  if(gs) gs.value = '';
  ['trae','wb','qoder','doubao','mm','stats'].forEach(function(k){
    const p = document.getElementById('panel-' + k);
    if(p) p.hidden = k !== 'trae';
  });
  // 主动点「退出」时才请求服务端吊销；API 返回 401 时只清本地状态，
  // 避免一个过期标签页把其它设备的有效会话一起吊销。
  if(notifyServer !== false){
    fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).catch(function(){});
  }
  // 退出时顺手清掉旧版本可能残留在 localStorage / sessionStorage 里的管理密码
  try{ localStorage.removeItem('signin-admin-pwd'); }catch(e){}
  try{ sessionStorage.removeItem('signin-admin-pwd'); }catch(e){}
  state.tok = '';
  state.tab = 'trae';
  state.data = { trae:null, wb:null, qoder:null, doubao:null, mm:null, stats:null };
  // 换账号登录时不能沿用上一个账号的乐观签到状态/迁移标记/待合入快照
  recentSign.clear();
  traeBackfilled.clear();
  if(typeof pendingAdded !== 'undefined') Object.keys(pendingAdded).forEach(function(k){ if(pendingAdded[k] && pendingAdded[k].clear) pendingAdded[k].clear(); });
  if(typeof pendingRenames !== 'undefined') Object.keys(pendingRenames).forEach(function(k){ if(pendingRenames[k] && pendingRenames[k].clear) pendingRenames[k].clear(); });
  if(typeof selectedSet !== 'undefined') Object.keys(selectedSet).forEach(function(k){ if(selectedSet[k] && selectedSet[k].clear) selectedSet[k].clear(); });
  nvReady = false;
  runAllSeq++;
  const runAllBtn = document.getElementById('runAll');
  if(runAllBtn){
    runAllBtn.disabled = false;
    const lbl = runAllBtn.querySelector('.btn-label');
    if(lbl) lbl.textContent = '全部签到';
  }
  for(const k in loadSeq) loadSeq[k]++;
  for(const k in listSearch) listSearch[k] = '';
  for(const k in listPage) listPage[k] = 1;
  for(const k in pendingRender) pendingRender[k] = false;
  nvReady = false;
  document.querySelectorAll('[data-search]').forEach(function(i){ i.value = ''; });
  $('#pwd').value = '';
  $('#list-trae').innerHTML = '<div class="empty">加载中…</div>';
  $('#list-wb').innerHTML = '<div class="empty">加载中…</div>';
  $('#list-qoder').innerHTML = '<div class="empty">加载中…</div>';
  $('#list-doubao').innerHTML = '<div class="empty">加载中…</div>';
  $('#list-mm').innerHTML = '<div class="empty">加载中…</div>';
  $('#statBody').innerHTML = '<div class="empty">加载中…</div>';
  $('#statAll').textContent = '—';
  $('#cntStats').textContent = '—';
  showErr('trae',''); showErr('wb',''); showErr('qoder',''); showErr('doubao',''); showErr('mm','');
  setLoginErr(msg || '');
  $('#mainView').hidden = true;
  $('#loginView').hidden = false;
  setSkipVisible(false);
  // 换账号登录时不沿用上一个会话的排序/图表筛选/统计缓存
  state.sort = {};
  Object.keys(statHidden).forEach(function(k){ delete statHidden[k]; });
  serverToday = '';
  statRankExpanded = false;
  statMetric = 'points';
  statSortKey = 'points';
  statSortDir = 'desc';
  statsAt = 0; statsKey = ''; statsSeq++;
}

/* ---------------- 列表渲染 ---------------- */

function lastRunOf(list){
  const times = list.map(function(a){ return a.lastRun; }).filter(Boolean).sort();
  return times.length ? times[times.length-1].replace('T',' ').slice(0,16) : (list.length ? '暂无记录' : '暂无账号');
}

/* 行内操作按钮：带图标和语义色彩 */
const ICON_CHECK = '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>';
const ICON_REFRESH = '<svg viewBox="0 0 24 24"><path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>';
const ICON_INFO = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>';
const ICON_COOKIE = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M8 12a4 4 0 1 0 8 0 4 4 0 1 0-8 0"/></svg>';
const ICON_TOGGLE = '<svg viewBox="0 0 24 24"><rect x="1" y="5" width="22" height="14" rx="7"/><circle cx="16" cy="12" r="3"/></svg>';
const ICON_SORT = '<svg class="sort-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path class="si-up" d="M7 10l5-5 5 5"/><path class="si-dn" d="M7 14l5 5 5-5"/></svg>';
const ICON_MACHINE = '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9h6v6H9zM9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3"/></svg>';
const ICON_BAL = '<svg viewBox="0 0 24 24"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20M16 15h2"/></svg>';
const ICON_KEY = '<svg viewBox="0 0 24 24"><circle cx="7.5" cy="15.5" r="5.5"/><path d="M21 2l-9.6 9.6M15.5 7.5l3 3"/></svg>';

function opsHtml(p, a){
  const id = esc(a.id);
  const signed = !!a.signedToday;
  const off = a.enabled === false;
  const machine = p === 'qoder'
    ? '<button data-machine="' + id + '" aria-label="设备身份"' + (a.machine && a.machine.configured && !a.machine.own ? ' class="shared"' : '')
      + ' title="' + (a.machine && a.machine.own
        ? '这个账号有自己的设备身份，点这里查看或修改'
        : a.machine && a.machine.configured
          ? '这个账号正在共用本地区的默认设备身份，国际版同一天只会有一个账号领到；点这里单独配一份'
          : '这个账号还没有设备身份，点这里单独配一份（国际版必需）') + '">'
      + ICON_MACHINE + '<span class="op-t">设备身份</span></button>'
    : '';
  const balText = (p === 'wb' || p === 'qoder' || p === 'mm') ? '刷新' : '查余额';
  const balTitle = p === 'wb'
    ? '刷新连签/累计；国际版同时查询总积分余额与最近过期时间'
    : p === 'qoder'
      ? '刷新今日领取状态（Qoder 没有余额接口）'
      : p === 'mm'
        ? '刷新今日签到状态与连签（MiniMax Code 没有余额接口）'
        : '查询平台最新余额（只读，不会签到）';
  const expLeft = refreshTokenLeftMs(a);
  const expiring = expLeft > 0 && expLeft <= 3 * 86400e3;
  const reauthWarn = a.lastState === 'token_dead' || expiring;
  const reauthBtn = '<button data-reauth="' + p + '|' + id + '"' + (reauthWarn ? ' class="warn"' : '')
    + ' title="重新登录并更新令牌（备注、积分与累计保持不变；旧的凭证失效/冷却状态将重置以便重试）" aria-label="更新令牌">'
    + ICON_KEY + '<span class="op-t">更新令牌</span></button>';
  const goLabel = off ? '停用' : signed ? '已签' : '签到';
  return '<button class="go" data-one="' + p + '|' + id + '|0" aria-label="' + goLabel + '"'
    + (signed || off ? ' disabled title="' + (off ? '账号已停用，请先启用' : '今日已签，点「重签」可强制再提交一次') + '"' : ' title="只签这个账号，已签会跳过"')
    + '>' + ICON_CHECK + '<span class="op-t">' + goLabel + '</span></button>'
    + '<button class="re" data-one="' + p + '|' + id + '|1" aria-label="重签"'
    + (off ? ' disabled title="账号已停用，请先启用"' : ' title="忽略今日已签，重新提交一次"') + '>' + ICON_REFRESH + '<span class="op-t">重签</span></button>'
    + reauthBtn
    + machine
    + '<button data-bal="' + p + '|' + id + '" title="' + balTitle + '" aria-label="' + balText + '">' + ICON_BAL + '<span class="op-t">' + balText + '</span></button>'
    + '<button data-info="' + p + '|' + id + '" title="查看积分/连签/累计等账户信息" aria-label="账户信息">' + ICON_INFO + '<span class="op-t">信息</span></button>'
    + '<button data-more="' + p + '|' + id + '" title="更多操作（含删除，触屏/键盘可用）" aria-label="更多操作">⋯</button>';
}

/* 统计分母：永远不会签到的账号（如豆包工作号 inactive）不计入 */
function countableAccounts(list){
  return (list || []).filter(function(a){ return a && a.lastState !== 'inactive' && a.enabled !== false; });
}
function allAccounts(){
  return PLATFORM_KEYS.reduce(function(acc, k){
    const d = state.data[k];
    return acc.concat((d && d.accounts) || []);
  }, []);
}
function signedCount(list){
  const c = countableAccounts(list);
  return c.filter(function(a){ return a.signedToday; }).length + '/' + c.length;
}

/* 无法解密的账号记录：列表接口会返回 broken / brokenIds，之前完全不可见；
   这里给一条提示和逐条删除入口，避免坏记录永远占着 KV 又无法处理。 */
/* 旧记录超过单次解密上限：这次先不显示，刷新几次后随渐进迁移出现。
   与「无法解密」区分开，避免用户以为记录坏了。 */
function pendingBanner(p, d){
  const n = Number(d && d.pending) || 0;
  if(!n) return '';
  return '<div class="err broken-box" role="status">还有 ' + n
    + ' 条旧记录正在迁移（每次打开列表最多处理一批），刷新页面即可看到。</div>';
}

function brokenBanner(p, d){
  const n = Number(d && d.broken) || 0;
  if(!n) return '';
  const ids = (d && Array.isArray(d.brokenIds)) ? d.brokenIds : [];
  const more = n > ids.length ? '（仅列出前 ' + ids.length + ' 条）' : '';
  const items = ids.map(function(id){
    return '<span class="broken-item"><code>' + esc(id) + '</code>'
      + '<button class="re" type="button" data-del="' + p + '|' + esc(id) + '" title="删除这条无法解密的记录">删除</button></span>';
  }).join('');
  return '<div class="err broken-box" role="status">有 ' + n
    + ' 条账号记录无法解密（可能换过 MASTER_KEY 或记录损坏），未显示在列表中。' + more
    + (items ? '<div class="broken-list">' + items + '</div>' : '') + '</div>';
}

/* 搜索 / 分页 / 启停单元格：各平台共用同一套渲染辅助 */
const FILTER_STATE_WORDS = {
  new:'待运行 未运行', checked:'已签 已领取 成功', already:'已签 已领取',
  skipped:'已签 跳过', pending:'待确认', confirming:'待确认',
  error:'失败 查询失败', token_dead:'失效 令牌失效 cookie失效 cookie 失效 登录失效',
  rate:'限流', cooldown:'限流 冷却', wait:'无可领 暂无可领',
  available:'可领取 待领', inactive:'无活动 无签到', official:'待开放',
  blocked:'设备已领', busy:'处理中', disabled:'已停用',
};
const FILTER_REGION_WORDS = { cn:'国内版', intl:'国际版' };
const FILTER_KIND_WORDS = { doubao:'豆包 个人号', work:'豆包工作' };
const FILTER_PLAN_WORDS = { vip:'会员', free:'免费' };
function filterAccounts(p, list){
  const q = String(listSearch[p] || '').trim().toLowerCase();
  if(!q) return list;
  return list.filter(function(a){
    return [
      a.label, a.id, a.lastState, a.lastMsg, a.region, a.kind,
      FILTER_STATE_WORDS[a.lastState] || '',
      a.enabled === false ? '停用 已停用' : '启用',
      a.signedToday ? '已签' : '未签',
      FILTER_REGION_WORDS[a.region] || '',
      FILTER_KIND_WORDS[a.kind] || '',
      a.plan ? (FILTER_PLAN_WORDS[a.plan] || a.plan) : '',
      a.machine ? (a.machine === 'own' ? '自有' : a.machine === 'shared' ? '共用' : a.machine === 'none' ? '缺失' : '') : '',
    ]
      .filter(function(v){ return v != null; })
      .join(' ').toLowerCase().indexOf(q) >= 0;
  });
}
function pageAccounts(p, list){
  const pages = Math.max(1, Math.ceil(list.length / LIST_PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(listPage[p]) || 1), pages);
  listPage[p] = page;
  return {
    rows: list.slice((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE),
    page: page,
    pages: pages,
    total: list.length,
  };
}
function pagerHtml(p, pg){
  if(pg.pages <= 1) return '';
  return '<div class="pager">'
    + '<button type="button" data-page="' + p + '|' + (pg.page - 1) + '"' + (pg.page <= 1 ? ' disabled' : '') + '>上一页</button>'
    + '<span>第 ' + pg.page + ' / ' + pg.pages + ' 页 · 共 ' + pg.total + ' 个</span>'
    + '<button type="button" data-page="' + p + '|' + (pg.page + 1) + '"' + (pg.page >= pg.pages ? ' disabled' : '') + '>下一页</button>'
    + '</div>';
}
/* 批量操作栏：勾选任意行后出现 */
function bulkBarHtml(p){
  return '<div class="bulk-bar" id="bulkBar-' + p + '" hidden>'
    + '<span class="cnt" id="bulkCnt-' + p + '">已选 0 个账号</span>'
    + '<button type="button" id="bulkDel-' + p + '" disabled>删除选中</button>'
    + '<button type="button" id="bulkCancel-' + p + '">取消选择</button>'
    + '</div>';
}
function enableCell(p, a){
  const on = a.enabled !== false;
  return '<td class="swcell" data-label="启用"><label class="sw" title="'
    + (on ? '点击停用：下次签到跳过这个账号' : '点击启用') + '">'
    + '<input type="checkbox" data-toggle="' + p + '|' + esc(a.id) + '"' + (on ? ' checked' : '')
    + ' aria-label="启用此账号"><i></i></label></td>';
}
/* 导航徽章对读屏器可见文本由这里统一写入整个 tab 按钮的 aria-label，徽章自身 aria-hidden */
function setTabAria(p, text){
  const name = (PAGE_META[p] && PAGE_META[p].name) || p;
  document.querySelectorAll('[data-tab]').forEach(function(b){
    if(b.dataset.tab === p) b.setAttribute('aria-label', name + '，' + text);
  });
}
function refreshListCount(p, filtered, total){
  const el = document.getElementById('cntFilter-' + p);
  if(el) el.textContent = filtered === total ? ('共 ' + total + ' 个') : ('筛选 ' + filtered + ' / ' + total);
}

const LIST_COUNT_ID = { trae:'cntTrae', wb:'cntWb', qoder:'cntQoder', doubao:'cntDoubao', mm:'cntMm' };
function statusCellHtml(a, now, tagFn, msgFn){
  const m = msgFn(a);
  return '<td class="st" data-label="状态">' + tagFn(a, now)
    + (m ? '<div class="hint hint-mt">' + esc(m) + '</div>' : '') + failBadge(a) + tokenExpiryBadge(a) + '</td>';
}
function lastRunCellHtml(a){
  return '<td class="time" data-label="上次运行">' + (a.lastRun ? esc(a.lastRun.replace('T', ' ').slice(5, 16)) : '—') + '</td>';
}
function opsCellHtml(html){ return '<td data-label="操作" class="ops">' + html + '</td>'; }

/* ================================================================
   3. 账号列表、排序分页与表格渲染（含平台列定义与操作按钮）
   ================================================================ */
/* 五个平台列表共用同一套外壳：空态、搜索分页、表头、批量栏、事件重新绑定 */
function renderAccountTable(p, d, cfg){
  const box = $('#list-' + p);
  state.data[p] = d;
  const lastRunEl = $('#lastRun-' + p);
  if(lastRunEl) lastRunEl.textContent = lastRunOf(d.accounts);
  const cntEl = document.getElementById(LIST_COUNT_ID[p]);
  if(cntEl) cntEl.textContent = signedCount(d.accounts);
  setTabAria(p, '今日已签 ' + signedCount(d.accounts) + ' 个，共 ' + (countableAccounts(d.accounts).length) + ' 个可签账号');
  const filtered = sortAccounts(p, filterAccounts(p, d.accounts));
  refreshListCount(p, filtered.length, d.accounts.length);
  if(!d.accounts.length){
    box.innerHTML = pendingBanner(p, d) + brokenBanner(p, d) + '<div class="empty">' + cfg.empty + '</div>';
    bindDel();
    return;
  }
  if(!filtered.length){
    box.innerHTML = '<div class="empty">没有匹配的账号</div>';
    bindDel();
    return;
  }
  const pg = pageAccounts(p, filtered);
  const now = Date.now();
  const warn = cfg.banner ? cfg.banner(d) : '';
  box.innerHTML = pendingBanner(p, d) + brokenBanner(p, d) + warn
    + bulkBarHtml(p)
    + '<div class="table-scroll"><table><thead><tr><th class="sel"><input type="checkbox" data-selall="' + p + '" aria-label="全选本页账号"></th>'
    + cfg.cols.map(function(c){ return '<th class="sortable" data-sort="' + c.key + '">' + c.label + ICON_SORT + '</th>'; }).join('')
    + '<th class="ops"></th></tr></thead><tbody>'
    + pg.rows.map(function(a){
        return '<tr data-id="' + esc(a.id) + '"' + (a.enabled === false ? ' class="off"' : '') + '>'
          + '<td class="sel"><input type="checkbox" data-sel="' + p + '|' + esc(a.id) + '" aria-label="选择此账号"'
          + (selectedSet[p] && selectedSet[p].has(String(a.id)) ? ' checked' : '') + '></td>'
          + '<td class="labcell" data-label="备注">' + labCellHtml(p, a.id, a.label, cfg.labelExtra ? cfg.labelExtra(a) : '') + '</td>'
          + enableCell(p, a)
          + cfg.rowCells(a, now, p)
          + '</tr>';
      }).join('') + '</tbody></table></div>'
    + pagerHtml(p, pg)
    + '<div class="thint">' + cfg.footer + '</div>';
  bindDel();
  if(cfg.afterRender) cfg.afterRender(box, p);
  syncSortSelect(p, cfg.cols);
  bindSort(box, p);
  syncSelAll(p);
  refreshBulkBar(p);
}
const LIST_FOOTER_BASIC = '点备注名或铅笔改备注 · ' + HINT_MENU + ' · ' + HINT_SORT;
const COLS_GAIN_TOTAL_CREDITS = [
  { key:'label', label:'备注' }, { key:'enabled', label:'启用' }, { key:'state', label:'状态' },
  { key:'gain', label:'本次' }, { key:'totalCredit', label:'累计' }, { key:'credits', label:'余额' }, { key:'lastRun', label:'上次运行' },
];

function renderTrae(d){
  renderAccountTable('trae', d, {
    empty: '还没有账号，右侧扫码添加',
    footer: LIST_FOOTER_BASIC,
    cols: COLS_GAIN_TOTAL_CREDITS,
    labelExtra: function(a){
      return a.plan === 'member'
        ? '<span class="rgn vip" title="按最近一次签到实际到账推断（≥200 积分）">会员</span>'
        : a.plan === 'free'
          ? '<span class="rgn" title="按最近一次签到实际到账推断（100/150 积分）">免费</span>'
          : '';
    },
    rowCells: function(a, now, p){
      const gain = a.signedToday && a.lastState === 'checked'
        ? (a.lastCredit != null && a.creditVerified
          ? '+' + esc(a.lastCredit)
          : '<span class="na" title="旧版本按 status 展示值推算，免费号实际可能只有 100；下次签到会按余额差额重新计算">待核对</span>')
        : '—';
      return statusCellHtml(a, now, tagTrae, msgTrae)
        + '<td class="num" data-label="本次">' + gain + '</td>'
        + '<td class="num" data-label="累计">' + fmt(a.totalCredit) + '</td>'
        + '<td class="num" data-label="余额">' + fmt(a.credits) + '</td>'
        + lastRunCellHtml(a) + opsCellHtml(opsHtml(p, a));
    },
  });
}

function renderWb(d){
  renderAccountTable('wb', d, {
    empty: '还没有账号，右侧扫码添加',
    footer: LIST_FOOTER_BASIC,
    cols: [
      { key:'label', label:'备注' }, { key:'enabled', label:'启用' }, { key:'state', label:'状态' },
      { key:'streak', label:'连签' }, { key:'gain', label:'本次' }, { key:'total', label:'累计' },
      { key:'credits', label:'余额' }, { key:'lastRun', label:'上次运行' },
    ],
    labelExtra: function(a){
      return '<span class="rgn" title="' + (a.region === 'intl' ? '国际版 www.workbuddy.ai' : '国内版 copilot.tencent.com') + '">'
        + (a.region === 'intl' ? '国际版' : '国内版') + '</span>';
    },
    rowCells: function(a, now, p){
      const gain = (a.signedToday && a.lastState === 'checked' && a.lastCredit != null) ? '+' + esc(a.lastCredit) : '—';
      const credits = '<td class="num" data-label="余额" title="'
        + (a.region === 'intl'
          ? (a.creditsExpireDate
            ? '总积分余额；最近过期 ' + esc(a.creditsExpiring) + '（' + esc(a.creditsExpireDate) + '）'
            : '国际版可查询总积分余额与最近过期时间，点「刷新」获取')
          : '国内版没有余额接口，累计不是余额') + '">'
        + (a.credits == null
          ? (a.region === 'intl' ? '<span class="na">—</span>' : '<span class="na">无接口</span>')
          : fmt(a.credits)
            + (a.creditsExpireDate ? '<div class="hint">' + esc(a.creditsExpireDate) + ' 过期 ' + fmt(a.creditsExpiring) + '</div>' : ''))
        + '</td>';
      return statusCellHtml(a, now, tagWb, msgWb)
        + '<td class="num" data-label="连签">' + (a.streak == null ? '—' : esc(a.streak) + ' 天') + '</td>'
        + '<td class="num" data-label="本次">' + gain + '</td>'
        + '<td class="num" data-label="累计">' + fmt(a.total) + '</td>'
        + credits + lastRunCellHtml(a) + opsCellHtml(opsHtml(p, a));
    },
  });
}

function renderMm(d){
  renderAccountTable('mm', d, {
    empty: '还没有账号，点右侧「添加账号」',
    footer: LIST_FOOTER_BASIC,
    cols: [
      { key:'label', label:'备注' }, { key:'enabled', label:'启用' }, { key:'state', label:'状态' },
      { key:'streak', label:'连签' }, { key:'gain', label:'本次' }, { key:'totalCredit', label:'累计' }, { key:'lastRun', label:'上次运行' },
    ],
    labelExtra: function(a){
      return '<span class="rgn" title="' + (a.region === 'intl' ? '国际版 account.minimax.io' : '国内版 account.minimax.cn') + '">'
        + (a.region === 'intl' ? '国际版' : '国内版') + '</span>';
    },
    rowCells: function(a, now, p){
      const gain = (a.signedToday && a.lastState === 'checked' && a.lastCredit != null) ? '+' + esc(a.lastCredit) : '—';
      return statusCellHtml(a, now, tagMm, msgMm)
        + '<td class="num" data-label="连签">' + (a.streak == null ? '—' : esc(a.streak) + ' 天') + '</td>'
        + '<td class="num" data-label="本次">' + gain + '</td>'
        + '<td class="num" data-label="累计">' + fmt(a.totalCredit) + '</td>'
        + lastRunCellHtml(a) + opsCellHtml(opsHtml(p, a));
    },
  });
}

function renderQoder(d){
  renderAccountTable('qoder', d, {
    empty: '还没有账号，点右侧「添加账号（国内版）」',
    footer: LIST_FOOTER_BASIC,
    cols: COLS_GAIN_TOTAL_CREDITS,
    banner: function(data){
      const noId = data.accounts.filter(function(a){ return a.region === 'intl' && a.machine && !a.machine.configured; });
      if(!noId.length) return '';
      const keys = (data.envKeys && data.envKeys.length) ? data.envKeys.join('、') : '（没有读到任何 QODER_* 变量）';
      return '<div class="err err-mb">国际版设备身份未配置（' + noId.length + ' 个账号）：'
        + '在账号的「设备身份」里单独配一份，或配置地区默认的 QODER_MACHINE_TOKEN_INTL / QODER_MACHINE_TYPE_INTL。'
        + '当前 QODER_* 变量：' + esc(keys) + '</div>';
    },
    labelExtra: function(a){
      const rgn = '<span class="rgn" title="' + (a.region === 'intl' ? '国际版 qoder.com' : '国内版 qoder.com.cn') + '">'
        + (a.region === 'intl' ? '国际版' : '国内版') + '</span>';
      const mi = a.machine || {};
      const mid = mi.own
        ? '<span class="mid" title="这个账号有自己的设备身份">身份：自有</span>'
        : (mi.configured
          ? '<span class="mid shared" title="与本地区其他账号共用一份默认设备身份，国际版同一天只会有一个账号领到">身份：共用</span>'
          : '<span class="mid none" title="还没有设备身份，国际版只会下发营销活动">身份：缺失</span>');
      return rgn + mid;
    },
    rowCells: function(a, now, p){
      const gain = (a.signedToday && a.lastState === 'checked' && a.lastCredit != null) ? '+' + esc(a.lastCredit) : '—';
      return statusCellHtml(a, now, tagQoder, msgQoder)
        + '<td class="num" data-label="本次">' + gain + '</td>'
        + '<td class="num" data-label="累计">' + fmt(a.totalCredit) + '</td>'
        + '<td class="num" data-label="余额" title="Qoder 没有余额接口">'
        + (a.credits == null ? '<span class="na">无接口</span>' : fmt(a.credits)) + '</td>'
        + lastRunCellHtml(a) + opsCellHtml(opsHtml(p, a));
    },
    afterRender: function(){ bindMachine(); },
  });
}



/* 备注单元格：名字 + 常驻铅笔，点哪个都能就地改名；extra 用来插版本小标 */
function labCellHtml(p, id, label, extra){
  const k = 'data-rename="' + p + '|' + esc(id) + '" data-name="' + esc(label) + '"';
  return '<span class="lab-wrap">'
    + '<span class="lab" ' + k + ' title="点击修改备注">' + esc(label) + '</span>'
    + (extra || '')
    + '<button class="pen" type="button" ' + k + ' title="修改备注" aria-label="修改备注">'
    + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h3.6L19 8.6a2.2 2.2 0 0 0-3.1-3.1L4.5 16.9V20z"/></svg>'
    + '</button></span>';
}

/* 就地改名：显示输入框与 ✓/✗ 按钮，回车/点 ✓ 乐观更新并提交，Esc/点 ✗ 取消 */
function startRename(el){
  const td = el.closest('td');
  if(!td || td.querySelector('.lab-edit')) return;
  const parts = el.dataset.rename.split('|');
  const p = parts[0], id = parts[1], old = el.dataset.name || '';
  // 取消编辑时要把版本小标等附加元素还原回去（.lab-wrap 里除名字和铅笔之外的都算）
  const wrap = td.querySelector('.lab-wrap');
  const extra = wrap ? Array.prototype.filter.call(wrap.children, function(n){
    return !n.classList.contains('lab') && !n.classList.contains('pen');
  }).map(function(n){ return n.outerHTML; }).join('') : '';
  td.innerHTML = '<div class="lab-edit-wrap">'
               + '<input class="lab-edit" maxlength="40" aria-label="备注" title="回车保存，Esc 取消" value="' + esc(old) + '">'
               + '<button type="button" class="lab-btn lab-ok" aria-label="保存备注" title="保存（Enter）">✓</button>'
               + '<button type="button" class="lab-btn lab-cancel" aria-label="取消修改" title="取消（Esc）">✕</button>'
               + '</div>';
  const input = td.querySelector('.lab-edit');
  const okBtn = td.querySelector('.lab-ok');
  const cancelBtn = td.querySelector('.lab-cancel');
  input.focus();
  input.select();

  let done = false;
  function restore(){ td.innerHTML = labCellHtml(p, id, old, extra); bindDel(); flushPendingRender(p); }
  function finish(save){
    if(done) return;
    done = true;
    const v = input.value.trim();
    if(!save || !v || v === old){ restore(); return; }
    // 先乐观更新界面（避免等 KV 锁往返让用户以为没反应）；失败时回滚并明确提示
    const myEpoch = sessionEpoch;
    applyRenameLocal(p, id, v);
    const url = API_URL.rename[p];
    api(url, { method:'POST', body: JSON.stringify({ id:id, label:v }) })
      .then(function(){
        if(myEpoch !== sessionEpoch) return;
        toast('备注已更新');
      })
      .catch(function(e){
        if(myEpoch !== sessionEpoch) return;
        if(pendingRenames[p] && pendingRenames[p].get(String(id)) && pendingRenames[p].get(String(id)).label === v){
          pendingRenames[p].delete(String(id));
        }
        applyRenameLocal(p, id, old);
        showErr(p, e);
        toast('备注保存失败：' + String((e && e.message) || e));
      });
  }
  input.addEventListener('keydown', function(ev){
    if(ev.isComposing || ev.keyCode === 229) return;
    if(ev.key === 'Enter'){ ev.preventDefault(); finish(true); }
    else if(ev.key === 'Escape'){ ev.preventDefault(); finish(false); }
  });
  okBtn.addEventListener('mousedown', function(ev){ ev.preventDefault(); });
  cancelBtn.addEventListener('mousedown', function(ev){ ev.preventDefault(); });
  okBtn.addEventListener('click', function(ev){ ev.preventDefault(); ev.stopPropagation(); finish(true); });
  cancelBtn.addEventListener('click', function(ev){ ev.preventDefault(); ev.stopPropagation(); finish(false); });
}

/* 行内事件统一委托到 document：列表重渲染不再逐行重新绑定，账号多时也不会积累监听器 */
let _delegatedClicks = false;
function bindDel(){
  if(_delegatedClicks) return;
  _delegatedClicks = true;

  document.addEventListener('click', function(ev){
    const t = ev.target;
    if(!t || !t.closest) return;

    const del = t.closest('[data-del]');
    if(del){
      const parts = del.dataset.del.split('|');
      const p = parts[0], id = parts[1];
      uiConfirm('删除这个账号？删除后不可恢复。', function(){
        api(API_URL.remove[p], { method:'POST', body: JSON.stringify({ id:id }) })
          .then(function(){ forgetAccountLocal(p, id); statsAt = 0; return load(p); })
          .catch(function(e){ showErr(p, e); });
      });
      return;
    }

    const more = t.closest('[data-more]');
    if(more){
      ev.stopPropagation();
      if(window.openRowMenu) window.openRowMenu(more);
      return;
    }

    const one = t.closest('[data-one]');
    if(one){
      const parts = one.dataset.one.split('|');
      runAccount(parts[0], parts[1], parts[2] === '1');
      return;
    }

    const reauth = t.closest('[data-reauth]');
    if(reauth){
      const parts = reauth.dataset.reauth.split('|');
      reauthAccount(parts[0], parts[1]);
      return;
    }

    const ren = t.closest('[data-rename]');
    if(ren){
      ev.stopPropagation();
      startRename(ren);
      return;
    }

    const page = t.closest('[data-page]');
    if(page){
      const parts = page.dataset.page.split('|');
      const p = parts[0];
      listPage[p] = Number(parts[1]) || 1;
      if(state.data[p]) renderPlatform(p, state.data[p]);
    }
  });

  document.addEventListener('change', function(ev){
    const cb = ev.target && ev.target.closest && ev.target.closest('[data-toggle]');
    if(!cb) return;
    const parts = cb.dataset.toggle.split('|');
    toggleAccount(parts[0], parts[1], cb.checked, cb);
  });

  /* 批量选择：持久化到 selectedSet，搜索/排序/翻页/重绘不丢勾选 */
  document.addEventListener('change', function(ev){
    const t = ev.target;
    if(!t || !t.dataset) return;
    if(t.dataset.selall){
      const p = t.dataset.selall;
      if(!selectedSet[p]) selectedSet[p] = new Set();
      document.querySelectorAll('input[data-sel]').forEach(function(c){
        if(c.dataset.sel.indexOf(p + '|') === 0){
          c.checked = t.checked;
          const id = c.dataset.sel.slice(p.length + 1);
          if(t.checked) selectedSet[p].add(id);
          else selectedSet[p].delete(id);
        }
      });
      refreshBulkBar(p);
      return;
    }
    if(t.dataset.sel){
      const sep = t.dataset.sel.indexOf('|');
      const p = t.dataset.sel.slice(0, sep);
      const id = t.dataset.sel.slice(sep + 1);
      if(!selectedSet[p]) selectedSet[p] = new Set();
      if(t.checked) selectedSet[p].add(id);
      else selectedSet[p].delete(id);
      syncSelAll(p);
      refreshBulkBar(p);
    }
  });
  document.addEventListener('click', function(ev){
    const t = ev.target;
    if(!t || !t.id) return;
    // 注意：这是模板字符串，\w 必须写成 \\w，否则生成的页面 JS 会变成字面量 (w+)
    const m = t.id.match(/^bulkDel-(\\w+)$/);
    if(m){ bulkDelete(m[1]); return; }
    const c = t.id.match(/^bulkCancel-(\\w+)$/);
    if(c){
      const p = c[1];
      if(selectedSet[p]) selectedSet[p].clear();
      document.querySelectorAll('input[data-sel]').forEach(function(cb){
        if(cb.dataset.sel.indexOf(p + '|') === 0) cb.checked = false;
      });
      const all = document.querySelector('[data-selall="' + p + '"]');
      if(all) all.checked = false;
      refreshBulkBar(p);
    }
  });

  bindInfo();
  bindBalance();
}

/* 批量选择：跨搜索/排序/翻页/重绘保持勾选，列表刷新后剔除已删除账号 */
const selectedSet = { trae:new Set(), wb:new Set(), qoder:new Set(), doubao:new Set(), mm:new Set() };
function syncSelAll(p){
  const all = document.querySelector('[data-selall="' + p + '"]');
  if(!all) return;
  const boxes = [];
  document.querySelectorAll('input[data-sel]').forEach(function(cb){
    if(cb.dataset.sel.indexOf(p + '|') === 0) boxes.push(cb);
  });
  all.checked = boxes.length > 0 && boxes.every(function(cb){ return cb.checked; });
  all.indeterminate = boxes.some(function(cb){ return cb.checked; }) && !all.checked;
}
function refreshBulkBar(p){
  const ids = selectedIds(p);
  const bar = document.getElementById('bulkBar-' + p);
  const cnt = document.getElementById('bulkCnt-' + p);
  const del = document.getElementById('bulkDel-' + p);
  if(!bar) return;
  bar.hidden = !ids.length;
  if(cnt) cnt.textContent = '已选 ' + ids.length + ' 个账号';
  if(del) del.disabled = !ids.length;
}
function selectedIds(p){
  return selectedSet[p] ? Array.from(selectedSet[p]) : [];
}
function pruneSelected(p, accounts){
  const set = selectedSet[p];
  if(!set || !set.size) return;
  const alive = new Set((accounts || []).map(function(a){ return a && String(a.id); }));
  set.forEach(function(id){ if(!alive.has(id)) set.delete(id); });
}
function bulkDelete(p){
  const ids = selectedIds(p);
  if(!ids.length) return;
  const name = API_URL.name[p] || p;
  uiConfirm('确定删除 ' + name + ' 的 ' + ids.length + ' 个账号？\\n删除后无法恢复。', function(){
    const btn = document.getElementById('bulkDel-' + p);
    if(btn) btn.disabled = true;
    const url = p === 'trae' ? '/trae/api/accounts/bulk-remove' : '/' + p + '/api/bulk-remove';
    const allRemoved = [], allFailed = [];
    let off = 0;
    const nextChunk = function(){
      const chunk = ids.slice(off, off + 100);
      if(!chunk.length) return Promise.resolve();
      return api(url, { method:'POST', body: JSON.stringify({ ids: chunk }) }).then(function(r){
        const rm = Array.isArray(r && r.removed) ? r.removed : [];
        const fl = Array.isArray(r && r.failed) ? r.failed : [];
        rm.forEach(function(id){ allRemoved.push(id); });
        fl.forEach(function(id){ allFailed.push(id); });
        off += 100;
        return nextChunk();
      });
    };
    nextChunk()
      .then(function(){
        if(selectedSet[p]) allRemoved.forEach(function(id){ selectedSet[p].delete(String(id)); });
        allRemoved.forEach(function(id){ forgetAccountLocal(p, id); });
        statsAt = 0;
        toast(name + '：已删除 ' + allRemoved.length + ' 个账号'
          + (allFailed.length ? '，失败 ' + allFailed.length + ' 个' : ''));
        return load(p);
      })
      .catch(function(e){ toast(name + '：批量删除失败 ' + String(e.message || e)); })
      .then(function(){ if(btn) btn.disabled = false; });
  });
}

/* 单账号启停：失败时把开关拨回去 */
function toggleAccount(p, id, enabled, cb){
  if(cb) cb.disabled = true;
  api(API_URL.enable[p], { method:'POST', body: JSON.stringify({ id:id, enabled:enabled }) })
    .then(function(){ return load(p); })
    .catch(function(e){
      if(cb) cb.checked = !enabled;
      showErr(p, e);
      toast(API_URL.name[p] + '：操作失败');
    })
    .then(function(){ if(cb) cb.disabled = false; });
}

/* 平台级全部启停 */
function setPlatformEnabled(p, enabled){
  const name = API_URL.name[p] || p;
  uiConfirm((enabled ? '启用 ' : '停用 ') + name + ' 的全部账号？'
    + (enabled ? '' : '停用后下一次签到会跳过这些账号。'), function(){
    const sum = { updated:0, unchanged:0, busy:0, failed:0 };
    const step = function(cursor){
      return api(API_URL.enable[p], { method:'POST', body: JSON.stringify({ all:true, enabled:enabled, cursor:cursor || 0, limit:20 }) })
        .then(function(r){
          if(!r || r.error) throw new Error((r && r.error) || '操作失败');
          sum.updated += r.updated || 0;
          sum.unchanged += r.unchanged || 0;
          sum.busy += r.busy || 0;
          sum.failed += r.failed || 0;
          if(r.next != null) return step(r.next);
          return sum;
        });
    };
    step(0)
      .then(function(s){
        const extra = [];
        if(s.unchanged) extra.push('无需变更 ' + s.unchanged + ' 个');
        if(s.busy) extra.push('处理中未变更 ' + s.busy + ' 个');
        if(s.failed) extra.push('失败 ' + s.failed + ' 个');
        toast(name + '：已' + (enabled ? '启用' : '停用') + ' ' + s.updated + ' 个'
          + (extra.length ? '（' + extra.join('，') + '）' : ''));
        return load(p);
      })
      .catch(function(e){ showErr(p, e); toast(name + '：操作失败 ' + String(e.message || e)); });
  });
}

/* 全局全部启停：按平台游标分批循环，任何一个平台失败/忙碌都如实汇总提示 */
function setAllPlatformsEnabled(enabled){
  uiConfirm((enabled ? '启用' : '停用') + '所有平台的账号？'
    + (enabled ? '' : '停用后下一次签到会跳过全部账号。'), function(){
    const sum = { updated:0, unchanged:0, busy:0, failed:0 };
    const problems = [];
    const step = function(cursors){
      return api('/api/accounts/enable', { method:'POST', body: JSON.stringify({ enabled:enabled, cursors:cursors || {}, limit:20 }) })
        .then(function(r){
          const plats = (r && r.platforms) || {};
          Object.keys(plats).forEach(function(k){
            const x = plats[k] || {};
            if(x.error){ problems.push((API_URL.name[k] || k) + '：' + x.error); return; }
            sum.updated += x.updated || 0;
            sum.unchanged += x.unchanged || 0;
            sum.busy += x.busy || 0;
            sum.failed += x.failed || 0;
          });
          if(r && r.done === false && r.cursors) return step(r.cursors);
          return r;
        });
    };
    step({})
      .then(function(){
        const extra = [];
        if(sum.unchanged) extra.push('无需变更 ' + sum.unchanged + ' 个');
        if(sum.busy) extra.push('处理中未变更 ' + sum.busy + ' 个');
        if(sum.failed) extra.push('失败 ' + sum.failed + ' 个');
        if(problems.length) extra.push('异常平台：' + problems.join('；'));
        const bad = sum.busy > 0 || sum.failed > 0 || problems.length > 0;
        toast((bad ? '部分完成：' : '已完成：') + (enabled ? '启用' : '停用') + ' ' + sum.updated + ' 个账号'
          + (extra.length ? '（' + extra.join('，') + '）' : ''));
        return loadAll();
      })
      .catch(function(e){ toast('操作失败：' + String(e.message || e)); });
  });
}

/* 行内「查余额」：只读查询平台最新余额/累计，服务端会顺手写回记录，刷新页面也还在 */
let _balanceDelegated = false;
function bindBalance(){
  if(_balanceDelegated) return;
  _balanceDelegated = true;
  document.addEventListener('click', function(ev){
    const b = ev.target && ev.target.closest && ev.target.closest('[data-bal]');
    if(!b) return;
    const parts = b.dataset.bal.split('|');
    refreshBalance(parts[0], parts[1]);
  });
}
function refreshBalance(p, id){
  const btn = document.querySelector('[data-bal="' + p + '|' + id + '"]');
  if(btn) btn.disabled = true;
  api(API_URL.info[p] + '?id=' + encodeURIComponent(id))
    .then(function(d){
      const list = (state.data[p] && state.data[p].accounts) || [];
      const a = list.find(function(x){ return x.id === id; });
      if(!a) return null;
      let got = '';
      if(d.credits != null){ a.credits = d.credits; got = '余额 ' + fmt(d.credits); }
      if(p === 'wb'){
        // 国际版返回总积分余额与最近过期时间；国内版仍只能刷新累计与连签
        if(d.expiring != null) a.creditsExpiring = d.expiring;
        if(d.expireDate != null) a.creditsExpireDate = d.expireDate;
        if(d.credits != null && d.expireDate) got += '（最近过期 ' + fmt(d.expiring) + ' · ' + d.expireDate + '）';
        if(d.total != null) a.total = d.total;
        if(d.streak != null) a.streak = d.streak;
        if(!got) got = '累计 ' + fmt(a.total) + ' / 连签 ' + (a.streak == null ? '—' : a.streak + ' 天');
      }
      if(p === 'qoder' && d.checkedToday != null){
        a.signedToday = !!d.checkedToday;
        got = d.checkedToday ? '今日已领取' : '今日未领取';
      }
      if(p === 'mm'){
        if(d.streak != null) a.streak = d.streak;
        if(d.checkedToday != null){
          a.signedToday = !!d.checkedToday;
          got = (d.checkedToday ? '今日已签' : '今日未签') + (d.streak != null ? ' / 连签 ' + d.streak + ' 天' : '');
        } else if(d.streak != null){
          got = '连签 ' + d.streak + ' 天';
        }
      }
      if(d.todayCredit != null) a.lastCredit = d.todayCredit;
      renderPlatform(p, state.data[p]);
      renderStat();
      const noBal = (p === 'qoder' || p === 'mm') ? '（该平台没有余额接口）' : '';
      toast(got
        ? API_URL.name[p] + '：已更新 ' + got + noBal
        : API_URL.name[p] + '：该平台没有余额接口');
      return null;
    })
    .catch(function(e){ showErr(p, e); toast(API_URL.name[p] + '：查询失败'); })
    .then(function(){ if(btn) btn.disabled = false; });
}

/* 排序在数据层做：先排序再分页，排序键直接取原始字段。
   以前是「先分页、再排当前页的 DOM 行」，用户点「按上次运行降序」看到的只是
   第 1 页 20 条内部的顺序；而且排序键是从 DOM 文本里解析的，
   状态列拿到的是「限流 3 分钟」这类展示文案，排序结果并不稳定。 */
function sortValue(a, key, now){
  if(key === 'label') return String(a.label || '').toLowerCase();
  if(key === 'enabled') return a.enabled === false ? 0 : 1;
  if(key === 'state'){
    // 与状态标签的视觉顺序一致：已签 → 限流 → 失败 → 今日未签
    if(a.signedToday) return 0;
    if(Number(a.cooldownUntil || 0) > now) return 1;
    if(a.lastState === 'token_dead' || (a.lastState === 'error' && a.ranToday)) return 2;
    return 3;
  }
  if(key === 'lastRun'){
    const t = a.lastRun ? Date.parse(String(a.lastRun).replace(' +08:00', '+08:00')) : NaN;
    return Number.isFinite(t) ? t : -Infinity;
  }
  if(key === 'gain'){
    if(a.lastCredit == null || a.lastCredit === '') return -Infinity;
    const n = Number(a.lastCredit);
    if(!Number.isFinite(n)) return -Infinity;
    // Trae 待核对记录不能按未核对金额混排
    if(a.creditVerified === false) return -Infinity;
    // 与列表「本次」列展示口径一致：已签到账，或豆包「可领取」的待领额度
    if(a.signedToday && a.lastState === 'checked') return n;
    if(a.lastState === 'available' && a.lastCredit) return n;
    return -Infinity;
  }
  if(a[key] == null || a[key] === '') return -Infinity;
  const num = Number(a[key]);
  return Number.isFinite(num) ? num : -Infinity;
}
function sortAccounts(p, list){
  const s = state.sort && state.sort[p];
  if(!s || !s.key || !s.dir) return list;
  const now = Date.now();
  return list.slice().sort(function(x, y){
    const va = sortValue(x, s.key, now), vb = sortValue(y, s.key, now);
    if(s.key === 'label') return String(va).localeCompare(String(vb), 'zh-CN') * s.dir;
    if(va < vb) return -s.dir;
    if(va > vb) return s.dir;
    return 0;
  });
}
/* 切换排序：升序 → 降序 → 还原；排序变了要回到第 1 页 */
function toggleSort(p, key, dir){
  if(!state.sort) state.sort = {};
  if(typeof dir === 'number'){
    state.sort[p] = dir === 0 ? null : { key: key, dir: dir };
  } else {
    const cur = state.sort[p];
    const next = cur && cur.key === key ? (cur.dir === 1 ? -1 : cur.dir === -1 ? 0 : 1) : 1;
    state.sort[p] = next === 0 ? null : { key: key, dir: next };
  }
  listPage[p] = 1;
  if(state.data[p]) renderPlatform(p, state.data[p]);
}
/* 窄屏排序下拉框与桌面表头共享同一份 cfg.cols 字段清单，避免两份手写选项漂移 */
function syncSortSelect(p, cols){
  const sel = document.querySelector('[data-sortsel="' + p + '"]');
  if(!sel || !cols || !cols.length) return;
  let html = '<option value="">默认排序</option>';
  cols.forEach(function(c){
    html += '<option value="' + esc(c.key) + ':1">' + esc(c.label) + ' ↑</option>'
      + '<option value="' + esc(c.key) + ':-1">' + esc(c.label) + ' ↓</option>';
  });
  sel.innerHTML = html;
}
/* 表头排序：只负责把当前排序状态画到表头上，点击后走数据层重排 */
function bindSort(box, platform){
  const table = box.querySelector('table');
  if(!table) return;
  const ths = table.querySelectorAll('th.sortable');
  if(!state.sort) state.sort = {};
  const saved = state.sort[platform];

  ths.forEach(function(th){
    const key = th.dataset.sort;
    const active = !!(saved && saved.key === key && saved.dir);
    th.classList.toggle('sort-asc', active && saved.dir === 1);
    th.classList.toggle('sort-desc', active && saved.dir === -1);
    th.setAttribute('tabindex', '0');
    th.setAttribute('aria-sort', active ? (saved.dir === 1 ? 'ascending' : 'descending') : 'none');
    th.onclick = function(){ toggleSort(platform, key); };
    th.onkeydown = function(ev){
      if(ev.key === 'Enter' || ev.key === ' '){ ev.preventDefault(); toggleSort(platform, key); }
    };
  });

  // 移动端没有表头（≤640px 时 thead 隐藏），用工具栏里的下拉框提供排序入口
  const sel = document.querySelector('[data-sortsel="' + platform + '"]');
  if(sel){
    const want = saved && saved.key && saved.dir ? saved.key + ':' + saved.dir : '';
    let found = !want;
    if(want){
      for(let i = 0; i < sel.options.length; i++){ if(sel.options[i].value === want){ found = true; break; } }
    }
    if(!found){ state.sort[platform] = null; }
    sel.value = found ? want : '';
    sel.onchange = function(){
      const v = String(sel.value || '');
      if(!v){ toggleSort(platform, '', 0); return; }
      const parts = v.split(':');
      toggleSort(platform, parts[0], Number(parts[1]) || 1);
    };
  }
}

/* 「账户信息」弹层：直接用已经拉到本地的 state.data，不额外打接口、不消耗签到配额 */
let _infoDelegated = false;
function bindInfo(){
  if(_infoDelegated) return;
  _infoDelegated = true;
  document.addEventListener('click', function(ev){
    const b = ev.target && ev.target.closest && ev.target.closest('[data-info]');
    if(!b) return;
    const parts = b.dataset.info.split('|');
    showAccountInfo(parts[0], parts[1]);
  });
}
let _machineDelegated = false;
function bindMachine(){
  if(_machineDelegated) return;
  _machineDelegated = true;
  document.addEventListener('click', function(ev){
    const b = ev.target && ev.target.closest && ev.target.closest('[data-machine]');
    if(b && window.openMachineModal) window.openMachineModal(b.dataset.machine);
  });
}
function showAccountInfo(p, id){
  const list = (state.data[p] && state.data[p].accounts) || [];
  const a = list.find(function(x){ return x.id === id; });
  if(!a){ toast('没找到这个账户，先刷新一下'); return; }
  renderAccountInfoRows(p, a);
  document.getElementById('infoModal').hidden = false;
}
/* 弹窗里把内部状态码翻成中文；lastMsg 为空时用状态说明兜底，别只显示 “-” */
const STATE_ZH = {
  new:'待运行', checked:'已领取', already:'今日已签', skipped:'今日已跳过',
  pending:'待确认', confirming:'待确认', error:'失败', token_dead:'令牌失效',
  rate:'限流', cooldown:'冷却中', wait:'暂无可领', available:'可领取',
  inactive:'无活动', official:'待开放', blocked:'设备已领',
  busy:'处理中', disabled:'已停用',
};
const STATE_HINT = {
  new:'还没有运行过',
  checked:'今天已成功领取',
  already:'服务端确认今天已领取',
  skipped:'今天已完成，本轮跳过',
  pending:'已提交，等待下一轮确认',
  confirming:'已提交，活动详情还没确认到账',
  error:'上次运行失败，可查看平台错误后重试',
  token_dead:'登录态失效，需要删除后重新添加',
  rate:'被平台限流，稍后自动重试',
  cooldown:'限流冷却中，到点自动重试',
  wait:'接口没有可领取的活动',
  available:'今天可以领取，但这个账号没开自动领取',
  inactive:'没有可参与的签到活动',
  official:'签到窗口未开放或请求被风控（710010702），稍后自动重试',
  blocked:'同一设备今天已被其他账号领取',
  busy:'另一个任务正在处理该账号，稍后重试即可',
  disabled:'账号已停用，不参与批量与定时签到',
};
function renderAccountInfoRows(p, a, extraNote){
  // 各平台的「数值」含义不同：只有 Trae 有账户余额，其它平台给的是本期/累计，别统一叫「余额」
  const amountRows = p === 'doubao'
    ? [
        ...(a.credits != null ? [['活动余额', fmt(a.credits)]] : []),
        ['累计领取', fmt(a.totalCredit)],
        // 豆包「可领取但未开自动领取」时 lastCredit 是待领额度，不是已到账
        [a.lastState === 'available' ? '待领额度' : '本次到账', fmt(a.lastCredit)],
      ]
    : p === 'qoder' || p === 'mm'
      ? [['累计领取', fmt(a.totalCredit)], ['本次到账', fmt(a.lastCredit)]]
      : p === 'wb'
        ? [
            // 国际版余额来自积分包汇总，并附带最近过期时间；total 是累计，不能当余额
            ...(a.credits != null ? [['余额', fmt(a.credits)]] : []),
            ...(a.creditsExpireDate ? [['最近过期', fmt(a.creditsExpiring) + '（' + esc(a.creditsExpireDate) + '）']] : []),
            ['累计', fmt(a.total)],
            ['本次到账', fmt(a.lastCredit)],
          ]
        : [
            ['累计领取', fmt(a.totalCredit)],
            ['余额', fmt(a.credits)],
            ['本次到账', a.signedToday && a.lastState === 'checked' && (a.lastCredit == null || a.creditVerified === false)
              ? '<span class="na" title="旧版本按 status 展示值推算，免费号实际可能只有 100；下次签到会按余额差额重新计算">待核对</span>'
              : fmt(a.lastCredit)],
          ];
  const planRow = p === 'trae'
    ? [['账户类型', a.plan === 'member' ? '会员（按到账推断）' : a.plan === 'free' ? '免费（按到账推断）' : '未知（等下一次签到）']]
    : [];
  const streak = a.streak != null ? a.streak : (a.lastStreak != null ? a.lastStreak : a.statStreak);
  const rows = [
    ['备注', esc(a.label)],
    ['平台', PLATFORM_NAME[p] + (a.regionName ? ' · ' + esc(a.regionName) : '')],
    ...planRow,
    ['状态', esc(STATE_ZH[a.lastState] || a.lastState || '—')],
    ['说明', esc(a.lastMsg || STATE_HINT[a.lastState] || '—')],
    ...amountRows,
    ['连签天数', streak != null && Number(streak) > 0 ? esc(streak) + ' 天' : '—'],
    ['累计签到次数', fmt(a.totalSigned)],
    ['上次运行', esc(a.lastRun || '—')],
    ['今日是否已签', a.signedToday ? '是' : '否'],
    ['连续失败次数', fmt(a.failStreak || 0)],
  ];
  const body = rows.map(function(r){
    return '<div class="nv-row"><span>' + r[0] + '</span><span class="fill-right">' + r[1] + '</span></div>';
  }).join('');
  document.getElementById('infoTitle').textContent = a.label + ' · 账户信息';
  document.getElementById('infoBody').innerHTML = body;
  const foot = document.getElementById('infoFoot');
  if (foot) {
    foot.innerHTML = '<button type="button" id="infoRefreshBtn">实时查询最新</button>'
      + '<span class="nv-msg" id="infoMsg">' + (extraNote ? esc(extraNote) : '只读查询，不会消耗签到配额') + '</span>';
    const btn = document.getElementById('infoRefreshBtn');
    if (btn) btn.onclick = function(){ refreshAccountInfo(p, a.id); };
  }
}
function refreshAccountInfo(p, id){
  const msg = document.getElementById('infoMsg');
  if (msg) msg.textContent = '查询中…';
  const url = API_URL.info[p] + '?id=' + encodeURIComponent(id);
  api(url)
    .then(function(d){
      const list = (state.data[p] && state.data[p].accounts) || [];
      const found = list.find(function(x){ return x.id === id; });
      const a = found || { id:id, label:'(未知)' };
      const raw = d.raw && typeof d.raw === 'object' ? d.raw : {};
      const num = function(v){
        const n = Number(v);
        return v == null || v === '' || !Number.isFinite(n) ? null : n;
      };
      // 每个平台只合并它自己真实存在的字段：Trae 是余额+当日额度，WB 是连签+本期，
      // 豆包只有活动真带余额时才更新，Qoder 没有余额接口。
      const merged = Object.assign({}, a);
      let hasLive = false;
      if(d.checkedToday != null || raw.checked_in_today != null || raw.today_checked_in != null){
        merged.signedToday = d.checkedToday != null
          ? d.checkedToday
          : (raw.today_checked_in != null ? !!raw.today_checked_in : !!raw.checked_in_today);
        hasLive = true;
      }
      if(p === 'trae'){
        if(d.credits != null){ merged.credits = d.credits; hasLive = true; }
        if(d.todayCredit != null){ merged.lastCredit = d.todayCredit; hasLive = true; }
        if(d.creditVerified != null) merged.creditVerified = !!d.creditVerified;
        if(d.plan != null) merged.plan = d.plan;
      } else if(p === 'wb'){
        const st = num(d.streak != null ? d.streak : (raw.cumulative_days != null ? raw.cumulative_days : raw.streak_days));
        const tt = num(d.total != null ? d.total : raw.total_credits);
        if(st != null){ merged.streak = st; hasLive = true; }
        if(tt != null){ merged.total = tt; hasLive = true; }
        if(d.credits != null){
          merged.credits = d.credits;
          merged.creditsExpiring = d.expiring;
          merged.creditsExpireDate = d.expireDate;
          hasLive = true;
        }
      } else if(p === 'mm'){
        if(d.streak != null){ merged.streak = d.streak; hasLive = true; }
        if(d.totalCredit != null){ merged.totalCredit = d.totalCredit; hasLive = true; }
        if(d.todayCredit != null && d.checkedToday){ merged.lastCredit = d.todayCredit; hasLive = true; }
      } else if(p === 'doubao'){
        if(d.credits != null){ merged.credits = d.credits; hasLive = true; }
      }
      renderAccountInfoRows(p, merged, hasLive
        ? '已刷新 · ' + (d.fetchedAt || todayStr())
        : '已刷新 · 该平台未返回余额/签到字段');
      // 同步回列表数据，保持弹窗「实时查询最新」与行内「查余额」行为一致
      if(found && state.data[p]){
        Object.assign(found, merged);
        renderPlatform(p, state.data[p]);
        renderStat();
      }
    })
    .catch(function(e){ if (msg) msg.textContent = '查询失败：' + (e.message || e); });
}

let _doubaoOpsDelegated = false;
function bindDoubaoOps(){
  if(_doubaoOpsDelegated){ bindInfo(); return; }
  _doubaoOpsDelegated = true;
  document.addEventListener('click', function(ev){
    const t = ev.target;
    if(!t || !t.closest) return;

    const cookieBtn = t.closest('[data-cookie]');
    if(cookieBtn){
      const id = cookieBtn.dataset.cookie;
      uiModal({
        title: '更新豆包 Cookie',
        text: '粘贴新的 Cookie（必须包含 sessionid 或 sessionid_ss）。',
        input: true,
        placeholder: 'sessionid=...; sessionid_ss=...',
        okText: '更新',
        onOk: function(v){
          api('/doubao/api/cookie', { method:'POST', body: JSON.stringify({ id:id, cookie:v }) })
            .then(function(){ toast('Cookie 已更新'); return load('doubao'); })
            .catch(function(e){ showErr('doubao', e); });
        },
      });
      return;
    }

    const modeBtn = t.closest('[data-mode]');
    if(modeBtn){
      const id = modeBtn.dataset.mode;
      const on = modeBtn.dataset.on === '1';
      const saveMode = function(){
        api('/doubao/api/mode', { method:'POST', body: JSON.stringify({ id:id, autoClaim:!on }) })
          .then(function(){ toast('自动领取已' + (on ? '关闭' : '开启')); return load('doubao'); })
          .catch(function(e){ showErr('doubao', e); });
      };
      if(!on){
        uiConfirm('开启自动领取后，Worker 会在有可领取任务时直接提交签到请求。\\n若在开放窗口前提交可能返回 710010702 并消耗当天机会，确定开启？', saveMode);
      } else {
        saveMode();
      }
    }
  });
  bindInfo();
}

function renderDoubao(d){
  renderAccountTable('doubao', d, {
    empty: '还没有账号，右侧粘贴 Cookie 添加',
    footer: HINT_MENU + ' · ' + HINT_SORT + ' · 「查询」只读，开启自动领取后才会提交 claim',
    cols: COLS_GAIN_TOTAL_CREDITS,
    banner: function(data){
      const risky = data.accounts.filter(function(a){ return a.autoClaim; }).length;
      return risky
        ? '<div class="hint hint-warn">有 ' + risky + ' 个账号开启了自动领取：提前提交可能返回 710010702 并消耗当天机会，请确认已知晓风险。</div>'
        : '';
    },
    labelExtra: function(a){
      return '<span class="rgn" title="' + (a.kind === 'work' ? '豆包工作' : '豆包个人号') + '">'
        + (a.kind === 'work' ? '豆包工作' : '豆包') + '</span>';
    },
    rowCells: function(a, now){ 
      const gain = a.signedToday && a.lastState === 'checked' && a.lastCredit != null
        ? '+' + esc(a.lastCredit)
        : (a.lastState === 'available' && a.lastCredit ? '+' + esc(a.lastCredit) + ' 待领' : '—');
      return statusCellHtml(a, now, tagDoubao, msgDoubao)
        + '<td class="num" data-label="本次">' + gain + '</td>'
        + '<td class="num" data-label="累计">' + fmt(a.totalCredit) + '</td>'
        + '<td class="num" data-label="余额" title="活动接口带余额时才有值">' + fmt(a.credits) + '</td>'
        + lastRunCellHtml(a) + opsCellHtml(opsHtmlDoubao(a));
    },
    afterRender: function(){ bindDoubaoOps(); },
  });
}

/* ================================================================
   4. 统计页、积分走势图与 CSV 导出
   ================================================================ */
function renderStat(){
  const loaded = PLATFORM_KEYS.filter(function(k){ return state.data[k]; });
  if(!loaded.length){ $('#statAll').textContent = '—'; return; }
  let all = [];
  loaded.forEach(function(k){ all = all.concat(state.data[k].accounts || []); });
  const list = countableAccounts(all);
  const signed = list.filter(function(a){ return a.signedToday; }).length;
  $('#statAll').textContent = signed + ' / ' + list.length;
}

/* ---------------- 积分统计 ---------------- */

let statDays = 30;
let statsAt = 0, statsKey = '';

function fmtNum(n){
  n = Number(n) || 0;
  return n % 1 ? n.toFixed(1) : String(n);
}

function round1(n){ return Math.round((Number(n) || 0) * 10) / 10; }
function round2(n){ return Math.round((Number(n) || 0) * 100) / 100; }

function toast(msg){
  let el = document.getElementById('toast');
  if(!el){
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = String(msg || '');
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(function(){ el.classList.remove('show'); }, 2600);
}

let statsSeq = 0;
function loadStats(days, force){
  if(days) statDays = days;
  const box = $('#statBody');
  if(!state.tok) return Promise.resolve();
  const key = String(statDays);
  // 页面加载和切到统计标签都会调用这里：60 秒内同一时间范围直接用缓存，不重复打接口
  if(!force && state.data.stats && statsKey === key && Date.now() - statsAt < 60000){
    renderStats(state.data.stats);
    return Promise.resolve();
  }
  const seq = ++statsSeq;
  box.innerHTML = '<div class="empty">统计中…</div>';
  return api('/api/stats?days=' + statDays)
    .then(function(d){
      if(seq !== statsSeq) return; // 快速切换 7/15/30 天时丢弃过期响应
      statsKey = key; statsAt = Date.now(); renderStats(d);
    })
    .catch(function(e){
      if(seq !== statsSeq) return;
      box.innerHTML = '<div class="empty">' + esc(e.message || e) + '</div>';
    });
}

/* 堆叠柱状图：每天一根，按平台分段。纯 SVG，不引任何图表库。
   窄屏换一套更窄的 viewBox，否则按比例缩放后坐标字会小到看不清 */
/* metric: 'points' 画每日积分堆叠柱；'fail' 画每日失败次数堆叠柱——同一张图换个维度看 */
function statChart(rows, compact, metric){
  const m = metric === 'fail' ? 'fail' : 'points';
  const W = compact ? 360 : 760, H = compact ? 210 : 232;
  const pl = compact ? 30 : 40, pr = compact ? 8 : 10, pt = compact ? 10 : 12, pb = compact ? 24 : 26;
  const iw = W - pl - pr, ih = H - pt - pb;
  const fs = compact ? 10 : 9;
  const valueOf = function(r, key){
    return m === 'fail' ? (Number(r[key + '_fail']) || 0) : (Number(r[key]) || 0);
  };
  const totalOf = function(r){ return m === 'fail' ? (Number(r.failTotal) || 0) : (Number(r.total) || 0); };
  let max = 0;
  rows.forEach(function(r){ const t = totalOf(r); if(t > max) max = t; });
  let top;
  if(m === 'fail'){
    const base = max > 0 ? max : 4;
    const step = Math.max(1, Math.ceil(base / 3));
    top = step * 3;
  } else {
    // 给柱顶留约 10% 余量后取「好看」的上限；不再在 max 恰为整刻度时直接多加一整档
    const rawMax = max > 0 ? max * 1.1 : 100;
    const exp = Math.pow(10, Math.floor(Math.log10(rawMax)));
    const frac = rawMax / exp;
    const nice = frac <= 1 ? 1 : frac <= 1.5 ? 1.5 : frac <= 2 ? 2 : frac <= 3 ? 3 : frac <= 5 ? 5 : frac <= 7.5 ? 7.5 : 10;
    top = nice * exp;
    if(top < 3) top = 3;
  }
  if(top <= 0) top = m === 'fail' ? 3 : 100;

  const n = rows.length, bw = iw / n;
  const barW = Math.max(2, Math.min(compact ? 14 : 28, bw * 0.62));
  const labelEvery = Math.ceil(n / (compact ? 5 : 9));
  /* 始终显示最后一天；如果它和上一个刻度太近，就把上一个刻度藏掉，避免 12-0112-02 */
  const lastI = n - 1;
  const rem = lastI % labelEvery;
  const hidePrev = lastI > 0 && rem !== 0 && rem < Math.ceil(labelEvery / 2) ? lastI - rem : -1;
  const cols = [['trae','--c-trae'],['wb','--c-wb'],['qoder','--c-qoder'],['doubao','--c-doubao'],['mm','--c-mm']];
  const unit = m === 'fail' ? ' 次失败' : '';
  const sign = m === 'fail' ? '' : '+';

  let s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + (m === 'fail' ? '每日失败趋势' : '每日积分趋势') + '" aria-describedby="statChartSummary">';
  for(let g = 0; g <= 3; g++){
    const y = pt + ih - ih * g / 3;
    s += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + y + '" y2="' + y + '" stroke="var(--line)" stroke-width="1"/>';
    s += '<text x="' + (pl - 5) + '" y="' + (y + 3.5) + '" text-anchor="end" font-size="' + fs + '" fill="var(--dim)">'
      + Math.round(top * g / 3) + '</text>';
  }
  rows.forEach(function(r, i){
    const x = pl + bw * i + (bw - barW) / 2;
    let y = pt + ih;
    cols.forEach(function(c){
      const v = valueOf(r, c[0]);
      if(v <= 0) return;
      const h = ih * v / top;
      y -= h;
      s += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1)
        + '" height="' + h.toFixed(1) + '" rx="1.5" fill="var(' + c[1] + ')">'
        + '<title>' + esc(r.d) + ' · ' + esc(API_URL.name[c[0]]) + ' ' + sign + esc(v) + unit + '</title></rect>';
    });
    if((i % labelEvery === 0 && i !== hidePrev) || i === lastI){
      s += '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 7)
        + '" text-anchor="middle" font-size="' + fs + '" fill="var(--dim)">' + esc(String(r.d || '').slice(5)) + '</text>';
    }
  });
  if(!max){
    s += '<text x="' + (W/2) + '" y="' + (pt + ih/2) + '" text-anchor="middle" font-size="12" fill="var(--dim)">'
      + (m === 'fail' ? '这段时间没有失败记录 🎉' : '这段时间没有数据') + '</text>';
  }
  return s + '</svg>';
}

function statDonut(ps, total){
  const R = 68, C = 2 * Math.PI * R;
  let acc = 0;
  let s = '<svg viewBox="0 0 200 200" role="img" aria-label="平台占比">';
  s += '<circle cx="100" cy="100" r="' + R + '" fill="none" stroke="var(--idle-bg)" stroke-width="20"/>';
  ps.forEach(function(p){
    const v = total > 0 ? p.points / total : 0;
    if(v <= 0) return;
    const len = C * v;
    // 份额按当前（可能被筛选过）的 total 现算，不用服务端算好的全量 share，筛选平台后饼图才准
    const pct = Math.round(v * 1000) / 10;
    const pk = PLATFORM_KEYS.indexOf(p.key) >= 0 ? p.key : 'trae';
    s += '<circle cx="100" cy="100" r="' + R + '" fill="none" stroke="var(--c-' + pk + ')" stroke-width="20"'
      + ' stroke-dasharray="' + len.toFixed(2) + ' ' + (C - len).toFixed(2) + '"'
      + ' stroke-dashoffset="' + (-acc).toFixed(2) + '" transform="rotate(-90 100 100)">'
      + '<title>' + esc(p.name) + ' ' + esc(p.points) + '（' + esc(pct) + '%）</title></circle>';
    acc += len;
  });
  s += '<text x="100" y="97" text-anchor="middle" font-size="21" font-weight="700" fill="var(--txt)">'
    + fmtNum(total) + '</text>';
  s += '<text x="100" y="116" text-anchor="middle" font-size="10" fill="var(--dim)">区间总积分</text>';
  return s + '</svg>';
}

let statSortKey = 'points';
let statSortDir = 'desc';
let statRankExpanded = false;

function statSortAccs(accs){
  const key = statSortKey;
  const sign = statSortDir === 'asc' ? 1 : -1;
  return accs.slice().sort(function(x, y){
    const xv = key === 'fail' ? x.failDays : key === 'ok' ? x.okDays : x.points;
    const yv = key === 'fail' ? y.failDays : key === 'ok' ? y.okDays : y.points;
    return (xv - yv) * sign || (y.points - x.points);
  });
}

/* 点列标题可以切换排序维度（积分/成功/失败），不再只能按积分看 */
function statRank(accs){
  if(!accs.length) return '<div class="empty">区间内还没有账号记录</div>';
  const sorted = statSortAccs(accs);
  const shown = statRankExpanded ? sorted : sorted.slice(0, 8);
  const max = sorted.reduce(function(m, a){ return Math.max(m, a.points); }, 0) || 1;
  const arrow = function(k){ return statSortKey === k ? (statSortDir === 'asc' ? ' ▲' : ' ▼') : ''; };
  const sortAttr = function(k){
    return ' aria-sort="' + (statSortKey === k ? (statSortDir === 'asc' ? 'ascending' : 'descending') : 'none') + '"';
  };
  let html = '<table class="rank"><thead><tr>'
    + '<th>账号</th><th>平台</th>'
    + '<th class="sortable" data-sort="points"' + sortAttr('points') + '>积分' + arrow('points') + '</th>'
    + '<th class="bar-cell">占比</th>'
    + '<th class="sortable" data-sort="ok"' + sortAttr('ok') + '>成功' + arrow('ok') + '</th>'
    + '<th class="sortable" data-sort="fail"' + sortAttr('fail') + '>失败' + arrow('fail') + '</th>'
    + '</tr></thead><tbody>'
    + shown.map(function(a){
        const pct = a.points > 0 ? Math.max(2, Math.round(a.points / max * 100)) : 0;
        const pKey = PLATFORM_KEYS.indexOf(a.platform) >= 0 ? a.platform : 'trae';
        return '<tr>'
          + '<td title="' + esc(a.label) + '"><span class="p">' + esc(a.label) + '</span></td>'
          + '<td><span class="tag t-idle">' + esc(API_URL.name[a.platform] || a.platform) + '</span></td>'
          + '<td class="p">' + fmtNum(a.points) + '</td>'
          + '<td class="bar-cell"><div class="bar"><svg class="bar-svg" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="' + pct + '" height="6" rx="3" class="bar-fill-' + pKey + '"/></svg></div></td>'
          + '<td>' + esc(a.okDays) + '</td>'
          + '<td' + (a.failDays > 0 ? ' class="fr"' : '') + '>' + esc(a.failDays) + '</td>'
          + '</tr>';
      }).join('') + '</tbody></table>';
  if(sorted.length > 8){
    html += '<button type="button" class="rank-more" id="rankMoreBtn">'
      + (statRankExpanded ? '收起' : '展开全部 ' + sorted.length + ' 个账号') + '</button>';
  }
  return html;
}

/* 专门列「出过问题」的账号，按失败次数排序，不用在积分榜里自己找 */
function statFailList(accs){
  const fails = accs.filter(function(a){ return a.failDays > 0; })
    .slice().sort(function(x, y){ return y.failDays - x.failDays || y.points - x.points; });
  if(!fails.length) return '<div class="empty">🎉 区间内没有失败记录</div>';
  const shown = fails.slice(0, 20);
  return '<table class="rank"><thead><tr><th>账号</th><th>平台</th><th>失败次数</th><th>成功次数</th><th>最近一次记录</th></tr></thead><tbody>'
    + shown.map(function(a){
        return '<tr>'
          + '<td title="' + esc(a.label) + '"><span class="p">' + esc(a.label) + '</span></td>'
          + '<td><span class="tag t-idle">' + (API_URL.name[a.platform] || a.platform) + '</span></td>'
          + '<td class="fr">' + a.failDays + '</td>'
          + '<td>' + a.okDays + '</td>'
          + '<td>' + esc(a.last || '—') + '</td>'
          + '</tr>';
      }).join('') + '</tbody></table>'
    + (fails.length > 20 ? '<div class="hint">按失败次数只显示前 20 个，还有 ' + (fails.length - 20) + ' 个失败账号</div>' : '');
}

const statHidden = {};   // platform key -> true 表示已在图表/占比/排行里隐藏
let statMetric = 'points'; // 'points' | 'fail'：图表看积分还是看失败次数
let lastStatsChartRows = null; // 最近一次渲染图表用的（已筛选）每日行，窗口 resize 时只重绘 SVG

function toggleStatPlatform(key){
  statHidden[key] = !statHidden[key];
  if(state.data.stats) renderStats(state.data.stats);
}
function setStatMetric(m){
  statMetric = m;
  if(state.data.stats) renderStats(state.data.stats);
}
function setStatSort(key){
  if(statSortKey === key){ statSortDir = statSortDir === 'asc' ? 'desc' : 'asc'; }
  else { statSortKey = key; statSortDir = 'desc'; }
  if(state.data.stats) renderStats(state.data.stats);
}

/* 图表下面的平台图例、排行表的列标题、展开按钮都是点出来的交互，渲染完要重新绑一次 */
function bindStatsUI(){
  function keyActivate(el, fn){
    el.tabIndex = 0;
    if (el.tagName !== 'TH' && el.tagName !== 'BUTTON') el.setAttribute('role', 'button');
    el.onkeydown = function(e){
      if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); fn(); }
    };
  }
  document.querySelectorAll('#statBody .legend span[data-platform]').forEach(function(el){
    const fn = function(){ toggleStatPlatform(el.dataset.platform); };
    el.onclick = fn;
    keyActivate(el, fn);
  });
  document.querySelectorAll('#statBody [data-metric]').forEach(function(el){
    const fn = function(){ setStatMetric(el.dataset.metric); };
    el.onclick = fn;
    keyActivate(el, fn);
  });
  document.querySelectorAll('#statBody th.sortable[data-sort]').forEach(function(el){
    const fn = function(){ setStatSort(el.dataset.sort); };
    el.onclick = fn;
    keyActivate(el, fn);
  });
  const more = document.getElementById('rankMoreBtn');
  if(more) more.onclick = function(){ statRankExpanded = !statRankExpanded; renderStats(state.data.stats); };
}

function renderStats(d){
  const box = $('#statBody');
  const prevDetails = box.querySelector('details');
  const detailsWasOpen = !!(prevDetails && prevDetails.open);
  state.data.stats = d;
  const s = d.summary || {};
  const ps = d.platforms || [];
  const rows = d.days || [];
  const accs = d.accounts || [];
  if(!rows.length){ box.innerHTML = '<div class="empty">还没有统计数据</div>'; $('#cntStats').textContent = '0/0'; return; }

  // 按平台筛选（点图例切换）重算图表用的每日行、饼图用的平台列表/总量、排行用的账号列表
  const shownKeys = PLATFORM_KEYS.filter(function(k){ return !statHidden[k]; });
  const filteredRows = rows.map(function(r){
    const r2 = { d: r.d, total: 0, failTotal: 0, okTotal: 0 };
    shownKeys.forEach(function(k){
      r2[k] = r[k]; r2[k + '_fail'] = r[k + '_fail']; r2[k + '_ok'] = r[k + '_ok'];
      r2.total += Number(r[k]) || 0;
      r2.failTotal += Number(r[k + '_fail']) || 0;
      r2.okTotal += Number(r[k + '_ok']) || 0;
    });
    r2.total = round1(r2.total);
    return r2;
  });
  const filteredPs = ps.filter(function(p){ return !statHidden[p.key]; });
  const filteredTotal = round2(filteredPs.reduce(function(sum, p){ return sum + (p.points || 0); }, 0));
  const filteredAccs = accs.filter(function(a){ return !statHidden[a.platform]; });
  const fAll = round1(filteredRows.reduce(function(n, r){ return n + r.total; }, 0));
  const fActiveDays = filteredRows.filter(function(r){ return r.okTotal > 0; }).length;
  const fBest = filteredRows.reduce(function(b, r){ return r.total > b.total ? r : b; }, { total: 0, d: '' });
  const fOk = filteredRows.reduce(function(n, r){ return n + r.okTotal; }, 0);
  const fFail = filteredRows.reduce(function(n, r){ return n + r.failTotal; }, 0);
  const fSuccessRate = fOk + fFail ? round1(fOk / (fOk + fFail) * 100) : null;
  const fFailRate = fOk + fFail ? round1(fFail / (fOk + fFail) * 100) : null;
  const fToday = filteredRows.length ? filteredRows[filteredRows.length - 1].total : 0;
  const filteredName = shownKeys.length < PLATFORM_KEYS.length ? '已筛选平台' : '全部平台';
  // 其它标签显示「已签 / 总数」，这里统一成同一口径
  $('#cntStats').textContent = signedCount(allAccounts());
  setTabAria('stats', '今日已签 ' + signedCount(allAccounts()));

  const KI = {
    today:'<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    total:'<path d="M3 17l6-6 4 4 7-7"/><path d="M14 8h6v6"/>',
    avg:'<path d="M22 12h-4l-3 8L9 4l-3 8H2"/>',
    best:'<circle cx="12" cy="8" r="5"/><path d="M8.5 13L7 22l5-3 5 3-1.5-9"/>',
    streak:'<path d="M12 2s5 5 5 9a5 5 0 0 1-10 0c0-2 1-3.6 2.5-5"/>',
    ok:'<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>',
    fail:'<path d="M10.3 3.6L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.6a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>'
  };
  const kpi = function(k, v, sub, cls, icon){
    return '<div class="kpi"><div class="kpi-head"><span class="k">' + k + '</span>'
      + (icon ? '<svg class="kpi-ico" viewBox="0 0 24 24">' + icon + '</svg>' : '')
      + '</div><div class="v' + (cls ? ' ' + cls : '') + '">' + v + '</div>'
      + (sub ? '<div class="s">' + sub + '</div>' : '') + '</div>';
  };
  const avg = fActiveDays ? round1(fAll / fActiveDays) : 0;
  const rng = d.range || {};
  let html = '<div class="kpis">'
    + kpi('今日', fmtNum(fToday), esc(rng.to || '—') + ' · ' + filteredName, '', KI.today)
    + kpi('区间合计', fmtNum(fAll), esc(rng.days || rows.length) + ' 天 · ' + filteredName, '', KI.total)
    + kpi('日均', fmtNum(avg), fActiveDays + ' 个活跃日', '', KI.avg)
    + kpi('最佳单日', fmtNum(fBest.total), fBest.d || '—', '', KI.best)
    + kpi('连续签到', (s.streak || 0) + ' 天', '全部平台 · 至少一个账号成功', '', KI.streak)
    + kpi('成功率', fSuccessRate == null ? '—' : fSuccessRate + '%', '成功 / 失败 · ' + filteredName,
        fSuccessRate == null ? '' : 'ok', KI.ok)
    + kpi('失败率', fFailRate == null ? '—' : fFailRate + '%', fFail + ' 次失败',
        fFailRate ? 'bad' : '', KI.fail)
    + '</div>';

  html += '<div class="card chart-card">'
    + '<div class="card-head"><div><h3>积分趋势</h3>'
      + '<p class="card-desc">按天汇总 · 点击图例可筛选平台</p></div>'
      + '<div class="seg" role="group" aria-label="图表指标">'
        + '<button type="button" data-metric="points"' + (statMetric === 'points' ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + '>按积分看</button>'
        + '<button type="button" data-metric="fail"' + (statMetric === 'fail' ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + '>按失败看</button>'
      + '</div></div>'
    + '<div class="chart-wrap">' + statChart(filteredRows, window.innerWidth < 700, statMetric) + '</div>'
    + '<p class="sr-only" id="statChartSummary">' + '近 ' + filteredRows.length + ' 天 · ' + filteredName
      + ' · 积分合计 ' + fmtNum(fAll) + ' · 成功 ' + fmtNum(fOk) + ' 次 · 失败 ' + fmtNum(fFail) + ' 次'
      + (fSuccessRate == null ? '' : ' · 成功率 ' + fSuccessRate + '%') + '；逐日数据见下方「查看数据表」。</p>'
    + '<div class="legend">'
    + ps.map(function(p){
        const off = statHidden[p.key];
        return '<span data-platform="' + p.key + '"' + (off ? ' class="off"' : '') + ' aria-pressed="' + (off ? 'false' : 'true') + '" title="点击' + (off ? '显示' : '隐藏') + '这个平台">'
          + '<i class="lg-' + p.key + '"></i>' + p.name
          + ' <b>' + fmtNum(p.points) + '</b>'
          + (p.rate == null ? '' : ' · 成功率 ' + p.rate + '%')
          + (p.failRate ? ' · <span class="fr">失败率 ' + p.failRate + '%</span>' : '')
          + '</span>';
      }).join('')
    + '</div></div>';

  html += '<div class="stats-two">'
    + '<div class="card donut-card">'
      + '<div class="card-head"><h3>平台占比</h3><span class="meta">区间合计</span></div>'
      + '<div class="donut">' + statDonut(filteredPs, filteredTotal)
        + '<div class="cap">' + filteredName + '</div></div>'
    + '</div>'
    + '<div class="card rank-card">'
      + '<div class="card-head"><h3>账号排行</h3><span class="meta">点击列标题排序</span></div>'
      + statRank(filteredAccs)
    + '</div>'
    + '</div>';

  // A11Y-08：图表下面的可折叠数据表，键盘与读屏用户也能看到每天的数据
  html += '<details class="stat-table card"><summary>查看数据表（' + filteredRows.length + ' 天）</summary>'
    + '<div class="stat-table-body"><table><thead><tr><th>日期</th>'
    + shownKeys.map(function(k){ return '<th>' + ({trae:'Trae',wb:'WorkBuddy',qoder:'Qoder',doubao:'豆包',mm:'MiniMax Code'})[k]; }).join('')
    + '<th>合计</th><th>成功</th><th>失败</th></tr></thead><tbody>'
    + filteredRows.map(function(r){
        return '<tr><td>' + r.d + '</td>'
          + shownKeys.map(function(k){ return '<td>' + (r[k] || 0) + '</td>'; }).join('')
          + '<td>' + r.total + '</td><td>' + r.okTotal + '</td><td>' + r.failTotal + '</td></tr>';
      }).join('')
    + '</tbody></table></div></details>';

  html += '<div class="card fail-panel"><div class="card-head">'
    + '<div><h3>失败账号</h3><p class="card-desc">按失败次数排序，点上面的平台名可以筛选</p></div>'
    + '<span class="meta">' + (fFail ? fFail + ' 次失败' : '无失败记录') + '</span></div>'
    + statFailList(filteredAccs) + '</div>';

  lastStatsChartRows = filteredRows;
  box.innerHTML = html;
  if(detailsWasOpen){
    const nd = box.querySelector('details');
    if(nd) nd.open = true;
  }
  bindStatsUI();
}

/* ---------------- 加载与签到 ---------------- */

const API_URL = {
  list:  { trae:'/trae/api/list', wb:'/wb/api/list', qoder:'/qoder/api/list', doubao:'/doubao/api/list', mm:'/mm/api/list' },
  /* 默认走智能模式：今日已签、冷却中的账号由服务端直接跳过，不再重复请求平台 */
  run:   { trae:'/trae/api/run', wb:'/wb/api/run', qoder:'/qoder/api/run', doubao:'/doubao/api/run', mm:'/mm/api/run' },
  runForce: { trae:'/trae/api/run?force=1', wb:'/wb/api/run?force=1', qoder:'/qoder/api/run?force=1', doubao:'/doubao/api/run?force=1', mm:'/mm/api/run?force=1' },
  runOne:{ trae:'/trae/api/run-one', wb:'/wb/api/run-one', qoder:'/qoder/api/run-one', doubao:'/doubao/api/run-one', mm:'/mm/api/run-one' },
  rename:{ trae:'/trae/api/rename', wb:'/wb/api/rename', qoder:'/qoder/api/rename', doubao:'/doubao/api/rename', mm:'/mm/api/rename' },
  remove:{ trae:'/trae/api/accounts/remove', wb:'/wb/api/remove', qoder:'/qoder/api/remove', doubao:'/doubao/api/remove', mm:'/mm/api/remove' },
  enable:{ trae:'/trae/api/enable', wb:'/wb/api/enable', qoder:'/qoder/api/enable', doubao:'/doubao/api/enable', mm:'/mm/api/enable' },
  /* 实时查询：只读接口，不提交签到/领取，不占用当天配额 */
  info:  { trae:'/trae/api/info', wb:'/wb/api/info', qoder:'/qoder/api/inspect', doubao:'/doubao/api/inspect', mm:'/mm/api/info' },
  name:  { trae:'Trae', wb:'WorkBuddy', qoder:'Qoder', doubao:'豆包', mm:'MiniMax Code' }
};

/* 单次运行结果先落到本地状态，按钮立即变灰；随后 load() 再用服务端数据校准 */
function noteRunResult(p, r){
  if(!r || !r.id) return;
  const st = String(r.state || '');
  if(st !== 'checked' && st !== 'already' && st !== 'skipped') return;
  const at = Date.now();
  recentSign.set(p + '|' + r.id, {
    date: todayStr(),
    state: st,
    points: r.points,
    streak: r.streak,
    total: r.total,
    credits: r.credits,
    totalCredit: r.totalCredit,
    msg: r.msg,
    at: at,
    lastRun: new Date(at + 8*3600e3).toISOString().replace('Z', ' +08:00'),
  });
}
function applyLiveNumbers(p, a, r){
  if(r.streak != null) a.streak = r.streak;
  if(r.total != null) a.total = r.total;
  // 只有 Trae 的 credits 是账户余额；Qoder/豆包的 totalCredit 是累计领取，
  // 写进 a.credits 会让「余额」列短暂显示成累计值
  if(p === 'trae' && r.credits != null) a.credits = r.credits;
  if(r.totalCredit != null) a.totalCredit = r.totalCredit;
}
function mergeRecentSigns(p, d){
  if(!d || !Array.isArray(d.accounts)) return;
  if(d.today) serverToday = d.today;
  const today = todayStr(), now = Date.now();
  const seen = new Set();
  d.accounts.forEach(function(a){
    const k = p + '|' + a.id, o = recentSign.get(k);
    if(!o) return;
    seen.add(k);
    if(now - o.at > 10*60e3 || o.date !== today){ recentSign.delete(k); return; }
    if(a.signedToday){ recentSign.delete(k); return; }
    // 服务端已经有比本地记录更新的运行结果时以服务端为准：
    // 例如 pending 回查后变成 error，再拿 10 分钟内的本地乐观状态盖成「已签」会误导用户。
    const serverAt = a.lastRun ? Date.parse(String(a.lastRun).replace(' +08:00', '+08:00')) : 0;
    if(serverAt && Number.isFinite(serverAt) && serverAt > o.at){ recentSign.delete(k); return; }
    a.signedToday = true;
    a.lastOkDate = o.date;
    if(!a.lastState || a.lastState === 'new'){
      a.lastState = o.state === 'skipped' ? 'already' : o.state;
    }
    if(o.msg) a.lastMsg = o.msg;
    // skipped 的 points 是 0（本次没有新到账），别拿它盖掉当天已补回的到账值
    if(o.points != null && Number(o.points) > 0) a.lastCredit = o.points;
    applyLiveNumbers(p, a, o);
    a.lastRun = o.lastRun;
  });
  // 列表里已经消失的账号（被删除）不要一直留在本地乐观表里
  const prefix = p + '|';
  Array.from(recentSign.keys()).forEach(function(k){
    if(k.indexOf(prefix) === 0 && !seen.has(k)) recentSign.delete(k);
  });
}
function renderPlatform(p, d){
  if(p === 'trae') renderTrae(d);
  else if(p === 'wb') renderWb(d);
  else if(p === 'qoder') renderQoder(d);
  else if(p === 'mm') renderMm(d);
  else renderDoubao(d);
}
function applyRunResultLocal(p, r, skipRender){
  if(!r || !r.id) return;
  noteRunResult(p, r);
  const d = state.data[p];
  if(!d || !Array.isArray(d.accounts)) return;
  const a = d.accounts.find(function(x){ return x.id === r.id; });
  if(!a) return;
  const st = String(r.state || '');
  if(st === 'checked' || st === 'already' || st === 'skipped'){
    a.signedToday = true;
    a.lastOkDate = todayStr();
    if(st !== 'skipped') a.lastState = st;
    else if(!a.lastState || a.lastState === 'new') a.lastState = 'already';
    if(r.msg) a.lastMsg = r.msg;
    // skipped/already 的 points 是 0，不能覆盖当天已有的到账值
    if(r.points != null && Number(r.points) > 0) a.lastCredit = r.points;
    applyLiveNumbers(p, a, r);
    a.lastRun = new Date(Date.now() + 8*3600e3).toISOString().replace('Z', ' +08:00');
  } else {
    a.lastState = st;
    if(r.msg) a.lastMsg = r.msg;
    a.lastRun = new Date(Date.now() + 8*3600e3).toISOString().replace('Z', ' +08:00');
  }
  a.failStreak = r.failStreak != null ? r.failStreak : a.failStreak;
  // skipRender：调用方紧接着会 load() 整表重绘，这里先不画，省掉一次全量 innerHTML
  if(!skipRender){
    renderPlatform(p, d);
    renderStat();
  }
}

/* 旧版本把 status.credits + extra_credits 当成到账金额，免费号会被写成 200。
   打开页面时对这类「没有余额差额凭证」的记录触发一次服务端迁移（跳过分支会
   把 lastCredit/totalCredit 回退），然后重新拉列表，避免继续显示错数。
   每个账号本次会话只试一次。 */
const traeBackfilled = new Set();
function backfillTraeRows(d){
  if(!d || !Array.isArray(d.accounts)) return;
  const targets = d.accounts.filter(function(a){
    return a.signedToday && a.lastCredit != null && a.creditVerified === false && !traeBackfilled.has(a.id);
  });
  if(!targets.length) return;
  let i = 0, done = 0;
  const finish = function(){
    done++;
    if(done === targets.length) load('trae');
  };
  const next = function(){
    if(!state.tok) return;
    const a = targets[i++];
    if(!a) return;
    traeBackfilled.add(a.id);
    api(API_URL.runOne.trae, { method:'POST', body: JSON.stringify({ id:a.id, force:false }) })
      .then(function(r){ if(state.tok && r && r.id) applyRunResultLocal('trae', r); })
      .catch(function(){ /* 补显示失败不影响页面 */ })
      .then(function(){ if(state.tok) setTimeout(function(){ finish(); next(); }, 120); });
  };
  next(); next(); // 两路并发即可，别一次把上游打满
}

/* 新增账号的本地乐观表：KV 最终一致 + 边缘读缓存，刚扫码/导入的账号
   立即拉 /list 可能仍是旧列表。服务端响应会带回账号快照，先合入本地列表，
   随后定时重拉，等 KV 追上后自动移除。 */
const pendingAdded = { trae:new Map(), wb:new Map(), qoder:new Map(), doubao:new Map(), mm:new Map() };
/* 改名后的本地覆盖：KV 列表读有延迟，刚改名立刻拉 /list 可能还是旧备注。
   先在本机记住新备注并覆盖到列表，等服务端回传一致后自动撤掉。 */
const pendingRenames = { trae:new Map(), wb:new Map(), qoder:new Map(), doubao:new Map(), mm:new Map() };
/* 备注编辑期间到达的列表响应先暂存数据，等编辑结束后再统一重绘，避免丢更新 */
const pendingRender = { trae:false, wb:false, qoder:false, doubao:false, mm:false };
function flushPendingRender(p){
  if(!pendingRender[p] || hasActiveRename(p)) return;
  pendingRender[p] = false;
  if(state.data[p]){
    renderPlatform(p, state.data[p]);
    renderStat();
  }
}
function rememberRename(p, id, label){
  if(!pendingRenames[p]) pendingRenames[p] = new Map();
  pendingRenames[p].set(String(id), { label:String(label), at:Date.now() });
  if(pendingAdded[p] && pendingAdded[p].has(String(id))){
    const item = pendingAdded[p].get(String(id));
    if(item && item.account) item.account.label = String(label);
  }
}
function mergePendingRenames(p, d){
  const map = pendingRenames[p];
  if(!map || !d || !Array.isArray(d.accounts)) return;
  const now = Date.now();
  map.forEach(function(v, id){
    if(!v || now - Number(v.at || 0) > 5*60e3){ map.delete(id); return; }
    const a = d.accounts.find(function(x){ return x && String(x.id) === id; });
    if(!a) return;
    if(String(a.label) === v.label){ map.delete(id); return; }
    a.label = v.label;
  });
}
function applyRenameLocal(p, id, label){
  rememberRename(p, id, label);
  const d = state.data[p];
  if(d && Array.isArray(d.accounts)){
    const a = d.accounts.find(function(x){ return x && String(x.id) === String(id); });
    if(a) a.label = label;
    renderPlatform(p, d);
    renderStat();
  }
  flushPendingRender(p);
}
function hasActiveRename(p){
  const box = document.getElementById('list-' + p);
  return !!(box && box.querySelector('.lab-edit'));
}
function addPendingAccount(p, acct){
  if(!acct || !acct.id) return false;
  if(!pendingAdded[p]) pendingAdded[p] = new Map();
  pendingAdded[p].set(String(acct.id), { account: Object.assign({}, acct), at: Date.now() });
  const d = state.data[p];
  if(d){
    if(!Array.isArray(d.accounts)) d.accounts = [];
    if(!d.accounts.some(function(x){ return x && x.id === acct.id; })){
      d.accounts.unshift(Object.assign({}, acct));
      d.count = d.accounts.length;
    }
    renderPlatform(p, d);
    renderStat();
  }
  return true;
}
function mergePendingAccounts(p, d){
  const map = pendingAdded[p];
  if(!map || !d || !Array.isArray(d.accounts)) return;
  const now = Date.now();
  map.forEach(function(v, id){
    if(!v || now - Number(v.at || 0) > 5*60e3){ map.delete(id); return; }
    if(d.accounts.some(function(a){ return a && String(a.id) === id; })){
      map.delete(id); // 服务端列表已经包含，撤掉本地快照
      return;
    }
    if(v.account) d.accounts.unshift(Object.assign({}, v.account));
  });
  d.count = d.accounts.length;
}
function scheduleAddedReload(p){
  [3000, 10000, 30000, 60000].forEach(function(ms){
    setTimeout(function(){
      if(state.tok && state.data[p]) load(p);
    }, ms);
  });
}

/* 每个平台独立的加载序号：慢请求回来时如果已有更新的请求，就丢弃旧响应，
   避免「先发后到」把新列表覆盖成旧数据。 */
/* 删除账号后清理本地乐观缓存与待覆盖状态，防止 5 分钟内被 mergePendingAccounts 复活 */
function forgetAccountLocal(p, id){
  const sid = String(id || '');
  if(!sid) return;
  if(pendingAdded[p]) pendingAdded[p].delete(sid);
  if(pendingRenames[p]) pendingRenames[p].delete(sid);
  recentSign.delete(p + '|' + sid);
}

const loadSeq = { trae:0, wb:0, qoder:0, doubao:0, mm:0 };
function load(p){
  if(!state.tok) return Promise.resolve();
  const seq = ++loadSeq[p];
  return api(API_URL.list[p])
    .then(function(d){
      if(!state.tok || seq !== loadSeq[p]) return;
      if(d && d.today) serverToday = d.today;
      mergePendingAccounts(p, d);
      mergePendingRenames(p, d);
      mergeRecentSigns(p, d);
      if(d && Array.isArray(d.accounts)) pruneSelected(p, d.accounts);
      state.data[p] = d;
      // 正在编辑备注时先存数据但不重绘（否则输入框会被冲掉）；编辑结束后自动补渲染
      if(hasActiveRename(p)){ pendingRender[p] = true; return; }
      pendingRender[p] = false;
      renderPlatform(p, d);
      renderStat();
      if(p === 'trae') backfillTraeRows(d);
    })
    .catch(function(e){
      if(seq !== loadSeq[p]) return;
      showErr(p, e);
      renderStat();
    });
}

/* ================================================================
   5. 数据加载、Cron 状态与「全部签到」后台任务轮询
   ================================================================ */
function loadAll(){
  loadCronStatus();
  const tasks = [load('trae'), load('wb'), load('qoder'), load('doubao'), load('mm')];
  // 仅在统计标签激活时拉取统计，避免每次打开控制台多耗 5~10 次 KV list
  if(state.tab === 'stats') tasks.push(loadStats(null, true));
  return Promise.all(tasks);
}

/* Cron 最近一次运行状态：由服务端 scheduled 写入 KV，控制台只读展示 */
function loadCronStatus(){
  api('/api/version').then(function(d){
    const el = document.getElementById('cronStatus');
    if(!el) return;
    const c = d && d.lastCron;
    if(!c){ el.textContent = '定时任务状态：还没有 Cron 运行记录'; return; }
    const at = Number(c.at || 0);
    const t = Number.isFinite(at) && at > 0
      ? new Date(at + 8*3600e3).toISOString().replace('T',' ').slice(0,16)
      : '时间未知';
    el.textContent = '定时任务：' + (c.ok ? '最近一次成功' : '最近一次失败') + ' · ' + t
      + (c.error ? ' · ' + c.error : '') + (c.warning ? ' · 注意：' + c.warning : '');
  }).catch(function(){ /* 状态读取失败不影响列表 */ });
}

/* 只更新按钮文字，保留里面的 svg 图标（runPlatform 之前直接改 textContent 会把图标清掉） */
function setRunBtnText(btn, text){
  if(!btn) return;
  let span = btn.querySelector('.btn-label');
  if(!span){
    const icon = btn.querySelector('svg');
    span = document.createElement('span');
    span.className = 'btn-label';
    btn.textContent = '';
    if(icon) btn.appendChild(icon);
    btn.appendChild(span);
  }
  span.textContent = text;
}

function runPlatform(p, force){
  const btns = document.querySelectorAll('[data-run="' + p + '"],[data-run-force="' + p + '"]');
  const prim = document.querySelector('[data-run="' + p + '"]');
  btns.forEach(function(b){ b.disabled = true; });
  setRunBtnText(prim, force ? '强制签到中…' : '签到中…');
  showErr(p, '');
  return api(force ? API_URL.runForce[p] : API_URL.run[p], { method:'POST', body:'{}', timeout:180000 })
    .then(function(d){
      const list = d.results || [];
      const bad = list.filter(function(r){ return r.state==='error' || r.state==='token_dead'; });
      if(bad.length){
        showErr(p, bad.map(function(r){ return r.label + ': ' + r.msg; }).join('\\n'));
        toast(API_URL.name[p] + '：' + bad.length + ' 个账号失败，请查看平台错误');
      } else {
        const checked = list.filter(function(r){ return r.state==='checked'; }).length;
        const skipped = list.filter(function(r){ return r.state==='skipped'; }).length;
        const already = list.filter(function(r){ return r.state==='already'; }).length;
        const avail = list.filter(function(r){ return r.state==='available'; }).length;
        const pending = list.filter(function(r){ return !['checked','skipped','already','available','error','token_dead'].includes(String(r.state||'')); }).length;
        toast(API_URL.name[p] + '：新签 ' + checked + ' 个'
          + (skipped ? '，跳过 ' + skipped + ' 个已签' : '')
          + (already ? '，服务端已签 ' + already + ' 个' : '')
          + (avail ? '，可领取 ' + avail + ' 个（未开启自动领取）' : '')
          + (pending ? '，待处理 ' + pending + ' 个' : '')
          + (d.warning ? '；' + d.warning : ''));
      }
      if(bad.length && d.warning) toast(API_URL.name[p] + '：' + d.warning);
      list.forEach(function(r){ noteRunResult(p, r); });
      return load(p);
    })
    .catch(function(e){ showErr(p, e); toast(API_URL.name[p] + '：运行失败'); })
    .then(function(){
      btns.forEach(function(b){ b.disabled = false; });
      setRunBtnText(prim, p === 'doubao' ? '立即运行' : '立即签到');
    });
}

/* 单账号：force=true 时忽略「今日已签」，重新提交一次 */
/* 更新令牌：按当前账号地区重新发起官方登录，成功后只替换令牌并保留备注/积分/状态等其他列 */
function reauthAccount(p, id){
  const list = (state.data[p] && state.data[p].accounts) || [];
  const a = list.find(function(x){ return x && String(x.id) === String(id); });
  const label = (a && a.label) || id;
  if(p === 'trae'){
    startTraeQr();
    const urlInp = document.getElementById('traeQrUrl');
    if(urlInp){
      urlInp.scrollIntoView({ behavior:'smooth', block:'center' });
      try { urlInp.focus(); } catch(e){}
    }
    toast('已打开 Trae 登录页：请用「' + label + '」扫码并粘贴回调地址更新令牌（备注等保持不变）');
  } else if(p === 'wb'){
    const sel = document.getElementById('wbRegion');
    if(sel && a && a.region) sel.value = a.region;
    const btn = document.getElementById('wbQr');
    if(btn) btn.click();
    toast('已打开 WorkBuddy 登录页：请用「' + label + '」扫码更新令牌（备注等保持不变）');
  } else if(p === 'qoder'){
    const btn = document.getElementById(a && a.region === 'intl' ? 'qoderAddIntl' : 'qoderAddCn');
    if(btn) btn.click();
    toast('已打开 Qoder 授权页：请用「' + label + '」确认授权更新令牌（备注等保持不变）');
  } else if(p === 'mm'){
    const sel = document.getElementById('mmRegion');
    if(sel && a && a.region) sel.value = a.region;
    const btn = document.getElementById('mmAdd');
    if(btn) btn.click();
    toast('已发起 MiniMax 授权：请用「' + label + '」完成授权更新令牌（备注等保持不变）');
  }
}

function runAccount(p, id, force){
  const escId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(p + '|' + id + '|') : (p + '|' + id + '|').replace(/["\\\\]/g, '\\\\$&');
  const btns = document.querySelectorAll('[data-one^="' + escId + '"]');
  const prevDisabled = Array.prototype.map.call(btns, function(b){ return b.disabled; });
  btns.forEach(function(b){ b.disabled = true; });
  showErr(p, '');
  let busyRetry = 0;
  const attempt = function(){
    if(!state.tok) return Promise.resolve();
    return api(API_URL.runOne[p], { method:'POST', body: JSON.stringify({ id:id, force:!!force }), timeout:120000 })
      .then(function(r){
        if(!state.tok) return;
        // 账号锁争用（另一个任务正在处理 / 并发点击）时稍后自动重试，不直接判失败
        if(r && r.state === 'busy' && busyRetry < 2){
          busyRetry++;
          return new Promise(function(res){ setTimeout(res, 1200); }).then(attempt);
        }
        if(r.state === 'error' || r.state === 'token_dead'){
          showErr(p, (r.label || '') + ': ' + (r.msg || '失败'));
        } else {
          toast((r.label || '') + '：' + (r.msg || (r.state === 'skipped' ? '今日已完成' : '完成')));
        }
        statsAt = 0;
        applyRunResultLocal(p, r, true);
        return load(p);
      });
  };
  return attempt()
    .catch(function(e){ if(state.tok) showErr(p, e); })
    .then(function(){
      btns.forEach(function(b, idx){ if(document.contains(b)) b.disabled = prevDisabled[idx]; });
    });
}

function runAll(){
  const accts = (state.data.doubao && state.data.doubao.accounts) || [];
  const risky = accts.filter(function(a){ return a.autoClaim; }).length;
  if(risky){
    uiConfirm('有 ' + risky + ' 个豆包账号开启了自动领取，会直接提交签到请求。\\n若在开放窗口前提交可能返回 710010702 并消耗当天机会，确定继续？', runAllNow);
    return;
  }
  runAllNow();
}
let runAllSeq = 0;
function runAllNow(){
  const seq = ++runAllSeq;
  const btn = $('#runAll');
  const btnLabel = btn.querySelector('.btn-label');
  const myEpoch = sessionEpoch;
  btn.disabled = true;
  if(btnLabel) btnLabel.textContent = '签到中…';
  PLATFORM_KEYS.forEach(function(k){ showErr(k, ''); });
  api('/api/run-all', { method:'POST', body:'{}' })
    .then(function(d){
      if(!state.tok || seq !== runAllSeq) return null;
      // 新协议：后台任务 202 + jobId，轮询直到完成（旧同步响应依然兼容）
      if(!(d && d.accepted && d.jobId)) return d;
      let tries = 0, pollErrs = 0;
      let maxTries = 420;
      const poll = function(){
        if(!state.tok || seq !== runAllSeq) return Promise.resolve(null);
        if(myEpoch !== sessionEpoch) return Promise.reject(new Error('已退出登录'));
        tries++;
        return api('/api/jobs/' + encodeURIComponent(d.jobId)).then(function(job){
          if(!state.tok || seq !== runAllSeq) return null;
          pollErrs = 0;
          if(job && (job.status === 'done' || job.status === 'partial')){
            const res = job.result || {};
            // 兼容只带 job.status/warning/missing 的响应：把任务级状态合并进结果，
            // 避免结果对象缺少 partial 标记时被误报成「全部签到完成」
            const merged = Object.assign({}, res);
            merged._jobStatus = job.status;
            if(job.warning && !merged.warning) merged.warning = job.warning;
            if(job.missing && !merged.missing) merged.missing = job.missing;
            return merged;
          }
          if(job && job.status === 'error') throw new Error(job.error || '全部签到失败');
          // 轮询只读任务快照（推进由服务端驱动循环与恢复 Cron 负责），按钮上显示已完成/总账号数
          if(job && job.progress && job.progress.total && btnLabel) btnLabel.textContent = '签到中… ' + job.progress.done + '/' + job.progress.total;
          if(job && job.progress && Number(job.progress.maxRounds) > 0){
            maxTries = Math.max(420, Math.ceil(Number(job.progress.maxRounds) * 14 + 60));
          }
          if(tries > maxTries) throw new Error('任务仍在后台继续运行，请稍后重新点击全部签到查看结果');
          return new Promise(function(res){ setTimeout(res, 2000); }).then(poll);
        }, function(err){
          if(myEpoch !== sessionEpoch) throw err;
          if(++pollErrs >= 4) throw err;
          return new Promise(function(res){ setTimeout(res, 2000 * pollErrs); }).then(poll);
        });
      };
      return poll();
    })
    .then(function(d){
      if(!d || !state.tok || seq !== runAllSeq) return;
      statsAt = 0;
      const byPlat = { trae:[], wb:[], qoder:[], doubao:[], mm:[] };
      let ok = 0, skip = 0, avail = 0, pending = 0, missingPlat = false;
      PLATFORM_KEYS.forEach(function(k){
        const r = d[k];
        if(!r){ missingPlat = true; byPlat[k].push('该平台本轮未获得执行机会（未执行），请稍后重试'); return; }
        if(r.error){ byPlat[k].push(r.error); return; }
        (r.results || []).forEach(function(x){
          const st = String(x.state || '');
          if(st === 'error' || st === 'token_dead') byPlat[k].push((x.label || x.id || '账号') + ': ' + (x.msg || st));
          else if(st === 'checked') ok++;
          else if(st === 'skipped' || st === 'already') skip++;
          else if(st === 'available') avail++;
          else if(st) pending++;
        });
      });
      Object.keys(byPlat).forEach(function(k){
        if(byPlat[k].length) showErr(k, byPlat[k].join('\\n'));
      });
      const badCount = Object.keys(byPlat).reduce(function(n, k){ return n + byPlat[k].length; }, 0);
      const notifyErr = (d.notifyError && d.notifyError.length) ? '；通知失败：' + d.notifyError.join('；') : '';
      const incomplete = !!(d.partial || d._jobStatus === 'partial' || d.warning || missingPlat
        || (Array.isArray(d.missing) && d.missing.length));
      toast((incomplete ? '全部签到未完整完成' : '全部签到完成') + '：新签 ' + ok + ' 个' + (skip ? '，跳过 ' + skip + ' 个已签' : '')
        + (avail ? '，可领取 ' + avail + ' 个（未开启自动领取）' : '')
        + (pending ? '，待处理 ' + pending + ' 个' : '')
        + (badCount ? '，失败 ' + badCount + ' 个（请查看对应平台标签）' : '')
        + (d.warning ? '；' + d.warning : '')
        + (incomplete && !d.warning ? '；本轮未完整完成，请查看各平台提示或稍后补跑' : '')
        + notifyErr);
      PLATFORM_KEYS.forEach(function(k){
        const r = d[k] || {};
        if(r.error) return;
        (r.results || []).forEach(function(x){ noteRunResult(k, x); });
      });
      return loadAll();
    })
    .catch(function(e){
      const target = Object.prototype.hasOwnProperty.call(state.data, state.tab) && state.tab !== 'stats' ? state.tab : 'trae';
      showErr(target, e);
      toast('全部签到失败：' + (e.message || e));
    })
    .then(function(){
      btn.disabled = false;
      if(btnLabel) btnLabel.textContent = '全部签到';
    });
}

/* ---------------- 标签页与页面信息 ---------------- */

const PAGE_META = {
  trae:{ name:'Trae', desc:'扫码添加账号，查看今日签到状态与积分' },
  wb:{ name:'WorkBuddy', desc:'支持国内版与国际版，扫码或令牌导入后自动保存账号' },
  qoder:{ name:'Qoder', desc:'国内版与国际版独立授权，按账号领取积分' },
  doubao:{ name:'豆包', desc:'粘贴 Cookie 添加账号，默认只查询不领取' },
  mm:{ name:'MiniMax Code', desc:'官方 OAuth 设备码授权，每日签到领取积分（7 天周期）' },
  stats:{ name:'积分统计', desc:'按天查看各平台到账、成功率与账号排行' }
};

function updatePageMeta(p){
  const meta = PAGE_META[p] || PAGE_META.trae;
  const crumb = document.getElementById('crumbCurrent');
  if(crumb) crumb.textContent = meta.name;
  document.title = '签到控制台 · ' + meta.name;
  const gs = document.getElementById('globalSearch');
  if(!gs) return;
  if(p === 'stats'){
    gs.value = '';
    gs.disabled = true;
    gs.placeholder = '统计页暂不支持搜索';
  }else{
    gs.disabled = false;
    gs.placeholder = '搜索 ' + meta.name + ' 账号';
    gs.value = listSearch[p] || '';
  }
}

const tabScroll = {};
function switchTab(p){
  const prev = state.tab;
  if(prev && prev !== p && typeof window.scrollY === 'number') tabScroll[prev] = window.scrollY;
  state.tab = p;
  document.querySelectorAll('[data-tab]').forEach(function(x){
    const on = x.dataset.tab === p;
    x.classList.toggle('on', on);
    if(x.classList.contains('tab')){
      x.setAttribute('aria-selected', on ? 'true' : 'false');
      x.setAttribute('tabindex', on ? '0' : '-1');
    }
    if(on) x.setAttribute('aria-current', 'page');
    else x.removeAttribute('aria-current');
  });
  ['trae','wb','qoder','doubao','mm','stats'].forEach(function(k){
    const panel = document.getElementById('panel-' + k);
    if(panel) panel.hidden = p !== k;
  });
  updatePageMeta(p);
  const app = document.getElementById('app');
  if(app && app.classList.contains('nav-open') && window.closeSidebarNav) window.closeSidebarNav();
  if(p === 'stats') loadStats();
  // 每个标签记住自己的滚动位置；首次进入从顶部开始（移动端切 Tab 不再停在上一页底部）
  const restore = function(){ try { window.scrollTo(0, tabScroll[p] || 0); } catch(e){} };
  if(typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(restore); else restore();
}

document.querySelectorAll('[data-tab]').forEach(function(t){
  const p = t.dataset.tab;
  if(!p) return;
  t.setAttribute('aria-controls', 'panel-' + p);
  const isTab = t.classList.contains('tab');
  if(isTab){
    t.setAttribute('aria-selected', t.classList.contains('on') ? 'true' : 'false');
    t.setAttribute('tabindex', t.classList.contains('on') ? '0' : '-1');
  }
  t.onclick = function(){ switchTab(p); };
});
updatePageMeta(state.tab);
/* 初始加载时同步当前标签的 aria-current/aria-selected，避免读屏器只能在首次点击后才获知当前页 */
document.querySelectorAll('[data-tab]').forEach(function(t){
  const on = t.dataset.tab === state.tab;
  if(t.classList.contains('tab')) t.setAttribute('aria-selected', on ? 'true' : 'false');
  if(on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
});

/* 弹窗顺序栈：按「实际打开顺序」决定层级与焦点，不再依赖 DOM 先后 */
const modalOrder = new WeakMap();
let modalSeq = 0;
function noteModalOpen(el){
  if(!el || el.hidden) return;
  if(!modalOrder.has(el)) modalOrder.set(el, ++modalSeq);
}
function noteModalClose(el){
  modalOrder.delete(el);
}
function modalOpenList(){
  const open = Array.prototype.filter.call(document.querySelectorAll('.nv-mask'), function(m){ return !m.hidden; });
  return open.sort(function(a, b){ return (modalOrder.get(a) || 0) - (modalOrder.get(b) || 0); });
}
function topOpenModal(){
  const list = modalOpenList();
  return list.length ? list[list.length - 1] : null;
}

/* 无障碍：区域语义 + 弹窗 + 方向键导航 */
(function initA11y(){
  ['trae','wb','qoder','doubao','mm','stats'].forEach(function(k){
    const p = $('#panel-' + k);
    if(!p) return;
    p.setAttribute('role', 'tabpanel');
    p.setAttribute('aria-label', (PAGE_META[k] || {}).name || k);
    p.setAttribute('aria-labelledby', 'tab-' + k);
  });
  // 侧栏主导航是真正的 tab 语义（tablist / tab + roving tabindex）；
  // 底部快捷导航保留原生 <nav> 地标角色，只作为按钮 + aria-current 页面切换入口
  document.querySelectorAll('.sidebar .nav-group').forEach(function(g){
    if(g.querySelector('[data-tab]')) g.setAttribute('role', 'tablist');
  });
  document.querySelectorAll('.tab[data-tab]').forEach(function(t){
    t.setAttribute('role', 'tab');
    if(!t.id) t.id = 'tab-' + t.dataset.tab;
  });
  // 所有导航入口在激活时只保留一个 tabindex=0 的 Tab 停靠点（方向键在各自容器内移动焦点）
  document.querySelectorAll('.sidebar [data-tab], .bottom-nav [data-tab]').forEach(function(t){
    if(!t.classList.contains('tab')) t.setAttribute('tabindex', '0');
  });
  // 扫码/设备码状态区与通知弹窗消息补实时播报语义
  ['traeQrStatus','wbQrStatus','qoderQrStatus','mmQrStatus','dbQrStatus','dbSmsStatus'].forEach(function(id){
    const el = document.getElementById(id);
    if(el) el.setAttribute('role', 'status');
  });
  document.querySelectorAll('.nv-msg').forEach(function(el){ if(!el.getAttribute('aria-live')) el.setAttribute('aria-live', 'polite'); });
  document.querySelectorAll('.sidebar-nav, .bottom-nav').forEach(function(nav){
    // 方向键在导航项之间移动焦点；回车/空格仍交给按钮原生行为
    nav.addEventListener('keydown', function(e){
      if(e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const list = Array.prototype.slice.call(nav.querySelectorAll('[data-tab]'));
      const i = list.indexOf(document.activeElement);
      if(i < 0) return;
      e.preventDefault();
      const step = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
      list[(i + step + list.length) % list.length].focus();
    });
  });
  document.querySelectorAll('.nv-mask').forEach(function(m){
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    // 把弹窗标题关联到 aria-labelledby，读屏器能念出弹窗名称
    const h = m.querySelector('.nv-head h3');
    if (h) {
      if (!h.id) h.id = m.id + '-title';
      m.setAttribute('aria-labelledby', h.id);
    }
  });
  // 记录每个弹窗的打开顺序：Esc / 焦点陷阱都只取最上层
  if(typeof MutationObserver === 'function'){
    const obs = new MutationObserver(function(list){
      list.forEach(function(mu){
        const el = mu.target;
        if(!el || !el.classList || !el.classList.contains('nv-mask')) return;
        if(el.hidden) noteModalClose(el); else noteModalOpen(el);
      });
    });
    document.querySelectorAll('.nv-mask').forEach(function(m){
      obs.observe(m, { attributes: true, attributeFilter: ['hidden'] });
    });
  }
  document.addEventListener('keydown', function(e){
    if(e.key !== 'Escape') return;
    const open = modalOpenList();
    if(!open.length) return;
    // uiModal 有自己的 Esc 处理（取消并回调），不要在这里重复关
    const ui = document.getElementById('uiModal');
    if(ui && !ui.hidden) return;
    e.preventDefault();
    open[open.length - 1].hidden = true;
  });
})();

/* 焦点陷阱：按打开顺序取最上层弹窗，支持嵌套弹窗逐层聚焦与还原 */
(function modalA11y(){
  const sel = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const openEls = new Set();
  const backFocus = new WeakMap();
  /* 记录最近一次获得焦点的元素：触发按钮在异步请求期间常被临时 disabled，
     焦点会掉到 body，恢复时应优先还给它而不是 body。 */
  let lastFocused = null;
  document.addEventListener('focusin', function(e){
    if(e.target && e.target !== document.body && e.target !== document.documentElement) lastFocused = e.target;
  });
  function focusables(modal){
    return Array.prototype.filter.call(modal.querySelectorAll(sel), function(el){ return el.offsetParent !== null; });
  }
  function focusFirst(modal){
    if(!modal) return;
    const list = focusables(modal);
    if(list.length){ list[0].focus(); return; }
    if(!modal.hasAttribute('tabindex')) modal.setAttribute('tabindex', '-1');
    modal.focus();
  }
  function sync(){
    const open = modalOpenList();
    const now = new Set(open);
    open.forEach(noteModalOpen);
    // 先处理关闭的弹窗：把焦点还给打开它之前的元素或上一级弹窗
    Array.from(openEls).forEach(function(el){
      if(now.has(el)) return;
      openEls.delete(el);
      const prev = backFocus.get(el);
      backFocus.delete(el);
      const top = topOpenModal();
      if(prev && prev.focus && document.contains(prev) && !(prev.closest && prev.closest('.nv-mask[hidden]'))){
        if(!top || top.contains(prev) || !prev.closest('.nv-mask')) prev.focus();
        else focusFirst(top);
      } else if(top){
        focusFirst(top);
      }
    });
    // 再处理新打开的弹窗：记录来源焦点并聚焦到最上层新弹窗
    open.forEach(function(el){
      if(openEls.has(el)) return;
      openEls.add(el);
      const active = document.activeElement;
      const usable = function(x){
        return !!(x && x !== document.body && x !== document.documentElement
          && x.focus && document.contains(x)
          && !(x.closest && x.closest('.nv-mask[hidden]')));
      };
      const origin = usable(active) ? active : (usable(lastFocused) ? lastFocused : active);
      backFocus.set(el, origin);
    });
    const top = topOpenModal();
    if(top && (!document.activeElement || !top.contains(document.activeElement))){
      focusFirst(top);
    }
  }
  const mo = new MutationObserver(sync);
  document.querySelectorAll('.nv-mask').forEach(function(m){
    mo.observe(m, { attributes: true, attributeFilter: ['hidden'] });
  });
  document.addEventListener('keydown', function(e){
    if(e.key !== 'Tab') return;
    const open = modalOpenList();
    if(!open.length) return;
    const modal = open[open.length - 1];
    const list = focusables(modal);
    if(!list.length) return;
    const first = list[0], last = list[list.length - 1];
    if(e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
  });
  document.querySelectorAll('.err').forEach(function(el){ el.setAttribute('aria-live', 'polite'); });
})();
document.querySelectorAll('#statRange button').forEach(function(b){
  b.onclick = function(){
    document.querySelectorAll('#statRange button').forEach(function(x){
      const on = x === b;
      x.classList.toggle('on', on);
      x.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    loadStats(Number(b.dataset.days));
  };
});

/* 窗口尺寸变化时只重绘图表 SVG（窄屏/横屏切换），不整页重渲染，保留展开状态与焦点 */
let _chartResize = null;
window.addEventListener('resize', function(){
  clearTimeout(_chartResize);
  _chartResize = setTimeout(function(){
    if(state.tab !== 'stats' || !state.data.stats) return;
    const wrap = document.querySelector('#statBody .chart-wrap');
    if(wrap && lastStatsChartRows){
      wrap.innerHTML = statChart(lastStatsChartRows, window.innerWidth < 700, statMetric);
    } else {
      renderStats(state.data.stats);
    }
  }, 200);
});

$('#statExport').onclick = function(){
  const d = state.data.stats;
  if(!d || !d.days || !d.days.length){ toast('还没有可导出的数据'); return; }
  const allKeys = PLATFORM_KEYS;
  const names = { trae:'Trae', wb:'WorkBuddy', qoder:'Qoder', doubao:'豆包', mm:'MiniMax Code' };
  // 跟随图例筛选导出；全部隐藏时退回全量，避免导出空表
  const shown = allKeys.filter(function(k){ return !statHidden[k]; });
  const keys = shown.length ? shown : allKeys;
  const lines = [[
    '日期',
    ...keys.map(function(k){ return names[k]; }),
    '合计', '成功', '失败',
    ...keys.map(function(k){ return names[k] + '失败'; }),
  ].join(',')];
  // 防止 CSV 公式注入：以 = + - @ TAB CR 开头的单元格前加单引号（注释里别写反斜杠加 t/r：模板字符串会把它变成真实控制字符，截断注释后剩下的文字会被当成语句执行）
  const csvCell = function(v){
    let s = String(v == null ? '' : v);
    // 模板字符串会吃掉单反斜杠：\\- 才能生成正则里的转义连字符，否则 [+-@] 会变成 + 到 @ 的字符范围（数字全中招）
    if(/^[=+\\-@\\t\\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  d.days.forEach(function(r){
    let total = 0, ok = 0, fail = 0;
    keys.forEach(function(k){
      total += Number(r[k]) || 0;
      ok += Number(r[k + '_ok']) || 0;
      fail += Number(r[k + '_fail']) || 0;
    });
    lines.push([
      r.d,
      ...keys.map(function(k){ return r[k]; }),
      round1(total), ok, fail,
      ...keys.map(function(k){ return r[k + '_fail'] || 0; }),
    ].map(csvCell).join(','));
  });
  const blob = new Blob(['\\ufeff' + lines.join('\\r\\n')], { type:'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const suffix = keys.length < allKeys.length ? '-' + keys.join('_') : '';
  a.download = 'checkin-' + d.range.from + '_' + d.range.to + suffix + '.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1500);
};

/* ================================================================
   6. 添加账号流程：Trae / WorkBuddy / Qoder / 豆包 / MiniMax
   ================================================================ */
/* ---------------- Trae 扫码登录 ---------------- */

function startTraeQr(){
  if(traeWatch){ clearInterval(traeWatch); traeWatch = null; }
  const btn = $('#traeQr');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '准备中…';
  $('#traeQrErr').textContent = '';
  // 先同步开空窗口，避免接口返回后再 window.open 被浏览器拦截。
  const w = window.open('about:blank', 'trae-login', 'width=520,height=820');
  traeWin = w || null;
  try { if(w) w.opener = null; } catch(e){}
  return api('/trae/api/login/start', { method:'POST', body: '{}' })
    .then(function(d){
      let opened = false;
      if(w && !w.closed){
        try { w.location.href = d.authUrl; opened = true; } catch(e){ opened = false; }
      }
      if(!opened){
        const safeUrl = safeHttpUrl(d.authUrl);
        $('#traeQrStatus').innerHTML = safeUrl
          ? '新窗口被拦截了：<a href="' + esc(safeUrl) + '" target="_blank" rel="noopener">点这里打开登录页</a>'
          : '新窗口被拦截，且授权链接协议不合法，请重试。';
      }else{
        $('#traeQrStatus').textContent = '已打开登录页：扫码登录，页面跳到一个打不开的 127.0.0.1 地址后，复制地址栏的整段链接粘到下面。';
        /* 登录完成后弹窗就会被关掉，这时把光标送到输入框 */
        const myEpoch = sessionEpoch;
        traeWatch = setInterval(function(){
          if(myEpoch !== sessionEpoch){ clearInterval(traeWatch); traeWatch = null; return; }
          if(document.hidden) return;
          if(!w || w.closed){
            clearInterval(traeWatch);
            traeWatch = null;
            traeWin = null;
            if(state.tab === 'trae' && state.tok){
              const inp = $('#traeQrUrl');
              if(inp) inp.focus();
            }
          }
        }, 1200);
      }
    })
    .catch(function(e){
      if(w && !w.closed){ try { w.close(); } catch(err){} }
      $('#traeQrStatus').textContent = String(e.message || e);
    })
    .then(function(){ btn.disabled = false; btn.textContent = old; });
}

/** 把粘贴进来的授权链接交给后端换取令牌并绑定账号 */
function claimTrae(){
  const btn = $('#traeQrClaim');
  const url = $('#traeQrUrl').value.trim();
  if(!url || btn.disabled) return;
  $('#traeQrErr').textContent = '';
  btn.disabled = true; btn.textContent = '绑定中…';
  api('/trae/api/login/claim', { method:'POST', body: JSON.stringify({ url: url }) })
    .then(function(d){
      $('#traeQrStatus').textContent = '登录成功，已保存为「' + d.label + '」';
      $('#traeQrUrl').value = '';
      // KV 列表可能尚未追上：先用响应里的账号快照乐观插入，随后定时重拉
      if(d && d.account) addPendingAccount('trae', d.account);
      scheduleAddedReload('trae');
      return load('trae');
    })
    .catch(function(e){ $('#traeQrErr').textContent = String(e.message || e); })
    .then(function(){ btn.disabled = false; btn.textContent = '绑定账号'; });
}

$('#traeQr').onclick = startTraeQr;

$('#traeQrClaim').onclick = claimTrae;

/* 粘上就直接绑定，省掉再点一次按钮 */
$('#traeQrUrl').addEventListener('paste', function(){
  setTimeout(function(){ if($('#traeQrUrl').value.trim()) claimTrae(); }, 0);
});

/* 弹窗已断开 opener，不再保留死代码 postMessage 监听，统一走手动粘贴回调地址 */

/* ---------------- WorkBuddy 扫码登录 ---------------- */

let wbState = '', wbTimer = null;
function stopWbQr(){ if(wbTimer){ clearInterval(wbTimer); wbTimer = null; } }

$('#wbQr').onclick = function(){
  stopWbQr();
  const myGen = ++wbGen;
  const btn = $('#wbQr');
  btn.disabled = true; btn.textContent = '获取中…';
  showErr('wb', '');

  const sel = $('#wbRegion');
  const region = sel ? sel.value : 'cn';
  const regionName = region === 'intl' ? '国际版' : '国内版';

  /* 先同步开一个空窗口：官方登录页禁止被内嵌，只能整页打开；
     又因为后面要等接口返回，异步里再开窗会被弹窗拦截 */
  const win = wbWin = window.open('about:blank', 'wb-login', 'width=640,height=880');
  try { if(win) win.opener = null; } catch(e){}

  api('/wb/api/login/start', { method:'POST', body: JSON.stringify({ region: region }) })
    .then(function(d){
      if(myGen !== wbGen) return;
      const safeUrl = safeHttpUrl(d.authUrl);
      if(!safeUrl){
        if(win && !win.closed){ try { win.close(); } catch(e){} }
        throw new Error('授权链接协议不合法');
      }
      wbState = d.state;
      let opened = false;
      if(win && !win.closed){
        try { win.location.href = safeUrl; opened = true; } catch(e) { opened = false; }
      }
      if(opened){
        $('#wbQrStatus').textContent = '已在新窗口打开' + regionName + '登录页，扫码并确认，本页会自动保存账号。';
      }else{
        $('#wbQrStatus').innerHTML = '新窗口被拦截了：'
          + '<a href="' + esc(safeUrl) + '" target="_blank" rel="noopener">点这里打开登录页</a>';
      }
      btn.textContent = '添加账号';
      btn.disabled = false;

      let n = 0;
      let inflight = false, errs = 0;
      wbTimer = setInterval(function(){
        if(myGen !== wbGen){ stopWbQr(); return; }
        if(document.hidden) return; // 页面在后台时暂停轮询，回前台后继续
        // 上游慢于 2.5 秒时不能让多个 poll 同时在途：第一个成功会删掉会话，
        // 第二个就会拿到 400，把「登录成功」覆盖成报错。
        if(inflight) return;
        if(n++ > 340){
          stopWbQr();
          $('#wbQrStatus').textContent = '二维码已过期，请点「添加账号」重试';
          return;
        }
        inflight = true;
        api('/wb/api/login/poll?state=' + encodeURIComponent(wbState)).then(function(r){
          if(myGen !== wbGen) return;
          errs = 0;
          if(r.status === 'ok'){
            stopWbQr();
            if(win && !win.closed){ try { win.close(); } catch(e){} }
            // 服务端已落库，但 KV 列表可能还没追上：先乐观合入，避免看着像没保存成功
            if(r.account) addPendingAccount('wb', r.account);
            $('#wbQrStatus').textContent = '登录成功，已保存为「' + r.label + '」';
            load('wb');
            scheduleAddedReload('wb');
          }
        }).catch(function(e){
          if(myGen !== wbGen) return;
          const msg = String(e.message || e);
          // 会话过期是终态；网络抖动、5xx 容忍 3 次再放弃，否则一次抖动就要重新扫码
          if(/过期/.test(msg) || ++errs >= 3){
            stopWbQr();
            $('#wbQrStatus').textContent = msg;
          }
        }).then(function(){ inflight = false; });
      }, 2500);
    })
    .catch(function(e){
      if(win && !win.closed){ try { win.close(); } catch(err){} }
      showErr('wb', e);
      btn.textContent = '添加账号';
      btn.disabled = false;
    });
};

/* ---------------- WorkBuddy 国际版令牌导入 ---------------- */
function bindWbImport(){
  const btn = $('#wbImport');
  if(!btn) return;
  btn.onclick = function(){
    const uid = $('#wbImpUid').value.trim();
    const refreshToken = $('#wbImpToken').value.trim();
    if(!uid){ $('#wbImportMsg').textContent = '请先粘贴 X-User-Id'; return; }
    if(!refreshToken){ $('#wbImportMsg').textContent = '请先粘贴 X-Refresh-Token'; return; }
    btn.disabled = true;
    btn.textContent = '验证中…';
    $('#wbImportMsg').textContent = '';
    api('/wb/api/import', { method:'POST', body: JSON.stringify({
      label: $('#wbImpLabel').value.trim(),
      uid: uid,
      refreshToken: refreshToken,
      domain: $('#wbImpDomain').value.trim(),
    }) })
      .then(function(r){
        $('#wbImpLabel').value = '';
        $('#wbImpUid').value = '';
        $('#wbImpToken').value = '';
        $('#wbImpDomain').value = '';
        if(r && r.account) addPendingAccount('wb', r.account);
        toast('已添加：' + ((r && r.label) || '账号') + (r && r.domain ? '（' + r.domain + '）' : ''));
        scheduleAddedReload('wb');
        return load('wb');
      })
      .catch(function(e){ $('#wbImportMsg').textContent = String(e.message || e); })
      .then(function(){ btn.disabled = false; btn.textContent = '导入国际版账号'; });
  };
}
bindWbImport();

/* ---------------- Qoder 设备授权登录（国内版） ---------------- */

let qoderNonce = '', qoderTimer = null;
function stopQoderQr(){ if(qoderTimer){ clearInterval(qoderTimer); qoderTimer = null; } }

function bindQoderAdd(sel, region, regionName){
  const btn = $(sel);
  btn.onclick = function(){
    stopQoderQr();
    const myGen = ++qoderGen;
    const other = $('#qoderAddCn') === btn ? $('#qoderAddIntl') : $('#qoderAddCn');
    btn.disabled = true;
    if(other) other.disabled = true;
    const old = btn.textContent;
    btn.textContent = '获取中…';
    showErr('qoder', '');
    $('#qoderQrStatus').textContent = '正在向' + regionName + '申请设备授权…';

    /* 同步先开空窗口，避免接口返回后再开被拦截 */
    const win = qoderWin = window.open('about:blank', 'qoder-login', 'width=640,height=880');
    try { if(win) win.opener = null; } catch(e){}

    api('/qoder/api/login/start', { method:'POST', body: JSON.stringify({ region: region }) })
      .then(function(d){
        if(myGen !== qoderGen) return;
        const safeUrl = safeHttpUrl(d.authUrl);
        if(!safeUrl){
          if(win && !win.closed){ try { win.close(); } catch(e){} }
          throw new Error('授权链接协议不合法');
        }
        qoderNonce = d.nonce;
        let opened = false;
        if(win && !win.closed){
          try { win.location.href = safeUrl; opened = true; } catch(e) { opened = false; }
        }
        if(opened){
          $('#qoderQrStatus').textContent = '已在新窗口打开' + regionName + '授权页，登录并确认后本页会自动保存账号。';
        }else{
          $('#qoderQrStatus').innerHTML = '新窗口被拦截了：'
            + '<a href="' + esc(safeUrl) + '" target="_blank" rel="noopener">点这里打开' + regionName + '授权页</a>';
        }
        btn.textContent = old;
        btn.disabled = false;
        if(other) other.disabled = false;

        let n = 0;
        let inflight = false, errs = 0;
        qoderTimer = setInterval(function(){
          if(myGen !== qoderGen){ stopQoderQr(); return; }
          if(document.hidden) return; // 后台标签页暂停轮询
          if(inflight) return;
          if(n++ > 340){
            stopQoderQr();
            $('#qoderQrStatus').textContent = '授权超时，请重新点「添加账号（' + regionName + '）」';
            return;
          }
          inflight = true;
          api('/qoder/api/login/poll?nonce=' + encodeURIComponent(qoderNonce)).then(function(r){
            if(myGen !== qoderGen) return;
            errs = 0;
            if(r.status === 'ok'){
              stopQoderQr();
              if(win && !win.closed){ try { win.close(); } catch(e){} }
              if(r.account) addPendingAccount('qoder', r.account);
              $('#qoderQrStatus').textContent = regionName + '登录成功，已保存为「' + r.label + '」';
              load('qoder');
              scheduleAddedReload('qoder');
            }else if(r.status === 'expired'){
              stopQoderQr();
              $('#qoderQrStatus').textContent = String(r.error || '授权会话已过期，请重新添加账号');
            }
          }).catch(function(e){
            if(myGen !== qoderGen) return;
            const msg = String(e.message || e);
            if(/过期/.test(msg) || ++errs >= 3){
              stopQoderQr();
              $('#qoderQrStatus').textContent = msg;
            }
          }).then(function(){ inflight = false; });
        }, 2500);
      })
      .catch(function(e){
        if(win && !win.closed){ try { win.close(); } catch(err){} }
        showErr('qoder', e);
        btn.textContent = old;
        btn.disabled = false;
        if(other) other.disabled = false;
      });
  };
}

bindQoderAdd('#qoderAddCn', 'cn', '国内版');
bindQoderAdd('#qoderAddIntl', 'intl', '国际版');

/* ---------------- MiniMax Code 设备码授权登录 ---------------- */

let mmTimer = null, mmNonce = '';
function stopMmQr(){ if(mmTimer){ clearInterval(mmTimer); mmTimer = null; } }

$('#mmAdd').onclick = function(){
  stopMmQr();
  const btn = $('#mmAdd');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '获取中…';
  showErr('mm', '');
  const region = $('#mmRegion') ? $('#mmRegion').value : 'cn';
  const regionName = region === 'intl' ? '国际版' : '国内版';
  $('#mmQrStatus').textContent = '正在向' + regionName + '申请设备码…';

  const win = mmWin = window.open('about:blank', 'mm-login', 'width=640,height=880');
  try { if(win) win.opener = null; } catch(e){}

  api('/mm/api/login/start', { method:'POST', body: JSON.stringify({ region: region }) })
    .then(function(d){
      const myGen = ++mmGen;
      const safeUrl = safeHttpUrl(d.authUrl);
      if(!safeUrl){
        if(win && !win.closed){ try { win.close(); } catch(e){} }
        throw new Error('授权链接协议不合法');
      }
      mmNonce = d.nonce;
      let opened = false;
      if(win && !win.closed){
        try { win.location.href = safeUrl; opened = true; } catch(e){ opened = false; }
      }
      const link = '<a href="' + esc(safeUrl) + '" target="_blank" rel="noopener">打开授权页</a>';
      const code = d.userCode ? '设备码：<b>' + esc(d.userCode) + '</b>；' : '';
      $('#mmQrStatus').innerHTML = code + (opened ? '请在已打开的窗口确认授权' : '新窗口被拦截，' + link) + '，完成后自动保存账号。';
      btn.textContent = old;
      btn.disabled = false;

      let n = 0;
      let inflight = false, errs = 0;
      mmTimer = setInterval(function(){
        if(myGen !== mmGen){ stopMmQr(); return; }
        if(document.hidden) return; // 后台标签页暂停轮询
        if(inflight) return;
        if(n++ > 300){
          stopMmQr();
          $('#mmQrStatus').textContent = '授权超时，请重新点「设备码授权添加账号」';
          return;
        }
        inflight = true;
        api('/mm/api/login/poll?nonce=' + encodeURIComponent(mmNonce)).then(function(r){
          if(myGen !== mmGen) return;
          errs = 0;
          if(r.status === 'ok'){
            stopMmQr();
            if(win && !win.closed){ try { win.close(); } catch(e){} }
            if(r.account) addPendingAccount('mm', r.account);
            $('#mmQrStatus').textContent = regionName + '授权成功，已保存为「' + r.label + '」';
            load('mm');
            scheduleAddedReload('mm');
          } else if(r.status === 'expired'){
            stopMmQr();
            $('#mmQrStatus').textContent = String(r.error || '设备码已过期，请重新添加账号');
          }
        }).catch(function(e){
          if(myGen !== mmGen) return;
          const msg = String(e.message || e);
          if(/过期/.test(msg) || ++errs >= 3){
            stopMmQr();
            $('#mmQrStatus').textContent = msg;
          }
        }).then(function(){ inflight = false; });
      }, 3000);
    })
    .catch(function(e){
      if(win && !win.closed){ try { win.close(); } catch(err){} }
      showErr('mm', e);
      btn.textContent = old;
      btn.disabled = false;
    });
};

let dbQrTimer = null, dbQrNonce = '';
let dbSmsTimer = null, dbSmsNonce = '';
function stopDbQr(){ if(dbQrTimer){ clearInterval(dbQrTimer); dbQrTimer = null; } }
function stopDbSms(){ if(dbSmsTimer){ clearInterval(dbSmsTimer); dbSmsTimer = null; } }

function bindDoubaoAdd(){
  const btn = $('#dbAdd');
  if(!btn) return;

  const qrImg = $('#dbQrImg');
  if(qrImg) qrImg.addEventListener('error', function(){
    $('#dbQrStatus').textContent = '二维码图片加载失败，请点「刷新二维码」重试';
  });

  const smsSendBtn = $('#dbSmsSend');
  const smsVerifyBtn = $('#dbSmsVerify');
  if(smsSendBtn) smsSendBtn.onclick = function(){
    stopDbSms();
    const phone = $('#dbPhone').value.trim();
    if(!phone){ $('#dbSmsMsg').textContent = '请先输入手机号'; return; }
    const kind = $('#dbKind').value;
    const label = $('#dbLabel').value.trim();
    const autoClaim = $('#dbAuto').checked;
    const start = function(){
      stopDbQr();
      $('#dbQrBox').hidden = true;
      smsSendBtn.disabled = true;
      smsSendBtn.textContent = '发送中…';
      $('#dbSmsMsg').textContent = '';
      $('#dbSmsBox').hidden = true;
      $('#dbSmsStatus').textContent = '';
      api('/doubao/api/login/sms/send', {
        method:'POST',
        body: JSON.stringify({ mobile: phone, kind: kind, label: label, autoClaim: autoClaim }),
      })
        .then(function(d){
          dbSmsNonce = d.nonce;
          $('#dbSmsCode').value = '';
          $('#dbSmsBox').hidden = false;
          $('#dbSmsStatus').textContent = d.message || '验证码已发送，请查收短信';
          let left = Number(d.retryAfter || 60);
          const tick = function(){
            if(left > 0){
              smsSendBtn.disabled = true;
              smsSendBtn.textContent = '重新发送 (' + left + 's)';
              left--;
            } else {
              stopDbSms();
              smsSendBtn.disabled = false;
              smsSendBtn.textContent = '重新发送验证码';
            }
          };
          tick();
          dbSmsTimer = setInterval(tick, 1000);
        })
        .catch(function(e){
          smsSendBtn.disabled = false;
          smsSendBtn.textContent = '发送验证码';
          const msg = String(e.message || e);
          $('#dbSmsMsg').textContent = msg;
          if(/扫码/.test(msg)) $('#dbSmsMsg').textContent = msg + '（请使用下方扫码登录）';
        });
    };
    if(autoClaim){
      uiConfirm('开启自动领取后，Worker 会在有可领取任务时直接提交签到请求。\\n若在开放窗口前提交可能返回 710010702 并消耗当天机会，确定短信登录并开启？', start);
    } else {
      start();
    }
  };

  if(smsVerifyBtn) smsVerifyBtn.onclick = function(){
    const code = $('#dbSmsCode').value.trim();
    if(!dbSmsNonce){ $('#dbSmsMsg').textContent = '请先发送验证码'; return; }
    if(!/^\\d{4,8}$/.test(code)){ $('#dbSmsMsg').textContent = '请输入 4-8 位短信验证码'; return; }
    smsVerifyBtn.disabled = true;
    smsVerifyBtn.textContent = '登录中…';
    $('#dbSmsMsg').textContent = '';
    api('/doubao/api/login/sms/verify', {
      method:'POST',
      body: JSON.stringify({ nonce: dbSmsNonce, code: code }),
    })
      .then(function(r){
        stopDbSms();
        $('#dbPhone').value = '';
        $('#dbSmsCode').value = '';
        $('#dbLabel').value = '';
        $('#dbCookie').value = '';
        $('#dbAuto').checked = false;
        dbSmsNonce = '';
        $('#dbSmsStatus').textContent = '登录成功，已保存为「' + (r.label || '账号') + '」';
        if(r.account) addPendingAccount('doubao', r.account);
        toast('已添加：' + (r.label || '账号'));
        load('doubao');
        scheduleAddedReload('doubao');
        if(smsSendBtn){
          smsSendBtn.disabled = false;
          smsSendBtn.textContent = '发送验证码';
        }
      })
      .catch(function(e){
        const msg = String(e.message || e);
        $('#dbSmsMsg').textContent = msg;
        $('#dbSmsStatus').textContent = msg;
      })
      .then(function(){
        smsVerifyBtn.disabled = false;
        smsVerifyBtn.textContent = '验证码登录添加';
      });
  };
  btn.onclick = function(){
    const cookie = $('#dbCookie').value.trim();
    if(!cookie){ $('#dbAddMsg').textContent = '请先粘贴 Cookie'; return; }
    const doAdd = function(){
      btn.disabled = true; btn.textContent = '添加中…';
      $('#dbAddMsg').textContent = '';
      api('/doubao/api/add', { method:'POST', body: JSON.stringify({
        label: $('#dbLabel').value.trim(),
        kind: $('#dbKind').value,
        cookie: cookie,
        autoClaim: $('#dbAuto').checked,
      }) })
        .then(function(r){
          $('#dbLabel').value = '';
          $('#dbCookie').value = '';
          $('#dbAuto').checked = false;
          if(r.account) addPendingAccount('doubao', r.account);
          toast('已添加：' + ((r.account && r.account.label) || '账号'));
          scheduleAddedReload('doubao');
          return load('doubao');
        })
        .catch(function(e){ $('#dbAddMsg').textContent = String(e.message || e); })
        .then(function(){ btn.disabled = false; btn.textContent = '粘贴 Cookie 添加'; });
    };
    if($('#dbAuto').checked){
      uiConfirm('开启自动领取后，Worker 会在有可领取任务时直接提交签到请求。\\n若在开放窗口前提交可能返回 710010702 并消耗当天机会，确定添加并开启？', doAdd);
    } else {
      doAdd();
    }
  };

  const qrBtn = $('#dbQrAdd');
  if(qrBtn) qrBtn.onclick = function(){
    stopDbQr();
    stopDbSms();
    $('#dbSmsBox').hidden = true;
    $('#dbSmsMsg').textContent = '';
    const kind = $('#dbKind').value;
    const label = $('#dbLabel').value.trim();
    const autoClaim = $('#dbAuto').checked;
    const start = function(){
      qrBtn.disabled = true;
      qrBtn.textContent = '获取二维码…';
      $('#dbAddMsg').textContent = '';
      $('#dbQrBox').hidden = true;
      $('#dbQrStatus').textContent = '';
      api('/doubao/api/login/qr/start', {
        method:'POST',
        body: JSON.stringify({ kind: kind, label: label, autoClaim: autoClaim }),
      })
        .then(function(d){
          dbQrNonce = d.nonce;
          $('#dbQrImg').src = d.qrImage;
          $('#dbQrImg').hidden = false;
          $('#dbQrBox').hidden = false;
          $('#dbQrStatus').textContent = d.message || '请用手机「豆包」App 扫码并确认登录';
          qrBtn.disabled = false;
          qrBtn.textContent = '刷新二维码';
          const myGen = ++dbQrGen;
          let n = 0, inflight = false, errs = 0;
          dbQrTimer = setInterval(function(){
            if(myGen !== dbQrGen){ stopDbQr(); return; }
            if(document.hidden) return; // 后台标签页暂停轮询
            if(inflight) return;
            if(n++ > 200){
              stopDbQr();
              $('#dbQrStatus').textContent = '二维码等待超时，请点「刷新二维码」';
              return;
            }
            inflight = true;
            api('/doubao/api/login/qr/poll?nonce=' + encodeURIComponent(dbQrNonce)).then(function(r){
              if(myGen !== dbQrGen) return;
              errs = 0;
              if(r.status === 'ok'){
                stopDbQr();
                $('#dbQrImg').hidden = true;
                $('#dbLabel').value = '';
                $('#dbCookie').value = '';
                $('#dbAuto').checked = false;
                if(r.account) addPendingAccount('doubao', r.account);
                $('#dbAddMsg').textContent = '';
                $('#dbQrStatus').textContent = '登录成功，已保存为「' + (r.label || '账号') + '」';
                toast('已添加：' + (r.label || '账号'));
                load('doubao');
                scheduleAddedReload('doubao');
                qrBtn.textContent = '扫码登录添加账号（备选）';
              } else if(r.status === 'scanned'){
                $('#dbQrStatus').textContent = r.message || '已扫码，请在手机上确认登录';
              } else if(r.status === 'waiting'){
                $('#dbQrStatus').textContent = r.message || '请用手机「豆包」App 扫码并确认登录';
              } else if(r.status === 'expired' || r.status === 'canceled'){
                stopDbQr();
                $('#dbQrStatus').textContent = String(r.error || '二维码已失效，请刷新二维码');
                qrBtn.textContent = '刷新二维码';
              }
            }).catch(function(e){
              const msg = String(e.message || e);
              if(/过期|失效|取消|损坏/.test(msg) || ++errs >= 3){
                stopDbQr();
                $('#dbQrStatus').textContent = msg;
                qrBtn.textContent = '刷新二维码';
                qrBtn.disabled = false;
              }
            }).then(function(){ inflight = false; });
          }, 1500);
        })
        .catch(function(e){
          qrBtn.disabled = false;
          qrBtn.textContent = '扫码登录添加账号（备选）';
          $('#dbAddMsg').textContent = String(e.message || e);
        });
    };
    if(autoClaim){
      uiConfirm('开启自动领取后，Worker 会在有可领取任务时直接提交签到请求。\\n若在开放窗口前提交可能返回 710010702 并消耗当天机会，确定扫码登录并开启？', start);
    } else {
      start();
    }
  };
}
bindDoubaoAdd();

/* ---------------- 事件绑定 ---------------- */

$('#loginForm').onsubmit = function(e){
  e.preventDefault();
  if(!$('#loginbtn').disabled) login($('#pwd').value);
};
$('#logout').onclick = function(){ uiConfirm('退出登录？\\n\\n所有设备的登录状态会立即失效（本节点立即生效，其它边缘节点最多约 15 秒完成同步）。', function(){ logout(''); }); };
/* ---------------- 通用弹窗：确认 / 长文本输入 ---------------- */
let uiModalCleanup = null;
function uiModal(opts){
  if(uiModalCleanup){ try{ uiModalCleanup(); }catch(e){} }
  opts = opts || {};
  const mask = $('#uiModal');
  if(!mask) return;
  $('#uiModalTitle').textContent = opts.title || '提示';
  const textEl = $('#uiModalText');
  textEl.textContent = opts.text || '';
  textEl.style.display = opts.text ? '' : 'none';
  const inp = $('#uiModalInput');
  const withInput = !!opts.input;
  inp.style.display = withInput ? '' : 'none';
  inp.placeholder = opts.placeholder || '';
  inp.value = opts.value || '';
  const okBtn = $('#uiModalOk'), cancelBtn = $('#uiModalCancel'), closeBtn = $('#uiModalClose');
  okBtn.textContent = opts.okText || '确定';
  cancelBtn.textContent = opts.cancelText || '取消';
  $('#uiModalMsg').textContent = '';
  mask.hidden = false;
  function cleanup(){
    okBtn.removeEventListener('click', onOk);
    cancelBtn.removeEventListener('click', onCancel);
    closeBtn.removeEventListener('click', onCancel);
    mask.removeEventListener('click', onMask);
    document.removeEventListener('keydown', onKey);
    if(uiModalCleanup === cleanup) uiModalCleanup = null;
  }
  uiModalCleanup = cleanup;
  function close(){ mask.hidden = true; cleanup(); }
  function onMask(e){ if(e.target === mask) onCancel(); }
  function onOk(){
    const v = inp.value.trim();
    if(withInput && !v){ $('#uiModalMsg').textContent = '不能为空'; return; }
    close();
    if(opts.onOk) opts.onOk(withInput ? v : true);
  }
  function onCancel(){ close(); }
  function onKey(e){ if(e.key === 'Escape'){ e.preventDefault(); onCancel(); } }
  okBtn.addEventListener('click', onOk);
  cancelBtn.addEventListener('click', onCancel);
  closeBtn.addEventListener('click', onCancel);
  mask.addEventListener('click', onMask);
  document.addEventListener('keydown', onKey);
  setTimeout(function(){ (withInput ? inp : okBtn).focus(); }, 30);
}
function uiConfirm(text, onOk){
  uiModal({ title:'请确认', text:text, okText:'确定', onOk:function(){ onOk(); } });
}

/* ---------------- 通知设置 ---------------- */
function statusText(configured, onlyOnFailure){
  if(!configured) return '未配置';
  return '已配置' + (onlyOnFailure === false ? ' · 每次都发' : ' · 仅失败时发');
}

let nvReady = false;
function nvSetBusy(busy){
  ['nvSave','nvTest'].forEach(function(id){
    const b = document.getElementById(id);
    if(b) b.disabled = busy;
  });
}
function nvOpen(){
  $('#nvModal').hidden = false;
  $('#nvMsg').textContent = '加载配置…';
  nvReady = false;
  // 每次打开都重置「显示密钥」状态，避免上一次的明文输入框状态残留
  const showSecrets = $('#nvShowSecrets');
  if(showSecrets){
    showSecrets.checked = false;
    ['tgToken','qqSecret','bkKey','emailApiToken'].forEach(function(id){
      const el = $('#' + id);
      if(el) el.type = 'password';
    });
  }
  nvSetBusy(true);
  api('/api/notify').then(function(c){
    const tg = c.telegram || {}, qq = c.qq || {}, bk = c.bark || {}, em = c.email || {};
    $('#tgOn').checked = tg.enabled !== false;
    $('#tgChat').value = tg.chatId || '';
    $('#tgOnlyFail').checked = tg.onlyOnFailure === true;
    $('#tgToken').value = '';
    $('#tgToken').placeholder = tg.tokenSet ? tg.token : '123456:ABC-DEF...';

    $('#qqOn').checked = qq.enabled !== false;
    $('#qqAppId').value = qq.appId || '';
    $('#qqOpenid').value = qq.openid || '';
    $('#qqSandbox').checked = !!qq.sandbox;
    $('#qqOnlyFail').checked = qq.onlyOnFailure === true;
    if(window.renderHelperCmds) window.renderHelperCmds();
    $('#qqSecret').value = '';
    $('#qqSecret').placeholder = qq.secretSet ? qq.secret : 'AppSecret';

    $('#bkOn').checked = bk.enabled !== false;
    $('#bkServer').value = bk.server || '';
    $('#bkKey').value = '';
    $('#bkKey').placeholder = bk.keySet ? bk.key : '打开 Bark App 首页复制';
    $('#bkGroup').value = bk.group || '';
    $('#bkSound').value = bk.sound || '';
    $('#bkOnlyFail').checked = bk.onlyOnFailure !== false;
    $('#bkStatus').textContent = statusText(bk.keySet, bk.onlyOnFailure);

    $('#emailOn').checked = em.enabled !== false;
    $('#emailAccountId').value = em.accountId || '';
    $('#emailApiToken').value = '';
    $('#emailApiToken').placeholder = em.apiTokenSet ? em.apiToken : 'API Token';
    $('#emailFrom').value = em.from || '';
    $('#emailFromName').value = em.fromName || '';
    $('#emailTo').value = em.to || '';
    $('#emailOnlyFail').checked = em.onlyOnFailure !== false;
    $('#emailStatus').textContent = statusText(em.apiTokenSet && em.from && em.to, em.onlyOnFailure);

    if(c.fromEnv){ $('#nvMsg').textContent = '当前读的是环境变量，保存后会改存到 KV。'; }
    else { $('#nvMsg').textContent = ''; }
    nvReady = true;
    nvSetBusy(false);
  }).catch(function(e){
    nvSetBusy(false);
    $('#nvMsg').textContent = '配置加载失败：' + String(e.message || e) + '（重新打开本窗口可重试）';
  });
}

function nvPayload(){
  return {
    telegram: {
      enabled: $('#tgOn').checked,
      token: $('#tgToken').value.trim(),
      chatId: $('#tgChat').value.trim(),
      onlyOnFailure: $('#tgOnlyFail').checked,
    },
    qq: {
      enabled: $('#qqOn').checked,
      appId: $('#qqAppId').value.trim(),
      secret: $('#qqSecret').value.trim(),
      openid: $('#qqOpenid').value.trim(),
      sandbox: $('#qqSandbox').checked,
      onlyOnFailure: $('#qqOnlyFail').checked,
    },
    bark: {
      enabled: $('#bkOn').checked,
      server: $('#bkServer').value.trim(),
      key: $('#bkKey').value.trim(),
      group: $('#bkGroup').value.trim(),
      sound: $('#bkSound').value.trim(),
      onlyOnFailure: $('#bkOnlyFail').checked,
    },
    email: {
      enabled: $('#emailOn').checked,
      accountId: $('#emailAccountId').value.trim(),
      apiToken: $('#emailApiToken').value.trim(),
      from: $('#emailFrom').value.trim(),
      fromName: $('#emailFromName').value.trim(),
      to: $('#emailTo').value.trim(),
      onlyOnFailure: $('#emailOnlyFail').checked,
    },
  };
}

function nvSave(){
  if(!nvReady) return Promise.reject(new Error('通知配置还在加载，请稍后再试'));
  return api('/api/notify', { method:'POST', body: JSON.stringify(nvPayload()) });
}

/* 密钥输入框默认 password，勾选「显示密钥」时临时切回 text */
const nvShowSecrets = $('#nvShowSecrets');
if(nvShowSecrets) nvShowSecrets.onchange = function(){
  ['tgToken','qqSecret','bkKey','emailApiToken'].forEach(function(id){
    const el = $('#' + id);
    if(el) el.type = nvShowSecrets.checked ? 'text' : 'password';
  });
};

/* 打开详细设置：只打开弹窗，不静默改渠道开关；开关由用户显式勾选并保存。 */
function openDetailModal(id){
  document.getElementById(id).hidden = false;
}
function closeDetailModal(id){ document.getElementById(id).hidden = true; }

function bindDetailModal(prefix, statusElId, statusFn){
  const saveBtn = document.getElementById(prefix + 'ModalSave');
  const testBtn = document.getElementById(prefix + 'ModalTest');
  const msgEl = document.getElementById(prefix + 'ModalMsg');
  if(saveBtn) saveBtn.onclick = function(){
    msgEl.textContent = '保存中…';
    nvSave().then(function(r){
      msgEl.textContent = '已保存 · 当前渠道：' + (r.channels || []).join('、');
      const st = document.getElementById(statusElId);
      if(st) st.textContent = statusFn();
    }).catch(function(e){ msgEl.textContent = '保存失败：' + (e.message || e); });
  };
  if(testBtn) testBtn.onclick = function(){
    msgEl.textContent = '保存并发测试…';
    nvSave().then(function(){ return api('/api/notify/test?channel=' + encodeURIComponent(prefix), { method:'POST' }); })
      .then(function(r){
        if(r.skipped){ msgEl.textContent = '已跳过：这是「只在失败时发」在生效，测试消息本身带了一个失败示例，理论上不会跳过——如果看到这行请检查配置。'; }
        else if(r.errors && r.errors.length){ msgEl.textContent = '发送失败：' + r.errors.join('；'); }
        else { msgEl.textContent = '已发送测试，去对应渠道看一下（示例数据里带一个失败账号，用来验证失败场景）。'; }
      })
      .catch(function(e){ msgEl.textContent = '测试失败：' + (e.message || e); });
  };
}

$('#runAll').onclick = runAll;

/* 启停：全局按钮 + 平台按钮 + 搜索框 */
$('#enableAll').onclick = function(){ setAllPlatformsEnabled(true); };
$('#disableAll').onclick = function(){ setAllPlatformsEnabled(false); };
document.querySelectorAll('[data-enable-all]').forEach(function(b){
  b.onclick = function(){ setPlatformEnabled(b.dataset.enableAll, b.dataset.on === '1'); };
});
document.querySelectorAll('[data-search]').forEach(function(inp){
  const p = inp.dataset.search;
  inp.value = listSearch[p] || '';
  let timer = 0;
  inp.oninput = function(){
    clearTimeout(timer);
    timer = setTimeout(function(){
      listSearch[p] = inp.value;
      listPage[p] = 1;
      if(state.data[p]) renderPlatform(p, state.data[p]);
    }, 120);
  };
});

/* 账号备份：加密导出 / 导入 */
/* ================================================================
   7. 备份与恢复、主密钥迁移、登录设备管理、跨天自动刷新
   ================================================================ */
function backupPassphrase(){
  return String($('#backupPass').value || '');
}
function backupMessage(text){
  const el = document.getElementById('backupMsg');
  if(el) el.textContent = text;
}
/** 导出要求：至少 12 位且包含两类字符（与后端 backupPassphraseOk 一致） */
function backupPassStrong(pass){
  return pass.length >= 12 && pass.length <= 128
    && [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(function(re){ return re.test(pass); }).length >= 2;
}
$('#backupOpen').onclick = function(){
  $('#backupModal').hidden = false;
  $('#backupPass').value = '';
  $('#backupPass').type = 'password';
  $('#backupFile').value = '';
  backupMessage('');
};
$('#backupGen').onclick = function(){
  // 24 位随机口令：不用 Math.random，避免可预测
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const buf = new Uint8Array(24);
  crypto.getRandomValues(buf);
  let out = '';
  for(let i = 0; i < buf.length; i++) out += alphabet[buf[i] % alphabet.length];
  const input = $('#backupPass');
  input.value = out;
  input.type = 'text';
  backupMessage('已生成 24 位随机口令，请先复制保存再导出');
};
$('#backupClose').onclick = function(){ $('#backupModal').hidden = true; };
$('#backupModal').addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });
$('#backupExport').onclick = function(){
  const pass = backupPassphrase();
  if(!backupPassStrong(pass)){ backupMessage('备份口令至少 12 个字符，且要包含两类字符（字母 / 数字 / 符号）'); return; }
  const btn = this;
  btn.disabled = true;
  backupMessage('导出中…');
  api('/api/accounts/export', { method:'POST', body: JSON.stringify({ passphrase: pass }), timeout:120000 })
    .then(function(envelope){
      const blob = new Blob([JSON.stringify(envelope)], { type:'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'signin-backup-' + todayStr() + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1000);
      const total = Object.keys(envelope.counts || {}).reduce(function(s, k){ return s + (envelope.counts[k] || 0); }, 0);
      backupMessage('已导出 ' + total + ' 个账号（口令加密）');
    })
    .catch(function(e){ backupMessage('导出失败：' + String(e.message || e)); })
    .then(function(){ btn.disabled = false; });
};
/* 导入分两步：先只读预览（新增 / 覆盖 / 跳过），用户确认后再分批写入。
   一次调用只处理一批账号，前端按 next 游标循环，避免单次调用超过 KV 操作数上限或触发 1102。 */
function importTotals(platforms){
  const t = { imported:0, created:0, overwritten:0, skipped:0, failed:0, restored:0, busy:0 };
  Object.keys(platforms || {}).forEach(function(k){
    const st = platforms[k] || {};
    Object.keys(t).forEach(function(key){ t[key] += Number(st[key] || 0); });
  });
  return t;
}
function importLoop(pass, payload, offset, acc, dryRun, opts, importId){
  const flags = opts || {};
  const body = importId && !dryRun
    ? { importId: importId, offset: offset, dryRun: false, overwriteMeta: !!flags.overwriteMeta, allowRestoreDeleted: !!flags.allowRestoreDeleted }
    : { passphrase: pass, payload: payload, offset: offset, dryRun: !!dryRun, overwriteMeta: !!flags.overwriteMeta, allowRestoreDeleted: !!flags.allowRestoreDeleted };
  return api('/api/accounts/import', { method:'POST', body: JSON.stringify(body), timeout:120000 })
    .then(function(r){
      const t = importTotals(r.platforms);
      Object.keys(t).forEach(function(k){ acc[k] += t[k]; });
      const done = r.next != null ? r.next : (offset + (Number(r.processed) || 0));
      if(r.total) backupMessage((dryRun ? '正在核对…' : '导入中…') + '（已处理 ' + Math.min(done, r.total) + ' / ' + r.total + '）');
      if(r.next != null){
        if(Number(r.next) <= Number(offset)) throw new Error('导入游标异常，已中止防止死循环');
        return importLoop(pass, payload, r.next, acc, dryRun, flags, r.importId || importId);
      }
      return acc;
    }, function(e){
      if(!dryRun && acc.imported > 0){
        const err = new Error('已成功导入 ' + acc.imported + ' 个，后续批次失败：' + String(e.message || e));
        throw err;
      }
      throw e;
    });
}
$('#backupImport').onclick = function(){
  const pass = backupPassphrase();
  if(!pass){ backupMessage('请输入备份口令'); return; }
  const file = $('#backupFile').files && $('#backupFile').files[0];
  if(!file){ backupMessage('请先选择备份文件'); return; }
  if(file.size > 10 * 1024 * 1024){ backupMessage('备份文件过大（上限 10MB）'); return; }
  const btn = this;
  btn.disabled = true;
  backupMessage('读取备份文件…');
  let payload;
  file.text()
    .then(function(text){
      try { payload = JSON.parse(text); } catch(e){ throw new Error('文件不是有效 JSON'); }
      backupMessage('正在核对导入内容…');
      return importLoop(pass, payload, 0, { imported:0, created:0, overwritten:0, skipped:0, failed:0 }, true);
    })
    .then(function(preview){
      if(!preview.created && !preview.overwritten){
        backupMessage('没有可导入的账号（新增 0 / 覆盖 0 / 跳过 ' + preview.skipped + ' / 失败 ' + preview.failed + '）');
        btn.disabled = false;
        return;
      }
      btn.disabled = false;
      uiConfirm('将新增 ' + preview.created + ' 个、覆盖 ' + preview.overwritten + ' 个、跳过 ' + preview.skipped + ' 个、失败 ' + preview.failed + ' 个账号。\\n覆盖会把备份里的旧令牌写回当前部署（旧令牌可能已被轮换失效），确定继续？', function(){
        btn.disabled = true;
        backupMessage('导入中…');
        const acc = { imported:0, created:0, overwritten:0, skipped:0, failed:0 };
        importLoop(pass, payload, 0, acc, false)
          .then(function(done){
            backupMessage('已导入 ' + done.imported + ' 个账号（跳过 ' + done.skipped + '，失败 ' + done.failed + '）');
            return loadAll();
          })
          .catch(function(e){
            const partial = acc.imported ? '（前序批次已写入 ' + acc.imported + ' 个）' : '';
            backupMessage('导入失败' + partial + '：' + String(e.message || e));
            if(acc.imported) loadAll();
          })
          .then(function(){ btn.disabled = false; });
      });
    })
    .catch(function(e){ backupMessage('导入失败：' + String(e.message || e)); btn.disabled = false; });
};

/* 主密钥迁移：先 dryRun 预览数量，确认后再真正写回 */
function rekeyStats(r){
  const n = { migrated: Number((r.notify || {}).migrated || 0), busy: Number((r.notify || {}).busy || 0), failed: Number((r.notify || {}).failed || 0) };
  Object.keys(r.platforms || {}).forEach(function(k){
    const st = r.platforms[k] || {};
    n.migrated += Number(st.migrated || 0);
    n.busy += Number(st.busy || 0);
    n.failed += Number(st.failed || 0);
  });
  return n;
}
$('#rekeyBtn').onclick = function(){
  const btn = this;
  btn.disabled = true;
  backupMessage('正在预览迁移范围…');
  api('/api/maintenance/rekey', { method:'POST', body: JSON.stringify({ confirm:'REKEY', dryRun:true }), timeout:120000 })
    .then(function(r){
      const st = rekeyStats(r);
      btn.disabled = false;
      if(!st.migrated){
        if(st.failed > 0 || st.busy > 0){
          backupMessage('预览发现 ' + st.busy + ' 条繁忙、' + st.failed + ' 条读取失败，请勿删除 MASTER_KEY_OLD，请检查错误后重试');
        } else {
          backupMessage('没有需要迁移的账号（全部已是新密钥）');
        }
        return;
      }
      uiConfirm('将把 ' + st.migrated + ' 条记录从旧密钥迁移到新密钥。\\n仅在全部成功（无繁忙/失败）后再删除 MASTER_KEY_OLD。确定继续？', function(){
        btn.disabled = true;
        backupMessage('迁移中…');
        api('/api/maintenance/rekey', { method:'POST', body: JSON.stringify({ confirm:'REKEY', dryRun:false }), timeout:120000 })
          .then(function(r2){
            const st2 = rekeyStats(r2);
            const errs = Array.isArray(r2.errors) ? r2.errors : [];
            if(st2.busy > 0 || st2.failed > 0 || errs.length > 0){
              const tail = errs.length ? '（首条错误：' + String(errs[0].error || errs[0]).slice(0, 80) + '）' : '';
              backupMessage('已迁移 ' + st2.migrated + ' 条，但仍有 ' + st2.busy + ' 条繁忙、' + st2.failed + ' 条失败，请勿删除 MASTER_KEY_OLD，稍后重试' + tail);
            } else {
              backupMessage('已迁移 ' + st2.migrated + ' 条记录到新密钥，现在可以删除 MASTER_KEY_OLD');
            }
            return loadAll();
          })
          .catch(function(e){ backupMessage('迁移失败：' + String(e.message || e)); })
          .then(function(){ btn.disabled = false; });
      });
    })
    .catch(function(e){ backupMessage('预览失败：' + String(e.message || e)); btn.disabled = false; });
};

/* 登录设备管理：列出活跃会话，可单独踢掉某个设备 */
function sessionsMessage(t){
  const el = document.getElementById('sessionsMsg');
  if(el) el.textContent = t;
}
function renderSessions(sessions){
  const box = document.getElementById('sessionsList');
  if(!box) return;
  if(!sessions || !sessions.length){ box.innerHTML = '<p class="nv-tip">没有其它登录设备</p>'; return; }
  box.innerHTML = sessions.map(function(s){
    const at = s.iat ? new Date(s.iat + 8*3600e3).toISOString().replace('T',' ').slice(0,16) : '—';
    const ua = String(s.ua || '').slice(0, 60) || '未知设备';
    return '<div class="nv-row">'
      + '<span>' + esc(ua) + (s.current ? ' <b class="cur-tag">当前</b>' : '') + '<br><small class="hint hint-m0">' + at + ' 登录</small></span>'
      + (s.current ? '<button type="button" disabled>本机</button>'
                  : '<button type="button" data-kick="' + esc(s.sid) + '">踢掉</button>')
      + '</div>';
  }).join('');
}
function loadSessions(){
  sessionsMessage('加载中…');
  return api('/api/sessions')
    .then(function(r){ renderSessions(r.sessions); sessionsMessage(''); })
    .catch(function(e){ sessionsMessage('加载失败：' + String(e.message || e)); });
}
$('#sessionsOpen').onclick = function(){
  $('#sessionsModal').hidden = false;
  loadSessions();
};
$('#sessionsClose').onclick = function(){ $('#sessionsModal').hidden = true; };
$('#sessionsRefresh').onclick = function(){ loadSessions(); };
$('#sessionsModal').addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });
document.getElementById('sessionsList').addEventListener('click', function(ev){
  const btn = ev.target.closest && ev.target.closest('[data-kick]');
  if(!btn) return;
  const sid = btn.dataset.kick;
  uiConfirm('踢掉该设备？\\n\\n该设备会立即失效，其它边缘节点最多约 15 秒完成同步，之后需要重新输入密码。', function(){
    btn.disabled = true;
    api('/api/sessions/revoke', { method:'POST', body: JSON.stringify({ sid: sid }) })
      .then(function(){ sessionsMessage('已踢掉该设备'); return loadSessions(); })
      .catch(function(e){ sessionsMessage('踢掉失败：' + String(e.message || e)); btn.disabled = false; });
  });
});

document.querySelectorAll('[data-run]').forEach(function(b){
  b.onclick = function(){
    const p = b.dataset.run;
    if(p === 'doubao'){
      const accts = (state.data.doubao && state.data.doubao.accounts) || [];
      const n = accts.filter(function(a){ return a.autoClaim; }).length;
      if(n){
        uiConfirm('有 ' + n + ' 个豆包账号开启了自动领取，会直接提交签到请求。\\n若在开放窗口前提交可能返回 710010702 并消耗当天机会，确定继续？', function(){
          runPlatform(p, false);
        });
        return;
      }
    }
    runPlatform(p, false);
  };
});
document.querySelectorAll('[data-run-force]').forEach(function(b){
  b.onclick = function(){
    uiConfirm('强制重签会忽略「今日已签」，对全部账号重新提交一次。确定继续？', function(){
      runPlatform(b.dataset.runForce, true);
    });
  };
});
document.querySelectorAll('[data-refresh]').forEach(function(b){
  b.onclick = function(){ load(b.dataset.refresh); };
});

/* 页面挂着过夜也能自动翻篇：只在日期真的变了才重新拉列表 */
let dayMark = bjToday();
setInterval(function(){
  const d = bjToday();
  if(d !== dayMark){ dayMark = d; if(state.tok) loadAll(); }
}, 60000);

// 页面加载时用 HttpOnly Cookie 检查登录态；没有有效会话就停在登录页
fetch('/api/session', { credentials: 'same-origin' }).then(function(res){
  if(!res.ok) return;
  return res.json().then(function(d){
    if(!d.ok) return;
    state.tok = 'cookie';
    $('#loginView').hidden = true;
    $('#mainView').hidden = false;
    setSkipVisible(true);
    loadAll();
  });
}).catch(function(){});
// 旧版本可能把 ADMIN_TOKEN 存在这里，升级后清掉
// 旧版用 localStorage 持久保存（关掉标签页也不会消失），只删 sessionStorage 会漏掉它，
// 任何同源脚本仍能读到历史密码；两处都清（审计基础弱点 X-9e7bcc34ad）。
try{ sessionStorage.removeItem('signin-admin-pwd'); }catch(e){}
try{ localStorage.removeItem('signin-admin-pwd'); }catch(e){}
`,
`
/* ================================================================
   8. 辅助脚本下载、右键菜单、弹窗键盘模型与响应式细节
   ================================================================ */
/* 通知弹窗的绑定放这里：它必须等上面的弹窗 DOM 解析完 */
(function(){
  let helperOs = (function(){
    const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    return /mac|linux/i.test(p) ? 'mac' : 'win';
  })();

  let helperSha = '';
  window.renderHelperCmds = function(){
    const el = document.getElementById('qqHelperCmd');
    const run = document.getElementById('qqHelperRun');
    if(el) el.textContent = (helperOs === 'mac' ? 'curl' : 'curl.exe') + ' -O ' + location.origin + '/qq/openid-helper.mjs';
    if(run) run.textContent = 'node openid-helper.mjs <AppID>';
    const sha = document.getElementById('qqHelperSha');
    if(sha){
      sha.textContent = helperOs === 'mac'
        ? 'shasum -a 256 openid-helper.mjs'
        : 'certutil -hashfile openid-helper.mjs SHA256';
    }
    const shaNote = document.getElementById('qqHelperShaNote');
    if(shaNote){
      shaNote.innerHTML = helperSha
        ? '下载后先校验完整性，输出应与下面一致：<code>' + esc(helperSha) + '</code>'
        : '下载后建议校验脚本完整性（SHA-256）。';
    }
    const box = document.getElementById('qqHelperOs');
    if(box) box.querySelectorAll('button').forEach(function(b){
      b.classList.toggle('on', b.dataset.os === helperOs);
    });
    const note = document.getElementById('qqHelperNote');
    if(note){
      note.innerHTML = helperOs === 'mac'
        ? '两条<b>依次执行</b>即可（macOS / Linux 上也可以直接用 <code>&amp;&amp;</code> 连起来）。第二条里的 AppID 换成上面填的值，运行后按提示输入 AppSecret（输入不回显），不要把 AppSecret 写在命令行，跑起来后 60 秒内给机器人发条私聊。'
        : '两条<b>分开执行</b>（PowerShell 5 不认 <code>&amp;&amp;</code>）。第二条里的 AppID 换成上面填的值，运行后按提示输入 AppSecret（输入不回显），不要把 AppSecret 写在命令行，跑起来后 60 秒内给机器人发条私聊。';
    }
  };

  const osBox = document.getElementById('qqHelperOs');
  if(osBox) osBox.querySelectorAll('button').forEach(function(b){
    b.onclick = function(){ helperOs = b.dataset.os; window.renderHelperCmds(); };
  });

  // 脚本摘要：下载后可以让用户自己比对，避免拿到被篡改的版本
  fetch('/qq/openid-helper.mjs.sha256').then(function(r){ return r.ok ? r.text() : ''; })
    .then(function(t){ helperSha = String(t || '').trim(); window.renderHelperCmds(); })
    .catch(function(){ /* 拿不到摘要不影响使用 */ });

  const open = document.getElementById('notifyOpen');
  if(open) open.onclick = nvOpen;

  const close = document.getElementById('nvClose');
  if(close) close.onclick = function(){ document.getElementById('nvModal').hidden = true; };

  const mask = document.getElementById('nvModal');
  if(mask) mask.addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });

  const infoClose = document.getElementById('infoClose');
  if(infoClose) infoClose.onclick = function(){ document.getElementById('infoModal').hidden = true; };
  const infoMask = document.getElementById('infoModal');
  if(infoMask) infoMask.addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });

  const barkDetailBtn = document.getElementById('barkDetailBtn');
  if(barkDetailBtn) barkDetailBtn.onclick = function(){ openDetailModal('barkModal'); };
  const barkModalClose = document.getElementById('barkModalClose');
  if(barkModalClose) barkModalClose.onclick = function(){ closeDetailModal('barkModal'); };
  const barkMask = document.getElementById('barkModal');
  if(barkMask) barkMask.addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });
  bindDetailModal('bark', 'bkStatus', function(){
    const ok = !!$('#bkKey').value.trim() || $('#bkKey').placeholder === '已配置';
    return statusText(ok, $('#bkOnlyFail').checked);
  });

  const emailDetailBtn = document.getElementById('emailDetailBtn');
  if(emailDetailBtn) emailDetailBtn.onclick = function(){ openDetailModal('emailModal'); };
  const emailModalClose = document.getElementById('emailModalClose');
  if(emailModalClose) emailModalClose.onclick = function(){ closeDetailModal('emailModal'); };
  const emailMask = document.getElementById('emailModal');
  if(emailMask) emailMask.addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });
  bindDetailModal('email', 'emailStatus', function(){
    const ok = ($('#emailApiToken').value.trim() || $('#emailApiToken').placeholder === '已配置')
      && $('#emailFrom').value.trim() && $('#emailTo').value.trim();
    return statusText(!!ok, $('#emailOnlyFail').checked);
  });

  document.querySelectorAll('.nv-copy[data-copy]').forEach(function(b){
    b.onclick = function(){
      const el = document.getElementById(b.dataset.copy);
      if(!el) return;
      const txt = el.value || el.textContent || '';
      const done = function(){ b.textContent = '已复制'; setTimeout(function(){ b.textContent = '复制'; }, 1400); };
      copyText(txt).then(done, function(){ b.textContent = '复制失败'; setTimeout(function(){ b.textContent = '复制'; }, 1400); });
    };
  });

  const saveBtn = document.getElementById('nvSave');
  if(saveBtn) saveBtn.onclick = function(){
    saveBtn.disabled = true;
    document.getElementById('nvMsg').textContent = '保存中…';
    nvSave().then(function(d){
      document.getElementById('nvMsg').textContent = d.channels && d.channels.length
        ? '已保存，启用：' + d.channels.join(' / ')
        : '已保存，但还没有填完整启用的渠道';
    }).catch(function(e){
      document.getElementById('nvMsg').textContent = '保存失败：' + String(e.message || e);
    }).then(function(){ saveBtn.disabled = false; });
  };

  const testBtn = document.getElementById('nvTest');
  if(testBtn) testBtn.onclick = function(){
    testBtn.disabled = true;
    document.getElementById('nvMsg').textContent = '发送中…';
    nvSave()
      .then(function(){ return api('/api/notify/test', { method:'POST', body:'{}' }); })
      .then(function(d){
        if(d.errors && d.errors.length){
          document.getElementById('nvMsg').textContent = '部分失败：' + d.errors.join('；');
        } else if(d.channels && d.channels.length){
          document.getElementById('nvMsg').textContent = '已发送到 ' + d.channels.join(' / ');
        } else if(d.skipped && d.skipped.length){
          document.getElementById('nvMsg').textContent = '已跳过：' + d.skipped.join(' / ');
        } else {
          document.getElementById('nvMsg').textContent = '没有已启用的通知渠道';
        }
      })
      .catch(function(e){
        document.getElementById('nvMsg').textContent = '发送失败：' + String(e.message || e);
      })
      .then(function(){ testBtn.disabled = false; });
  };

  /* 设备身份弹窗：账号自带优先，没配过才回落地区默认（控制台 KV → 环境变量） */
  let qdMachineAccount = null;   // null = 配地区默认身份；否则是账号 id

  function qdMachineAccountOf(){
    const d = state.data.qoder;
    if(!qdMachineAccount || !d) return null;
    return (d.accounts || []).find(function(a){ return a.id === qdMachineAccount; }) || null;
  }
  function qdMachineState(){
    const d = state.data.qoder, reg = document.getElementById('qdMachineRegion').value;
    const el = document.getElementById('qdMachineState');
    const a = qdMachineAccountOf();
    if(a){
      const m = a.machine || {};
      el.textContent = !m.configured ? '这个账号还没有设备身份'
        : (m.own ? '这个账号已有自己的设备身份'
          : '这个账号正在共用本地区默认身份（来源：' + (m.source === 'kv' ? '控制台' : '环境变量') + '）');
      return;
    }
    const m = d && d.machine && d.machine[reg];
    el.textContent = !m ? '当前状态未知'
      : (m.configured ? '本地区默认身份已配置（来源：' + (m.source === 'kv' ? '控制台' : '环境变量') + '）' : '本地区默认身份未配置');
  }
  function openMachineModal(accountId){
    qdMachineAccount = accountId || null;
    const d = state.data.qoder;
    const a = qdMachineAccountOf();
    const regSel = document.getElementById('qdMachineRegion');
    let reg = 'intl';
    if(a) reg = a.region;
    else if(d && d.accounts.length && !d.accounts.some(function(x){ return x.region === 'intl'; })) reg = 'cn';
    regSel.value = reg;
    regSel.disabled = !!a;
    document.getElementById('qdMachineTitle').textContent = a
      ? '设备身份 · ' + a.label
      : '设备身份 · Qoder（地区默认）';
    ['Token','Type','Code','Id'].forEach(function(k){
      document.getElementById('qdMachine' + k).value = '';
    });
    document.getElementById('qdMachineMsg').textContent = '';
    qdMachineState();
    document.getElementById('qdMachineModal').hidden = false;
  }
  window.openMachineModal = openMachineModal;

  const qdMachineBtn = document.getElementById('qoderMachine');
  if(qdMachineBtn) qdMachineBtn.onclick = function(){ openMachineModal(null); };
  const qdMachineMask = document.getElementById('qdMachineModal');
  if(qdMachineMask){
    let qdDownOnMask = false;
    qdMachineMask.addEventListener('mousedown', function(ev){ qdDownOnMask = ev.target === this; });
    qdMachineMask.addEventListener('click', function(ev){ if(qdDownOnMask && ev.target === this) this.hidden = true; qdDownOnMask = false; });
  }
  const qdMachineClose = document.getElementById('qdMachineClose');
  if(qdMachineClose) qdMachineClose.onclick = function(){
    document.getElementById('qdMachineModal').hidden = true;
  };
  const qdMachineRegion = document.getElementById('qdMachineRegion');
  if(qdMachineRegion) qdMachineRegion.onchange = qdMachineState;

  const qdMachineSave = document.getElementById('qdMachineSave');
  if(qdMachineSave) qdMachineSave.onclick = function(){
    const body = {
      region: document.getElementById('qdMachineRegion').value,
      token: document.getElementById('qdMachineToken').value.trim(),
      type: document.getElementById('qdMachineType').value.trim(),
      code: document.getElementById('qdMachineCode').value.trim(),
      id: document.getElementById('qdMachineId').value.trim(),
    };
    if(qdMachineAccount) body.accountId = qdMachineAccount;
    if(!body.token || !body.type){
      document.getElementById('qdMachineMsg').textContent = 'Token 与 Type 必须同时填写';
      return;
    }
    qdMachineSave.disabled = true;
    document.getElementById('qdMachineMsg').textContent = '保存中…';
    api('/qoder/api/machine', { method:'POST', body: JSON.stringify(body) })
      .then(function(){ return load('qoder'); })
      .then(function(){
        ['Token','Type','Code','Id'].forEach(function(k){
          document.getElementById('qdMachine' + k).value = '';
        });
        qdMachineState();
        document.getElementById('qdMachineMsg').textContent = '已保存';
        toast('设备身份已保存');
      })
      .catch(function(e){
        document.getElementById('qdMachineMsg').textContent = '保存失败：' + String(e.message || e);
      })
      .then(function(){ qdMachineSave.disabled = false; });
  };

  const qdMachineClear = document.getElementById('qdMachineClear');
  if(qdMachineClear) qdMachineClear.onclick = function(){
    const body = { region: document.getElementById('qdMachineRegion').value };
    if(qdMachineAccount) body.accountId = qdMachineAccount;
    const a = qdMachineAccountOf();
    uiConfirm(a ? '清除「' + a.label + '」自己的设备身份，回落到本地区默认身份？' : '清除控制台保存的设备身份，回落到环境变量？', function(){
      qdMachineClear.disabled = true;
      if(qdMachineSave) qdMachineSave.disabled = true;
      api('/qoder/api/machine/clear', { method:'POST', body: JSON.stringify(body) })
        .then(function(){ return load('qoder'); })
        .then(function(){ qdMachineState(); toast('已清除'); })
        .catch(function(e){
          document.getElementById('qdMachineMsg').textContent = '清除失败：' + String(e.message || e);
        })
        .then(function(){
          qdMachineClear.disabled = false;
          if(qdMachineSave) qdMachineSave.disabled = false;
        });
    });
  };
})();
`,
`
(function(){
  const menu = document.getElementById('ctxMenu');
  let ctxTarget = null;

  let ctxTimer = 0;
  let returnFocusEl = null;
  function hideCtx(ev, restoreFocus){
    // 事件已委托到 document：点「⋯」时先让它打开菜单，不要被同一次点击立刻关掉
    if(ev && ev.target && ev.target.closest && ev.target.closest('[data-more]')) return;
    if(menu.hidden && !menu.classList.contains('show')) return;
    menu.classList.remove('show');
    clearTimeout(ctxTimer);
    ctxTimer = setTimeout(function(){ menu.hidden = true; }, 130);
    if(restoreFocus && returnFocusEl && returnFocusEl.focus && document.contains(returnFocusEl)){
      try { returnFocusEl.focus(); } catch(e){}
    }
  }

  function openMenu(tr, x, y, opener){
    returnFocusEl = opener || (document.activeElement && document.activeElement !== document.body && document.activeElement !== document.documentElement
      ? document.activeElement
      : (tr.querySelector('[data-more]') || tr.querySelector('.lab') || null));
    const opsBtn = tr.querySelector('[data-one]');
    const infoBtn = tr.querySelector('[data-info]');
    const renameBtn = tr.querySelector('[data-rename]');
    const modeBtn = tr.querySelector('[data-mode]');
    if(!opsBtn) return;

    // 行内已不放删除按钮，删除目标与 data-one 共用平台/ID
    const oneParts = opsBtn.dataset.one.split('|');
    ctxTarget = {
      platform: null, id: null, label: null,
      oneParts: oneParts,
      delParts: [oneParts[0], oneParts[1]],
      infoParts: infoBtn ? infoBtn.dataset.info.split('|') : null,
      renameEl: renameBtn || null,
      modeBtn: modeBtn || null,
    };
    const autoEl = document.getElementById('ctxAuto');
    if(autoEl){
      if(modeBtn){
        autoEl.hidden = false;
        document.getElementById('ctxAutoText').textContent = modeBtn.dataset.on === '1' ? '关闭自动领取' : '开启自动领取';
      } else {
        autoEl.hidden = true;
      }
    }
    if(ctxTarget.oneParts) ctxTarget.platform = ctxTarget.oneParts[0];
    if(ctxTarget.oneParts) ctxTarget.id = ctxTarget.oneParts[1];
    const labEl = tr.querySelector('.lab');
    ctxTarget.label = labEl ? labEl.textContent : '';

    document.getElementById('ctxLabel').textContent = ctxTarget.label || '账号操作';
    clearTimeout(ctxTimer);
    openScrollY = window.scrollY || 0;
    menu.hidden = false;
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    const ww = window.innerWidth, wh = window.innerHeight;
    if(x + mw > ww - 8) x = ww - mw - 8;
    if(y + mh > wh - 8) y = wh - mh - 8;
    menu.style.left = Math.max(8, x) + 'px';
    menu.style.top = Math.max(8, y) + 'px';
    requestAnimationFrame(function(){
      menu.classList.add('show');
      const first = menu.querySelector('.ctx-item');
      if(first) first.focus();
    });
  }

  document.addEventListener('contextmenu', function(e){
    const tr = e.target.closest('.list tbody tr');
    if(!tr) return;
    e.preventDefault();
    openMenu(tr, e.clientX, e.clientY, document.activeElement);
  });

  // 触屏/键盘入口：每行的「⋯」按钮打开同一个菜单
  window.openRowMenu = function(btn){
    const tr = btn.closest('tr');
    if(!tr) return;
    const r = btn.getBoundingClientRect();
    openMenu(tr, r.left, r.bottom, btn);
  };

  // 菜单键盘模型：上下/Home/End 在可见项间移动，Esc 关闭并把焦点还给触发元素
  menu.addEventListener('keydown', function(e){
    if(menu.hidden) return;
    const items = Array.prototype.filter.call(menu.querySelectorAll('.ctx-item'), function(b){ return !b.hidden && !b.disabled; });
    if(!items.length) return;
    const i = items.indexOf(document.activeElement);
    if(e.key === 'ArrowDown'){ e.preventDefault(); items[(i + 1 + items.length) % items.length].focus(); }
    else if(e.key === 'ArrowUp'){ e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if(e.key === 'Home'){ e.preventDefault(); items[0].focus(); }
    else if(e.key === 'End'){ e.preventDefault(); items[items.length - 1].focus(); }
    else if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); hideCtx(null, true); }
  });

  let openScrollY = 0;
  function onMenuScroll(ev){
    if(menu.hidden) return;
    if(ev && ev.target && menu.contains && menu.contains(ev.target)) return;
    if(Math.abs((window.scrollY || 0) - openScrollY) < 16) return;
    hideCtx(ev);
  }
  document.addEventListener('click', hideCtx);
  document.addEventListener('scroll', onMenuScroll, true);
  window.addEventListener('resize', hideCtx);
  document.addEventListener('keydown', function(e){
    if(e.key === 'Escape' && !menu.hidden){
      e.preventDefault();
      hideCtx(null, true);
    }
  });

  document.getElementById('ctxSign').onclick = function(){
    if(!ctxTarget || !ctxTarget.oneParts) return;
    const b = document.querySelector('[data-one="' + ctxTarget.oneParts.join('|') + '"]');
    if(!b) return;
    if(b.disabled){
      const p = ctxTarget.oneParts[0], id = ctxTarget.oneParts[1];
      const a = ((state.data[p] && state.data[p].accounts) || []).find(function(x){ return x.id === id; });
      toast(a && a.enabled === false ? '账号已停用，请先在列表里启用' : '今日已签，需要再提交请用「重签」');
      return;
    }
    b.click();
  };
  document.getElementById('ctxResign').onclick = function(){
    if(!ctxTarget || !ctxTarget.oneParts) return;
    const parts = [ctxTarget.oneParts[0], ctxTarget.oneParts[1], '1'];
    const b = document.querySelector('[data-one="' + parts.join('|') + '"]');
    if(b) b.click();
  };
  document.getElementById('ctxAuto').onclick = function(){
    if(!ctxTarget || !ctxTarget.modeBtn) return;
    hideCtx();
    ctxTarget.modeBtn.click();
  };
  document.getElementById('ctxInfo').onclick = function(){
    if(!ctxTarget || !ctxTarget.infoParts) return;
    showAccountInfo(ctxTarget.infoParts[0], ctxTarget.infoParts[1]);
  };
  document.getElementById('ctxRename').onclick = function(){
    if(!ctxTarget || !ctxTarget.renameEl) return;
    startRename(ctxTarget.renameEl);
  };
  document.getElementById('ctxCopy').onclick = function(){
    if(!ctxTarget) return;
    const txt = ctxTarget.label || ctxTarget.id || '';
    // copyText 内部已处理「剪贴板 API 不可用 / 被拒 → execCommand 降级」两层，这里不要再手写降级分支
    copyText(txt).then(function(){ toast('已复制：' + txt); }, function(){ toast('复制失败'); });
  };
  document.getElementById('ctxDelete').onclick = function(){
    if(!ctxTarget || !ctxTarget.delParts) return;
    const p = ctxTarget.delParts[0], id = ctxTarget.delParts[1];
    if(!p || !id) return;
    hideCtx();
    uiConfirm('删除这个账号？删除后不可恢复。', function(){
      api(API_URL.remove[p], { method:'POST', body: JSON.stringify({ id:id }) })
        .then(function(){ forgetAccountLocal(p, id); statsAt = 0; return load(p); })
        .catch(function(e){ showErr(p, e); });
    });
  };
})();

/* 应用外壳：侧边栏折叠、移动端抽屉、更多弹层、全局搜索 */
(function(){
  const app = document.getElementById('app');
  if(!app) return;
  const KEY = 'signin-sidebar';
  const mq = window.matchMedia ? window.matchMedia('(min-width:901px)') : null;
  let mode = '';
  try { mode = String(localStorage.getItem(KEY) || ''); } catch(e){}
  if(mode !== 'icon' && mode !== 'expanded'){
    mode = (mq && !mq.matches) ? 'expanded' : (window.innerWidth < 1360 ? 'icon' : 'expanded');
  }
  app.setAttribute('data-sidebar', mode);

  const collapseBtn = document.getElementById('sidebarCollapse');
  function syncCollapse(){
    const icon = app.getAttribute('data-sidebar') === 'icon';
    if(!collapseBtn) return;
    const label = icon ? '展开侧边栏' : '收起侧边栏';
    collapseBtn.setAttribute('aria-expanded', String(!icon));
    collapseBtn.title = label;
    collapseBtn.setAttribute('aria-label', label);
    collapseBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="'
      + (icon ? 'M9 18l6-6-6-6' : 'M15 18l-6-6 6-6') + '"/></svg>';
  }
  syncCollapse();
  if(collapseBtn) collapseBtn.onclick = function(){
    const next = app.getAttribute('data-sidebar') === 'icon' ? 'expanded' : 'icon';
    app.setAttribute('data-sidebar', next);
    try { localStorage.setItem(KEY, next); } catch(e){}
    syncCollapse();
  };

  const backdrop = document.getElementById('sidebarBackdrop');
  const drawerBtn = document.getElementById('sidebarToggle');
  let navReturnFocus = null;
  function setMainInert(on){
    const body = app.querySelector('.app-body');
    const bottom = document.querySelector('.bottom-nav');
    [body, bottom].forEach(function(el){
      if(!el) return;
      el.inert = on;
      if(on) el.setAttribute('inert', ''); else el.removeAttribute('inert');
    });
  }
  function closeNav(){
    const wasOpen = app.classList.contains('nav-open');
    app.classList.remove('nav-open');
    if(drawerBtn) drawerBtn.setAttribute('aria-expanded', 'false');
    setMainInert(false);
    if(wasOpen && navReturnFocus && navReturnFocus.focus && document.contains(navReturnFocus)){
      try { navReturnFocus.focus(); } catch(e){}
    }
    navReturnFocus = null;
  }
  function openNav(){
    navReturnFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : drawerBtn;
    app.classList.add('nav-open');
    if(drawerBtn) drawerBtn.setAttribute('aria-expanded', 'true');
    setMainInert(true);
    const first = app.querySelector('.sidebar .nav-item');
    if(first){ try { first.focus(); } catch(e){} }
  }
  const sidebarEl = document.getElementById('sidebar');
  if(sidebarEl) sidebarEl.addEventListener('keydown', function(e){
    if(e.key !== 'Tab' || !app.classList.contains('nav-open')) return;
    const list = Array.prototype.filter.call(sidebarEl.querySelectorAll('a[href],button:not([disabled])'), function(el){ return el.offsetParent !== null; });
    if(!list.length) return;
    const first = list[0], last = list[list.length - 1];
    if(e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
  });
  window.closeSidebarNav = closeNav;
  if(drawerBtn) drawerBtn.onclick = function(){
    if(app.classList.contains('nav-open')) closeNav(); else openNav();
  };
  if(backdrop) backdrop.onclick = closeNav;
  document.addEventListener('keydown', function(e){ if(e.key === 'Escape') closeNav(); });
  document.addEventListener('click', function(e){
    if(!app.classList.contains('nav-open')) return;
    const t = e.target;
    if(t && t.closest && (t.closest('.sidebar') || t.closest('#sidebarToggle'))) return;
    closeNav();
  });
  if(mq && mq.addEventListener) mq.addEventListener('change', function(ev){ if(ev.matches) closeNav(); });

  /* 移动端「更多」底部弹层：动作复用侧边栏里的按钮 */
  const moreBtn = document.getElementById('mobileMore');
  const sheet = document.getElementById('mobileMenu');
  function closeSheet(){ if(sheet) sheet.hidden = true; }
  if(moreBtn) moreBtn.onclick = function(e){
    e.stopPropagation();
    if(sheet) sheet.hidden = false;
  };
  if(sheet){
    sheet.addEventListener('click', function(e){
      if(e.target === sheet){ closeSheet(); return; }
      const b = e.target.closest && e.target.closest('[data-open]');
      if(!b) return;
      closeSheet();
      const map = {
        notify:'notifyOpen', backup:'backupOpen', sessions:'sessionsOpen',
        enableAll:'enableAll', disableAll:'disableAll', logout:'logout'
      };
      const target = document.getElementById(map[b.dataset.open]);
      if(target) target.click();
    });
  }

  /* 全局搜索：代理到当前平台的表格搜索框 */
  const gs = document.getElementById('globalSearch');
  if(gs){
    gs.addEventListener('input', function(){
      const p = state.tab;
      if(p === 'stats' || !Object.prototype.hasOwnProperty.call(listSearch, p)) return;
      const inp = document.querySelector('[data-search="' + p + '"]');
      if(!inp) return;
      inp.value = gs.value;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
})();

/* 主题：默认跟随系统，点按钮后记住选择 */
(function(){
  const KEY = 'signin-theme';
  let saved = '';
  try { saved = String(localStorage.getItem(KEY) || ''); } catch(e){}
  if(saved === 'dark' || saved === 'light') document.documentElement.setAttribute('data-theme', saved);
  const btn = document.getElementById('themeToggle');
  if(!btn) return;
  const SUN = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const MOON = '<svg viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  const current = function(){
    const attr = document.documentElement.getAttribute('data-theme');
    if(attr) return attr;
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme:dark)').matches) ? 'dark' : 'light';
  };
  const paint = function(){
    const dark = current() === 'dark';
    btn.innerHTML = dark ? SUN : MOON;
    const label = dark ? '切换到浅色' : '切换到深色';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  };
  paint();
  btn.onclick = function(){
    const next = current() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(KEY, next); } catch(e){}
    paint();
  };
  if(window.matchMedia){
    const m = window.matchMedia('(prefers-color-scheme:dark)');
    if(m.addEventListener) m.addEventListener('change', function(){ if(!document.documentElement.getAttribute('data-theme')) paint(); });
  }
})();

/* 可访问性补全：这些关联关系用运行时补，避免在 HTML 里逐个手写 */
(function(){
  // 1) .nv-row 里的 <span> 标签与输入框没有关联：点标签不会聚焦，读屏也读不到字段名
  document.querySelectorAll('.nv-row').forEach(function(row){
    const lab = row.querySelector('span');
    if(!lab) return;
    row.querySelectorAll('input,select,textarea').forEach(function(el){
      if(el.type === 'checkbox' || el.type === 'radio') return;
      if(!el.getAttribute('aria-label')) el.setAttribute('aria-label', lab.textContent.trim());
    });
  });
  // 2) 对话框的 aria-labelledby 指向自己的标题
  document.querySelectorAll('.nv-mask[role=dialog]').forEach(function(mask, i){
    const h = mask.querySelector('.nv-head h3');
    if(!h) return;
    if(!h.id) h.id = 'dlgTitle' + i;
    mask.setAttribute('aria-labelledby', h.id);
  });
  // 4) 「⋯」按钮是纯文本，读屏只会念省略号；它是移动端通往「删除」的唯一入口
  document.querySelectorAll('[data-more]').forEach(function(b){
    b.setAttribute('aria-label', '更多操作');
  });
})();
`,
].join('\n');

/* 平台图标：按截图重绘的近似版本，viewBox 0 0 120 120，可无损缩放。
   豆包图标的 clipPath 需要唯一 id，三个使用位置各传一个 uid，避免重复 id。 */
const PLATFORM_ICON_SVGS = {
  trae: '<svg viewBox="0 0 120 120"><rect x="4" y="4" width="112" height="112" rx="26" fill="#FFFFFF" stroke="#D5D8DD" stroke-width="1"/><rect x="24" y="34" width="72" height="52" rx="11" fill="#111111"/><rect x="33" y="43" width="54" height="34" rx="6" fill="none" stroke="#FFFFFF" stroke-width="3"/><circle cx="49" cy="60" r="4.5" fill="#FFFFFF"/><circle cx="71" cy="60" r="4.5" fill="#FFFFFF"/></svg>',
  wb: '<svg viewBox="0 0 120 120"><path d="M16 42 Q14 18 32 22 L48 33 Q60 30 72 33 L88 22 Q106 18 104 42 L104 78 Q104 104 78 104 L42 104 Q16 104 16 78 Z" fill="#1FC98F"/><rect x="28" y="50" width="64" height="44" rx="22" fill="#0E9F6E"/><ellipse cx="46" cy="70" rx="6" ry="9" fill="#FFFFFF"/><ellipse cx="74" cy="70" rx="6" ry="9" fill="#FFFFFF"/><ellipse cx="60" cy="84" rx="5" ry="3" fill="#FFFFFF"/></svg>',
  qoder: '<svg viewBox="0 0 120 120"><rect x="4" y="4" width="112" height="112" rx="26" fill="#FFFFFF" stroke="#D5D8DD" stroke-width="1"/><rect x="30" y="32" width="44" height="54" rx="22" transform="rotate(-22 52 59)" fill="none" stroke="#111111" stroke-width="6"/><circle cx="68" cy="64" r="22" fill="none" stroke="#111111" stroke-width="6"/></svg>',
  mm: '<svg viewBox="0 0 120 120"><rect x="4" y="4" width="112" height="112" rx="26" fill="#FFFFFF" stroke="#D5D8DD" stroke-width="1"/><rect x="18" y="18" width="84" height="84" rx="22" fill="#4338CA"/><path d="M32 78V48l14 14 14-14v30M60 78V48l14 14 14-14v30" fill="none" stroke="#FFFFFF" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="86" cy="34" r="7" fill="#F59E0B"/></svg>'
};

function platformIconSvg(key, uid) {
  if (key !== 'doubao') return PLATFORM_ICON_SVGS[key] || '';
  const clip = 'dbclip-' + (uid || 'default');
  return '<svg viewBox="0 0 120 120">'
    + '<defs><clipPath id="' + clip + '"><circle cx="60" cy="60" r="56"/></clipPath></defs>'
    + '<circle cx="60" cy="60" r="56" fill="#CDE4FA"/>'
    + '<g clip-path="url(#' + clip + ')">'
    + '<ellipse cx="60" cy="54" rx="32" ry="34" fill="#2B2326"/>'
    + '<rect x="28" y="54" width="12" height="40" rx="6" fill="#2B2326"/>'
    + '<rect x="80" y="54" width="12" height="40" rx="6" fill="#2B2326"/>'
    + '<path d="M22 124 Q24 90 60 88 Q96 90 98 124 Z" fill="#1C1C1E"/>'
    + '<rect x="53" y="76" width="14" height="14" fill="#F6D9C8"/>'
    + '<ellipse cx="60" cy="58" rx="23" ry="26" fill="#F6D9C8"/>'
    + '<path d="M36 54 Q38 30 62 30 Q84 32 84 54 Q72 40 54 44 Q42 46 36 54 Z" fill="#2B2326"/>'
    + '<circle cx="51" cy="62" r="2.6" fill="#2B2326"/>'
    + '<circle cx="69" cy="62" r="2.6" fill="#2B2326"/>'
    + '<path d="M54 72 Q60 77 66 72" fill="none" stroke="#B5655A" stroke-width="2" stroke-linecap="round"/>'
    + '</g></svg>';
}

const PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>签到控制台 · Trae + WorkBuddy + Qoder + 豆包 + MiniMax Code</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg?v=${BUILD}">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=${BUILD}">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#09090b" media="(prefers-color-scheme: dark)">
<meta name="description" content="Trae / WorkBuddy / Qoder / 豆包 / MiniMax Code 每日签到控制台：多账号、自动续期、积分统计。">
<link rel="stylesheet" href="/app.css">
</head>
<body>

  <div class="login-wrap" id="loginView">
    <div class="auth-grid">
      <section class="auth-intro">
        <div class="brand">
          <span class="mark"><svg viewBox="0 0 24 24"><path d="M6.2 12.6l3.7 3.7L17.9 8.1"/></svg></span>
          <div>
            <div class="eyebrow">Daily Check-in</div>
            <h1>签到控制台</h1>
          </div>
        </div>
        <h2 class="auth-title">五个平台，<br>一次签到。</h2>
        <p class="auth-lead">Trae、WorkBuddy、Qoder、豆包、MiniMax Code 统一管理。自动续期、并发签到、积分统计与结果通知，都在一个面板里完成。</p>
        <ul class="auth-points">
          <li><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>多账号统一管理，单账号失败不影响整批</li>
          <li><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>令牌自动续期，签到结果可推送 Telegram / QQ / Bark / 邮件</li>
          <li><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>凭据加密存储，数据只留在你自己的 Cloudflare KV</li>
        </ul>
        <div class="auth-platforms" aria-label="支持的平台">
          <span class="plat-chip"><i class="plat-icon">${platformIconSvg('trae', 'login')}</i>Trae</span>
          <span class="plat-chip"><i class="plat-icon">${platformIconSvg('wb', 'login')}</i>WorkBuddy</span>
          <span class="plat-chip"><i class="plat-icon">${platformIconSvg('qoder', 'login')}</i>Qoder</span>
          <span class="plat-chip"><i class="plat-icon">${platformIconSvg('doubao', 'login')}</i>豆包</span>
          <span class="plat-chip"><i class="plat-icon">${platformIconSvg('mm', 'login')}</i>MiniMax Code</span>
        </div>
      </section>

      <form class="login-card" id="loginForm">
        <h2 class="auth-card-title">登录控制台</h2>
        <p class="auth-sub">输入后台的 <code>ADMIN_TOKEN</code> 继续</p>
        <label class="lbl" for="pwd">登录密码</label>
        <div class="field">
          <input id="pwd" type="password" placeholder="输入登录密码" autocomplete="current-password">
          <button id="loginbtn" class="pri" type="submit">登录</button>
        </div>
        <div class="hint">登录状态只保存在 HttpOnly Cookie 中，前端不保存任何令牌。公共电脑用完请点「退出登录」。</div>
        <div class="err" id="loginErr"></div>
        <div class="auth-foot">会话有效期 12 小时 · 连续输错会触发登录限流</div>
      </form>
    </div>
  </div>

  <a class="skip" href="#mainView" hidden>跳到主内容</a>
  <main id="mainView" tabindex="-1" hidden>
    <div class="app" id="app" data-sidebar="expanded">
      <div class="sidebar-backdrop" id="sidebarBackdrop"></div>
      <aside class="sidebar" id="sidebar" aria-label="控制台导航">
        <div class="sidebar-head">
          <a class="brand" href="/" aria-label="签到控制台首页">
            <span class="mark"><svg viewBox="0 0 24 24"><path d="M6.2 12.6l3.7 3.7L17.9 8.1"/></svg></span>
            <span class="brand-text"><b>签到控制台</b><small>Daily Check-in</small></span>
          </a>
          <button class="icon-btn" id="sidebarCollapse" title="收起侧边栏" aria-label="收起侧边栏" aria-expanded="true" aria-controls="sidebar">
            <svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
        </div>

        <nav class="sidebar-nav" aria-label="平台与工具">
          <div class="nav-group">
            <p class="nav-label">平台</p>
            <button class="tab nav-item on" data-tab="trae" title="Trae" aria-controls="panel-trae">
              <span class="plat-icon">${platformIconSvg('trae', 'side')}</span>
              <span class="nav-text">Trae</span><b class="nav-count" id="cntTrae" aria-hidden="true">0</b>
            </button>
            <button class="tab nav-item" data-tab="wb" title="WorkBuddy" aria-controls="panel-wb">
              <span class="plat-icon">${platformIconSvg('wb', 'side')}</span>
              <span class="nav-text">WorkBuddy</span><b class="nav-count" id="cntWb" aria-hidden="true">0</b>
            </button>
            <button class="tab nav-item" data-tab="qoder" title="Qoder" aria-controls="panel-qoder">
              <span class="plat-icon">${platformIconSvg('qoder', 'side')}</span>
              <span class="nav-text">Qoder</span><b class="nav-count" id="cntQoder" aria-hidden="true">0</b>
            </button>
            <button class="tab nav-item" data-tab="doubao" title="豆包" aria-controls="panel-doubao">
              <span class="plat-icon">${platformIconSvg('doubao', 'side')}</span>
              <span class="nav-text">豆包</span><b class="nav-count" id="cntDoubao" aria-hidden="true">0</b>
            </button>
            <button class="tab nav-item" data-tab="mm" title="MiniMax Code" aria-controls="panel-mm">
              <span class="plat-icon">${platformIconSvg('mm', 'side')}</span>
              <span class="nav-text">MiniMax Code</span><b class="nav-count" id="cntMm" aria-hidden="true">0</b>
            </button>
            <button class="tab nav-item" data-tab="stats" title="积分统计" aria-controls="panel-stats">
              <svg viewBox="0 0 24 24"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>
              <span class="nav-text">积分统计</span><b class="nav-count" id="cntStats" aria-hidden="true">—</b>
            </button>
          </div>

          <div class="nav-group">
            <p class="nav-label">管理</p>
            <button class="nav-item" id="notifyOpen" title="签到通知">
              <svg viewBox="0 0 24 24"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
              <span class="nav-text">签到通知</span>
            </button>
            <button class="nav-item" id="backupOpen" title="备份与恢复">
              <svg viewBox="0 0 24 24"><path d="M21 8v13H3V8"/><rect x="1" y="3" width="22" height="5" rx="1"/><path d="M10 12h4"/></svg>
              <span class="nav-text">备份与恢复</span>
            </button>
            <button class="nav-item" id="sessionsOpen" title="登录设备">
              <svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 22h8M12 18v4"/></svg>
              <span class="nav-text">登录设备</span>
            </button>
            <button class="nav-item" id="enableAll" title="启用所有平台账号">
              <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>
              <span class="nav-text">全部启用</span>
            </button>
            <button class="nav-item" id="disableAll" title="停用所有平台账号">
              <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/></svg>
              <span class="nav-text">全部停用</span>
            </button>
          </div>
        </nav>

        <div class="sidebar-foot">
          <a class="nav-item" href="https://github.com/ggzhzc/workbuddy-trae-checkin" target="_blank" rel="noopener noreferrer" title="GitHub 仓库 · ggzhzc/workbuddy-trae-checkin">
            <svg viewBox="0 0 24 24"><path d="M12 .5C5.73.5.9 5.34.9 11.6c0 4.91 3.17 9.07 7.57 10.53.55.1.75-.24.75-.53 0-.26-.01-1.13-.02-2.05-3.08.67-3.73-1.31-3.73-1.31-.5-1.28-1.23-1.62-1.23-1.62-1-.69.08-.67.08-.67 1.11.08 1.7 1.14 1.7 1.14.98 1.69 2.58 1.2 3.21.92.1-.72.39-1.21.7-1.48-2.46-.28-5.05-1.23-5.05-5.48 0-1.21.43-2.2 1.14-2.98-.12-.28-.5-1.41.11-2.94 0 0 .93-.3 3.05 1.14a10.5 10.5 0 0 1 5.56 0c2.11-1.44 3.04-1.14 3.04-1.14.61 1.53.23 2.66.11 2.94.71.78 1.14 1.77 1.14 2.98 0 4.26-2.6 5.19-5.07 5.47.4.34.75 1.01.75 2.04 0 1.48-.01 2.68-.01 3.04 0 .29.19.64.76.53 4.4-1.46 7.56-5.62 7.56-10.53C23.1 5.34 18.27.5 12 .5z"/></svg>
            <span class="nav-text">GitHub 仓库</span>
          </a>
          <div class="sidebar-user">
            <span class="avatar" aria-hidden="true">管</span>
            <div class="su-meta"><b>管理员</b><small>会话已加密</small></div>
            <button class="icon-btn" id="logout" title="退出登录" aria-label="退出登录">
              <svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
            </button>
          </div>
        </div>
      </aside>

      <div class="app-body">
        <header class="app-header">
          <button class="icon-btn sidebar-toggle" id="sidebarToggle" title="打开导航" aria-label="打开导航" aria-expanded="false" aria-controls="sidebar">
            <svg viewBox="0 0 24 24"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>
          </button>
          <div class="mobile-brand">
            <span class="mark"><svg viewBox="0 0 24 24"><path d="M6.2 12.6l3.7 3.7L17.9 8.1"/></svg></span>
            <b>签到控制台</b>
          </div>
          <div class="header-crumbs" aria-label="当前位置">
            <span>控制台</span>
            <svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
            <strong id="crumbCurrent">Trae</strong>
          </div>
          <div class="header-actions">
            <label class="header-search" for="globalSearch">
              <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
              <input id="globalSearch" type="search" placeholder="搜索当前平台账号" aria-label="搜索当前平台账号" autocomplete="off" spellcheck="false">
            </label>
            <span class="chip"><i class="dot"></i>今日已签 <b id="statAll">—</b></span>
            <button id="runAll" class="pri" title="一键签到所有平台所有账号" aria-label="全部签到">
              <svg class="ico-lg" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg><span class="btn-label">全部签到</span>
            </button>
            <button id="themeToggle" class="icon-btn" title="切换深浅色" aria-label="切换深浅色">
              <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
            </button>
            <button id="mobileMore" class="icon-btn mobile-only" title="更多操作" aria-label="更多操作" aria-haspopup="dialog" aria-controls="mobileMenu">
              <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>
            </button>
          </div>
        </header>

        <div class="content">

    <section class="panel" id="panel-trae">
      <div class="page-head">
        <div class="page-head-text">
          <h2>Trae</h2>
          <p>抖音扫码添加账号，每日自动签到领取积分；失败的账号会保留上一次错误信息。</p>
        </div>
        <div class="page-actions">
          <button class="ghost" data-refresh="trae" title="重新加载账号列表">刷新</button>
          <button class="ghost" data-enable-all="trae" data-on="1" title="启用 Trae 全部账号">全部启用</button>
          <button class="ghost" data-enable-all="trae" data-on="0" title="停用 Trae 全部账号（下次签到跳过）">全部停用</button>
          <button data-run-force="trae" title="忽略今日已签，全部账号重新提交一次">强制重签</button>
          <button class="pri" data-run="trae" title="已签的账号会自动跳过">
            <svg class="ico-lg" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>立即签到
          </button>
        </div>
      </div>
      <div class="err page-err" id="err-trae"></div>

      <div class="panel-grid">
        <div class="card table-card">
          <div class="table-head">
            <div class="table-title">
              <h3>账号列表</h3>
              <p>最近运行 <span id="lastRun-trae">—</span></p>
            </div>
          </div>
          <div class="table-tools">
            <div class="search-field">
              <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
              <input type="search" data-search="trae" placeholder="搜索备注 / ID / 状态" aria-label="搜索 Trae 账号">
            </div>
            <span class="list-count" id="cntFilter-trae"></span>
            <select data-sortsel="trae" class="sort-sel" aria-label="排序"><option value="">默认排序</option><option value="label:1">备注 ↑</option><option value="label:-1">备注 ↓</option><option value="state:1">状态 ↑</option><option value="state:-1">状态 ↓</option><option value="lastRun:-1">上次运行 ↓</option><option value="lastRun:1">上次运行 ↑</option></select>
          </div>
          <div class="list" id="list-trae"><div class="empty">加载中…</div></div>
        </div>

        <aside class="side-col">
          <div class="card side-card">
            <div class="card-head"><h3>扫码登录</h3><span class="badge-soft">国内版</span></div>
            <button class="pri block" id="traeQr">添加账号</button>
            <div class="hint" id="traeQrStatus">点按钮打开官方登录页，用抖音扫码。登录完成后浏览器会停在一个打不开的本地页面，把地址栏里的整段链接复制过来即可。</div>
            <div id="traeQrFallback" class="mt10">
              <input id="traeQrUrl" aria-label="Trae 回调地址" placeholder="粘贴地址栏的整段回调链接">
              <button class="block mt8" id="traeQrClaim">绑定账号</button>
              <div class="err" id="traeQrErr"></div>
            </div>
            <div class="side-note">扫码走官网抖音授权，设备密钥由本服务现场生成并加密保存，全程无需在本机安装任何东西。</div>
            <div class="side-note">只支持国内版：Trae 国际版（trae.ai）目前没有每日签到领积分活动。</div>
          </div>
        </aside>
      </div>
    </section>

    <section class="panel" id="panel-wb" hidden>
      <div class="page-head">
        <div class="page-head-text">
          <h2>WorkBuddy</h2>
          <p>国内版微信扫码；国际版支持扫码登录或粘贴 X-User-Id + X-Refresh-Token 导入，账号互相独立。</p>
        </div>
        <div class="page-actions">
          <button class="ghost" data-refresh="wb" title="重新加载账号列表">刷新</button>
          <button class="ghost" data-enable-all="wb" data-on="1" title="启用 WorkBuddy 全部账号">全部启用</button>
          <button class="ghost" data-enable-all="wb" data-on="0" title="停用 WorkBuddy 全部账号（下次签到跳过）">全部停用</button>
          <button data-run-force="wb" title="忽略今日已签，全部账号重新提交一次">强制重签</button>
          <button class="pri" data-run="wb" title="已签的账号会自动跳过">
            <svg class="ico-lg" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>立即签到
          </button>
        </div>
      </div>
      <div class="err page-err" id="err-wb"></div>

      <div class="panel-grid">
        <div class="card table-card">
          <div class="table-head">
            <div class="table-title">
              <h3>账号列表</h3>
              <p>最近运行 <span id="lastRun-wb">—</span></p>
            </div>
          </div>
          <div class="table-tools">
            <div class="search-field">
              <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
              <input type="search" data-search="wb" placeholder="搜索备注 / ID / 状态" aria-label="搜索 WorkBuddy 账号">
            </div>
            <span class="list-count" id="cntFilter-wb"></span>
            <select data-sortsel="wb" class="sort-sel" aria-label="排序"><option value="">默认排序</option><option value="label:1">备注 ↑</option><option value="label:-1">备注 ↓</option><option value="state:1">状态 ↑</option><option value="state:-1">状态 ↓</option><option value="lastRun:-1">上次运行 ↓</option><option value="lastRun:1">上次运行 ↑</option></select>
          </div>
          <div class="list" id="list-wb"><div class="empty">加载中…</div></div>
        </div>

        <aside class="side-col">
          <div class="card side-card">
            <div class="card-head"><h3>扫码登录</h3></div>
            <label class="db-lab" for="wbRegion">版本</label>
            <select class="sel db-sel-full" id="wbRegion" aria-label="WorkBuddy 版本">
              <option value="cn">国内版（copilot.tencent.com）</option>
              <option value="intl">国际版（workbuddy.ai）</option>
            </select>
            <button class="pri block mt8" id="wbQr">添加账号</button>
            <div class="hint" id="wbQrStatus">点按钮在新窗口打开官方登录页，扫码并确认，账号会自动保存。</div>
            <div class="side-note">国内版用微信扫码，国际版用对应账号登录，账号互不相通。国际版 v5.12.5 起已上线签到领积分，也能用下方令牌导入。</div>
          </div>
          <div class="card side-card">
            <div class="card-head"><h3>国际版令牌导入</h3></div>
            <label class="db-lab" for="wbImpLabel">备注</label>
            <input class="db-inp" id="wbImpLabel" maxlength="40" placeholder="留空自动生成" autocomplete="off">
            <label class="db-lab" for="wbImpUid">X-User-Id</label>
            <input class="db-inp" id="wbImpUid" placeholder="抓包请求头里的 X-User-Id" autocomplete="off" spellcheck="false">
            <label class="db-lab" for="wbImpToken">X-Refresh-Token</label>
            <textarea class="db-cookie" id="wbImpToken" placeholder="抓包请求头里的 X-Refresh-Token（约 300 天有效）" spellcheck="false" autocomplete="off"></textarea>
            <label class="db-lab" for="wbImpDomain">域名（可选）</label>
            <input class="db-inp" id="wbImpDomain" placeholder="www.workbuddy.ai" autocomplete="off" spellcheck="false">
            <button class="pri block mt8" id="wbImport">导入国际版账号</button>
            <div class="err" id="wbImportMsg"></div>
            <div class="side-note">抓包找到 <code>POST /v2/plugin/auth/token/refresh</code>，复制请求头里的 <code>X-User-Id</code> 与 <code>X-Refresh-Token</code>。Token 可长期刷新登录态，请勿泄露。</div>
          </div>
        </aside>
      </div>
    </section>

    <section class="panel" id="panel-qoder" hidden>
      <div class="page-head">
        <div class="page-head-text">
          <h2>Qoder</h2>
          <p>国内版与国际版独立授权；国际版需要设备身份，否则只能领到营销活动。</p>
        </div>
        <div class="page-actions">
          <button class="ghost" data-refresh="qoder" title="重新加载账号列表">刷新</button>
          <button class="ghost" data-enable-all="qoder" data-on="1" title="启用 Qoder 全部账号">全部启用</button>
          <button class="ghost" data-enable-all="qoder" data-on="0" title="停用 Qoder 全部账号（下次签到跳过）">全部停用</button>
          <button data-run-force="qoder" title="忽略今日已签，全部账号重新提交一次">强制重签</button>
          <button class="pri" data-run="qoder" title="已签的账号会自动跳过">
            <svg class="ico-lg" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>立即签到
          </button>
        </div>
      </div>
      <div class="err page-err" id="err-qoder"></div>

      <div class="panel-grid">
        <div class="card table-card">
          <div class="table-head">
            <div class="table-title">
              <h3>账号列表</h3>
              <p>最近运行 <span id="lastRun-qoder">—</span></p>
            </div>
          </div>
          <div class="table-tools">
            <div class="search-field">
              <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
              <input type="search" data-search="qoder" placeholder="搜索备注 / ID / 地区 / 状态" aria-label="搜索 Qoder 账号">
            </div>
            <span class="list-count" id="cntFilter-qoder"></span>
            <select data-sortsel="qoder" class="sort-sel" aria-label="排序"><option value="">默认排序</option><option value="label:1">备注 ↑</option><option value="label:-1">备注 ↓</option><option value="state:1">状态 ↑</option><option value="state:-1">状态 ↓</option><option value="lastRun:-1">上次运行 ↓</option><option value="lastRun:1">上次运行 ↑</option></select>
          </div>
          <div class="list" id="list-qoder"><div class="empty">加载中…</div></div>
        </div>

        <aside class="side-col">
          <div class="card side-card">
            <div class="card-head"><h3>添加账号</h3></div>
            <button class="pri block" id="qoderAddCn">添加账号（国内版）</button>
            <button class="block mt8" id="qoderAddIntl">添加账号（国际版）</button>
            <div class="hint" id="qoderQrStatus">点按钮在新窗口打开官方授权页，用要签到的账号确认一次，账号会自动保存。</div>
            <div class="side-note">国内版（qoder.com.cn）与国际版（qoder.com）是两套独立账号，各自授权、各自签到。国际版为实验性支持，授权页打不开时请先用国内版。</div>
            <div class="side-sep"></div>
            <button class="block" id="qoderMachine" title="配置国际版设备身份（Cosy-MachineToken / Type）">配置设备身份</button>
            <div class="side-note">国际版同一天只有一个设备身份能领到；给每个账号单独配一份设备身份可以分别领取。</div>
          </div>
        </aside>
      </div>
    </section>

    <section class="panel" id="panel-doubao" hidden>
      <div class="page-head">
        <div class="page-head-text">
          <h2>豆包</h2>
          <p>手机号验证码、扫码或粘贴 Cookie 添加豆包 / 豆包工作账号；按桌面客户端参数查询每日签到活动，默认只查询不领取。</p>
        </div>
        <div class="page-actions">
          <button class="ghost" data-refresh="doubao" title="重新加载账号列表">刷新</button>
          <button class="ghost" data-enable-all="doubao" data-on="1" title="启用豆包全部账号">全部启用</button>
          <button class="ghost" data-enable-all="doubao" data-on="0" title="停用豆包全部账号（下次签到跳过）">全部停用</button>
          <button class="pri" data-run="doubao" title="只查询；只有账号开启自动领取才会提交 claim">
            <svg class="ico-lg" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>立即运行
          </button>
        </div>
      </div>
      <div class="err page-err" id="err-doubao"></div>

      <div class="panel-grid">
        <div class="card table-card">
          <div class="table-head">
            <div class="table-title">
              <h3>账号列表</h3>
              <p>最近运行 <span id="lastRun-doubao">—</span></p>
            </div>
          </div>
          <div class="table-tools">
            <div class="search-field">
              <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
              <input type="search" data-search="doubao" placeholder="搜索备注 / ID / 类型 / 状态" aria-label="搜索豆包账号">
            </div>
            <span class="list-count" id="cntFilter-doubao"></span>
            <select data-sortsel="doubao" class="sort-sel" aria-label="排序"><option value="">默认排序</option><option value="label:1">备注 ↑</option><option value="label:-1">备注 ↓</option><option value="state:1">状态 ↑</option><option value="state:-1">状态 ↓</option><option value="lastRun:-1">上次运行 ↓</option><option value="lastRun:1">上次运行 ↑</option></select>
          </div>
          <div class="list" id="list-doubao"><div class="empty">加载中…</div></div>
        </div>

        <aside class="side-col">
          <div class="card side-card">
            <div class="card-head"><h3>添加账号</h3></div>
            <label class="db-lab" for="dbLabel">备注</label>
            <input class="db-inp" id="dbLabel" maxlength="40" placeholder="留空自动生成">
            <label class="db-lab" for="dbKind">类型</label>
            <select class="sel db-sel-full" id="dbKind">
              <option value="doubao">豆包（个人号）</option>
              <option value="work">豆包工作</option>
            </select>
            <label class="db-lab db-lab-flex">
              <input type="checkbox" id="dbAuto"> 允许自动领取签到
            </label>
            <label class="db-lab" for="dbPhone">手机号（短信验证码登录）</label>
            <input class="db-inp" id="dbPhone" type="tel" inputmode="numeric" maxlength="20" placeholder="11 位手机号" autocomplete="tel">
            <button class="pri block mt8" id="dbSmsSend">发送验证码</button>
            <div class="err" id="dbSmsMsg"></div>
            <div class="qr-box" id="dbSmsBox" hidden>
              <label class="db-lab" for="dbSmsCode">短信验证码</label>
              <input class="db-inp" id="dbSmsCode" type="text" inputmode="numeric" maxlength="8" placeholder="输入短信验证码" autocomplete="one-time-code">
              <button class="pri block mt8" id="dbSmsVerify">验证码登录添加</button>
              <div class="hint" id="dbSmsStatus"></div>
            </div>
            <div class="side-sep"></div>
            <button class="block mt8" id="dbQrAdd">扫码登录添加账号（备选）</button>
            <div class="qr-box" id="dbQrBox" hidden>
              <img class="qr-img" id="dbQrImg" alt="豆包登录二维码" width="200" height="200">
              <div class="hint" id="dbQrStatus"></div>
            </div>
            <div class="side-sep"></div>
            <label class="db-lab" for="dbCookie">手动粘贴 Cookie</label>
            <textarea class="db-cookie" id="dbCookie" placeholder="从 www.doubao.com/chat/ 的 Network 里复制完整 Cookie；必须包含 sessionid 或 sessionid_ss" spellcheck="false" autocomplete="off"></textarea>
            <button class="block mt8" id="dbAdd">粘贴 Cookie 添加</button>
            <div class="err" id="dbAddMsg"></div>
            <div class="side-note">手机号验证码登录走官方 passport 协议（纯 HTTP）：Worker 自动取 CSRF、签名并发送验证码，验证后跟随跳转收集完整 Cookie；若触发图形滑块、零信任环境校验或强制扫码，会提示改用下方扫码登录。扫码登录同样是 passport 纯 HTTP 协议，作为短信登录的备选。签到请求按豆包电脑版 2.36.x 的 aid / 版本号 / 设备号 / SamanthaDoubao UA 对齐；710010702 多为开放窗口未到或风控，会节流后重试；飞书企业号可能不参与活动。</div>
          </div>
        </aside>
      </div>
    </section>

    <section class="panel" id="panel-mm" hidden>
      <div class="page-head">
        <div class="page-head-text">
          <h2>MiniMax Code</h2>
          <p>官方 OAuth 设备码授权；每日签到领取积分，7 天一轮，连签第 4 / 7 天奖励更高。</p>
        </div>
        <div class="page-actions">
          <button class="ghost" data-refresh="mm" title="重新加载账号列表">刷新</button>
          <button class="ghost" data-enable-all="mm" data-on="1" title="启用 MiniMax Code 全部账号">全部启用</button>
          <button class="ghost" data-enable-all="mm" data-on="0" title="停用 MiniMax Code 全部账号（下次签到跳过）">全部停用</button>
          <button data-run-force="mm" title="忽略今日已签，全部账号重新提交一次">强制重签</button>
          <button class="pri" data-run="mm" title="已签的账号会自动跳过">
            <svg class="ico-lg" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>立即签到
          </button>
        </div>
      </div>
      <div class="err page-err" id="err-mm"></div>

      <div class="panel-grid">
        <div class="card table-card">
          <div class="table-head">
            <div class="table-title">
              <h3>账号列表</h3>
              <p>最近运行 <span id="lastRun-mm">—</span></p>
            </div>
          </div>
          <div class="table-tools">
            <div class="search-field">
              <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
              <input type="search" data-search="mm" placeholder="搜索备注 / ID / 地区 / 状态" aria-label="搜索 MiniMax Code 账号">
            </div>
            <span class="list-count" id="cntFilter-mm"></span>
            <select data-sortsel="mm" class="sort-sel" aria-label="排序"><option value="">默认排序</option><option value="label:1">备注 ↑</option><option value="label:-1">备注 ↓</option><option value="state:1">状态 ↑</option><option value="state:-1">状态 ↓</option><option value="lastRun:-1">上次运行 ↓</option><option value="lastRun:1">上次运行 ↑</option></select>
          </div>
          <div class="list" id="list-mm"><div class="empty">加载中…</div></div>
        </div>

        <aside class="side-col">
          <div class="card side-card">
            <div class="card-head"><h3>添加账号</h3></div>
            <label class="db-lab" for="mmRegion">版本</label>
            <select class="sel db-sel-full" id="mmRegion" aria-label="MiniMax Code 版本">
              <option value="cn">国内版（account.minimax.cn）</option>
              <option value="intl">国际版（account.minimax.io）</option>
            </select>
            <button class="pri block mt8" id="mmAdd">设备码授权添加账号</button>
            <div class="hint" id="mmQrStatus">点按钮获取设备码，在打开的官方页面确认授权，完成后自动保存账号。</div>
            <div class="side-note">使用官方 OAuth 设备码 + PKCE，Worker 只轮询令牌并加密保存；refreshToken 是一次性轮换的，签到时会自动续期。与桌面端同时登录同一账号时注意授权可能互踢。</div>
          </div>
        </aside>
      </div>
    </section>

    <section class="panel" id="panel-stats" hidden>
      <div class="page-head">
        <div class="page-head-text">
          <h2>积分统计</h2>
          <p>按天汇总各平台实际到账积分、成功率与失败账号，数据只保存在你自己的 KV。</p>
        </div>
        <div class="page-actions">
          <div class="seg" id="statRange" role="group" aria-label="统计时间范围">
            <button type="button" data-days="7" aria-pressed="false">7 天</button>
            <button type="button" data-days="15" aria-pressed="false">15 天</button>
            <button type="button" data-days="30" class="on" aria-pressed="true">30 天</button>
          </div>
          <button type="button" id="statExport">导出 CSV</button>
        </div>
      </div>
      <div id="statBody"><div class="empty">加载中…</div></div>
      <div class="stats-foot">
        <div class="hint" id="cronStatus">定时任务状态：—</div>
        <p class="hint">只统计本工具实际领到的积分：当天已签但没有新增到账记 0，余额取平台返回值，不是官网实时余额。不同平台的单位不同（Trae 积分 / WorkBuddy 积分 / Qoder credits / 豆包额度 / MiniMax Code 积分），合计只用于趋势参考。数据存在你自己的 KV 里，不上传任何地方。</p>
      </div>
    </section>
        </div>
      </div>
    </div>

    <nav class="bottom-nav" aria-label="平台快捷导航">
      <button class="bottom-item on" data-tab="trae" title="Trae" aria-controls="panel-trae">
        <span class="bi-ico"><span class="plat-icon">${platformIconSvg('trae', 'bottom')}</span></span>
        <span>Trae</span>
      </button>
      <button class="bottom-item" data-tab="wb" title="WorkBuddy" aria-controls="panel-wb">
        <span class="bi-ico"><span class="plat-icon">${platformIconSvg('wb', 'bottom')}</span></span>
        <span><span class="bn-full">WorkBuddy</span><span class="bn-short" aria-hidden="true">WB</span></span>
      </button>
      <button class="bottom-item" data-tab="qoder" title="Qoder" aria-controls="panel-qoder">
        <span class="bi-ico"><span class="plat-icon">${platformIconSvg('qoder', 'bottom')}</span></span>
        <span>Qoder</span>
      </button>
      <button class="bottom-item" data-tab="doubao" title="豆包" aria-controls="panel-doubao">
        <span class="bi-ico"><span class="plat-icon">${platformIconSvg('doubao', 'bottom')}</span></span>
        <span>豆包</span>
      </button>
      <button class="bottom-item" data-tab="mm" title="MiniMax Code" aria-controls="panel-mm">
        <span class="bi-ico"><span class="plat-icon">${platformIconSvg('mm', 'bottom')}</span></span>
        <span>MiniMax</span>
      </button>
      <button class="bottom-item" data-tab="stats" title="积分统计" aria-controls="panel-stats">
        <span class="bi-ico"><svg viewBox="0 0 24 24"><path d="M18 20V10M12 20V4M6 20v-6"/></svg></span>
        <span>统计</span>
      </button>
    </nav>
  </main>

  <div class="nv-mask sheet-mask" id="mobileMenu" hidden aria-label="更多操作">
    <div class="sheet">
      <div class="sheet-grip" aria-hidden="true"></div>
      <p class="sheet-title">更多操作</p>
      <button type="button" class="sheet-item" data-open="notify">
        <svg viewBox="0 0 24 24"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>签到通知
      </button>
      <button type="button" class="sheet-item" data-open="backup">
        <svg viewBox="0 0 24 24"><path d="M21 8v13H3V8"/><rect x="1" y="3" width="22" height="5" rx="1"/><path d="M10 12h4"/></svg>备份与恢复
      </button>
      <button type="button" class="sheet-item" data-open="sessions">
        <svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 22h8M12 18v4"/></svg>登录设备
      </button>
      <div class="sheet-sep"></div>
      <button type="button" class="sheet-item" data-open="enableAll">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>全部启用
      </button>
      <button type="button" class="sheet-item" data-open="disableAll">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/></svg>全部停用
      </button>
      <a class="sheet-item" href="https://github.com/ggzhzc/workbuddy-trae-checkin" target="_blank" rel="noopener noreferrer">
        <svg viewBox="0 0 24 24"><path d="M12 .5C5.73.5.9 5.34.9 11.6c0 4.91 3.17 9.07 7.57 10.53.55.1.75-.24.75-.53 0-.26-.01-1.13-.02-2.05-3.08.67-3.73-1.31-3.73-1.31-.5-1.28-1.23-1.62-1.23-1.62-1-.69.08-.67.08-.67 1.11.08 1.7 1.14 1.7 1.14.98 1.69 2.58 1.2 3.21.92.1-.72.39-1.21.7-1.48-2.46-.28-5.05-1.23-5.05-5.48 0-1.21.43-2.2 1.14-2.98-.12-.28-.5-1.41.11-2.94 0 0 .93-.3 3.05 1.14a10.5 10.5 0 0 1 5.56 0c2.11-1.44 3.04-1.14 3.04-1.14.61 1.53.23 2.66.11 2.94.71.78 1.14 1.77 1.14 2.98 0 4.26-2.6 5.19-5.07 5.47.4.34.75 1.01.75 2.04 0 1.48-.01 2.68-.01 3.04 0 .29.19.64.76.53 4.4-1.46 7.56-5.62 7.56-10.53C23.1 5.34 18.27.5 12 .5z"/></svg>GitHub 仓库
      </a>
      <div class="sheet-sep"></div>
      <button type="button" class="sheet-item danger" data-open="logout">
        <svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>退出登录
      </button>
    </div>
  </div>


  <!-- 通知设置 -->
  <div class="nv-mask" id="nvModal" hidden>
    <div class="nv-card">
      <div class="nv-head">
        <h3>签到结果通知</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="nvClose">×</button>
      </div>
      <div class="nv-body">
        <section class="nv-sec">
          <label class="nv-h"><input type="checkbox" id="tgOn"> Telegram</label>
          <div class="nv-row"><span>Bot Token</span><input id="tgToken" type="password" placeholder="123456:ABC-DEF..." autocomplete="new-password"></div>
          <div class="nv-row"><span>Chat ID</span><input id="tgChat" placeholder="123456789" autocomplete="off"></div>
          <label class="nv-row lbl-pointer"><span>只在失败时发</span>
            <input type="checkbox" id="tgOnlyFail" class="cb-auto"></label>
          <p class="nv-tip">勾选后当天全部成功时不推送，只有出现失败才发 Telegram，避免每天刷屏。</p>
          <p class="nv-tip">找 <b>@BotFather</b> 发 <code>/newbot</code> 拿 Token；先给 bot 发条消息，再访问 <code>api.telegram.org/bot&lt;token&gt;/getUpdates</code> 取 chat id。</p>
        </section>

        <section class="nv-sec">
          <label class="nv-h"><input type="checkbox" id="qqOn"> QQ 机器人</label>
          <div class="nv-row"><span>AppID</span><input id="qqAppId" placeholder="q.qq.com 创建机器人后获得" autocomplete="off"></div>
          <div class="nv-row"><span>AppSecret</span><input id="qqSecret" type="password" placeholder="同一页面的 AppSecret" autocomplete="new-password"></div>
          <div class="nv-row"><span>OpenID</span><input id="qqOpenid" placeholder="user_openid，不是 QQ 号" autocomplete="off"></div>
          <label class="nv-row lbl-pointer"><span>沙箱环境</span>
            <input type="checkbox" id="qqSandbox" class="cb-auto"></label>
          <label class="nv-row lbl-pointer"><span>只在失败时发</span>
            <input type="checkbox" id="qqOnlyFail" class="cb-auto"></label>
          <p class="nv-tip"><b>怎么拿</b>：本机终端跑下面这条，然后给机器人发条私聊消息，它会直接打印 OpenID。</p>
          <div class="nv-os" id="qqHelperOs">
            <button type="button" data-os="win" class="on">Windows</button>
            <button type="button" data-os="mac">macOS / Linux</button>
          </div>
          <div class="nv-cmd">
            <code id="qqHelperCmd">curl.exe -O {origin}/qq/openid-helper.mjs</code>
            <button type="button" class="nv-copy" data-copy="qqHelperCmd">复制</button>
          </div>
          <div class="nv-cmd">
            <code id="qqHelperRun">node openid-helper.mjs &lt;AppID&gt;</code>
            <button type="button" class="nv-copy" data-copy="qqHelperRun">复制</button>
          </div>
          <div class="nv-cmd">
            <code id="qqHelperSha">certutil -hashfile openid-helper.mjs SHA256</code>
            <button type="button" class="nv-copy" data-copy="qqHelperSha">复制</button>
          </div>
          <p class="nv-tip" id="qqHelperShaNote">下载后建议校验脚本完整性（SHA-256）。</p>
          <p class="nv-tip" id="qqHelperNote">两条<b>分开执行</b>（PowerShell 5 不认 &amp;&amp;）。第二条里的 AppID 换成上面填的值，运行后按提示输入 AppSecret（输入不回显），不要把 AppSecret 写在命令行；跑起来后 60 秒内给机器人发条私聊，终端会打印 <code>user_openid</code>。</p>

          <p class="nv-tip nv-warn">官方对「主动消息」有频次限制，超了会返回错误码。QQ 用户需要在 QQ 客户端机器人设置里打开「允许主动发送消息」。</p>
        </section>

        <section class="nv-sec">
          <label class="nv-h"><input type="checkbox" id="bkOn"> Bark（iOS 推送）</label>
          <div class="nv-row"><span>状态</span><span class="hint hint-m0" id="bkStatus">未配置</span>
            <button type="button" id="barkDetailBtn">详细设置 →</button></div>
          <p class="nv-tip">服务器、Device Key、分组、铃声、「只在失败时发」都在详细设置里。</p>
        </section>

        <section class="nv-sec">
          <label class="nv-h"><input type="checkbox" id="emailOn"> 邮箱推送（Cloudflare Email Service）</label>
          <div class="nv-row"><span>状态</span><span class="hint hint-m0" id="emailStatus">未配置</span>
            <button type="button" id="emailDetailBtn">详细设置 →</button></div>
          <p class="nv-tip">账号 ID、API Token、收发地址、「只在失败时发」都在详细设置里。</p>
        </section>

      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="nvMsg"></span>
        <label class="nv-show-secrets">
          <input type="checkbox" id="nvShowSecrets" class="cb-auto"> 显示密钥
        </label>
        <button type="button" id="nvTest">发测试</button>
        <button type="button" class="pri" id="nvSave">保存</button>
      </div>
    </div>
  </div>

  <!-- 账户信息 -->
  <div class="nv-mask" id="infoModal" hidden>
    <div class="nv-card card-w420">
      <div class="nv-head">
        <h3 id="infoTitle">账户信息</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="infoClose">×</button>
      </div>
      <div class="nv-body" id="infoBody"></div>
      <div class="nv-foot" id="infoFoot"></div>
    </div>
  </div>

  <!-- Bark 详细设置 -->
  <div class="nv-mask" id="barkModal" hidden>
    <div class="nv-card">
      <div class="nv-head">
        <h3>Bark 详细设置</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="barkModalClose">×</button>
      </div>
      <div class="nv-body">
        <section class="nv-sec">
          <div class="nv-row"><span>服务器</span><input id="bkServer" placeholder="https://api.day.app（默认，可填自建地址）" autocomplete="off"></div>
          <div class="nv-row"><span>Device Key</span><input id="bkKey" type="password" placeholder="打开 Bark App 首页复制" autocomplete="new-password"></div>
          <div class="nv-row"><span>分组</span><input id="bkGroup" placeholder="签到（可选，用于通知分组）" autocomplete="off"></div>
          <div class="nv-row"><span>铃声</span><input id="bkSound" placeholder="可选，留空用默认铃声" autocomplete="off"></div>
          <label class="nv-row lbl-pointer"><span>只在失败时发</span>
            <input type="checkbox" id="bkOnlyFail" class="cb-auto"></label>
          <p class="nv-tip">默认勾选：当天所有账号都签到成功时不推送，只有出现失败（签到失败、令牌失效等）才会收到 Bark 通知，避免每天刷屏。取消勾选则每次运行都推送。</p>
          <p class="nv-tip"><b>怎么拿 Key</b>：iOS 上安装 <b>Bark</b> App，首页会显示一长串 Key（形如 https://api.day.app/xxxxxxxx/），把 <code>xxxxxxxx</code> 那段填到 Device Key 即可；自建了 Bark 服务器的话把服务器地址填到「服务器」。</p>
        </section>
      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="barkModalMsg"></span>
        <button type="button" id="barkModalTest">发测试</button>
        <button type="button" class="pri" id="barkModalSave">保存</button>
      </div>
    </div>
  </div>

  <!-- 邮箱推送详细设置 -->
  <div class="nv-mask" id="emailModal" hidden>
    <div class="nv-card">
      <div class="nv-head">
        <h3>邮箱推送详细设置 · Cloudflare Email Service</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="emailModalClose">×</button>
      </div>
      <div class="nv-body">
        <section class="nv-sec">
          <div class="nv-row"><span>Account ID</span><input id="emailAccountId" placeholder="Cloudflare 控制台右侧栏可以看到" autocomplete="off"></div>
          <div class="nv-row"><span>API Token</span><input id="emailApiToken" type="password" placeholder="需要 Email Sending: Edit 权限" autocomplete="new-password"></div>
          <div class="nv-row"><span>发件地址</span><input id="emailFrom" placeholder="welcome@你的域名（需先 Onboard Domain）" autocomplete="off"></div>
          <div class="nv-row"><span>发件人名</span><input id="emailFromName" placeholder="签到控制台（可选）" autocomplete="off"></div>
          <div class="nv-row"><span>收件地址</span><input id="emailTo" placeholder="你自己的邮箱" autocomplete="off"></div>
          <label class="nv-row lbl-pointer"><span>只在失败时发</span>
            <input type="checkbox" id="emailOnlyFail" class="cb-auto"></label>
          <p class="nv-tip">默认勾选：全部签到成功时不发邮件，只有出现失败才会收到邮件，避免每天收邮件。取消勾选则每次运行都发。</p>
          <p class="nv-tip"><b>一次性准备</b>（都在 Cloudflare 控制台做，不用改 Worker 的环境变量/绑定）：</p>
          <p class="nv-tip">① <b>Compute → Email Service → Email Sending → Onboard Domain</b>，把发件域名接进来，等 DNS 生效（通常几分钟）；</p>
          <p class="nv-tip">② 免费版只能发到「已验证的收件地址」：去 <b>Email Routing</b> 加一个收件地址并验证；升级到付费版可以发给任何地址，每月送 3000 封；</p>
          <p class="nv-tip">③ <b>My Profile → API Tokens</b> 新建一个有 <b>Email Sending: Edit</b> 权限的 Token；Account ID 在控制台任意页面右侧栏可以复制。</p>
        </section>
      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="emailModalMsg"></span>
        <button type="button" id="emailModalTest">发测试</button>
        <button type="button" class="pri" id="emailModalSave">保存</button>
      </div>
    </div>
  </div>

  <!-- 设备身份 · Qoder -->
  <div class="nv-mask" id="qdMachineModal" hidden>
    <div class="nv-card">
      <div class="nv-head">
        <h3 id="qdMachineTitle">设备身份 · Qoder</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="qdMachineClose">×</button>
      </div>
      <div class="nv-body">
        <section class="nv-sec">
          <div class="nv-row"><span>地区</span>
            <select id="qdMachineRegion">
              <option value="intl">国际版（桌面端环境号 3）</option>
              <option value="cn">国内版（桌面端环境号 0）</option>
            </select>
          </div>
          <div class="nv-row"><span>Token</span><input id="qdMachineToken" type="password" placeholder="machineToken" autocomplete="new-password" spellcheck="false"></div>
          <div class="nv-row"><span>Type</span><input id="qdMachineType" placeholder="machineType" autocomplete="off" spellcheck="false"></div>
          <div class="nv-row"><span>Code</span><input id="qdMachineCode" placeholder="machineCode（可选）" autocomplete="off" spellcheck="false"></div>
          <div class="nv-row"><span>MID</span><input id="qdMachineId" placeholder="auth.machine-id（可选）" autocomplete="off" spellcheck="false"></div>
          <p class="nv-tip">国际版桌面端：<code>runtime-info.exe 3 --account-stdin</code>；国内版把 <code>3</code> 换成 <code>0</code>，stdin 传 <code>{"account":"&lt;该账号 uid&gt;"}</code>。Token 与 Type 必须成对，保存后立即生效，不用改 Cloudflare 变量。</p>
          <p class="nv-tip" id="qdMachineState">—</p>
        </section>
      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="qdMachineMsg"></span>
        <button type="button" id="qdMachineClear">清除</button>
        <button type="button" class="pri" id="qdMachineSave">保存</button>
      </div>
    </div>
  </div>

  <!-- 账号备份导出 / 导入 -->
  <div class="nv-mask" id="backupModal" hidden>
    <div class="nv-card">
      <div class="nv-head">
        <h3>账号备份 · 加密导出 / 导入</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="backupClose">×</button>
      </div>
      <div class="nv-body">
        <section class="nv-sec">
          <p class="nv-tip">导出文件包含完整账号凭据（令牌 / Cookie），使用你输入的备份口令加密（PBKDF2 + AES-GCM）。导入到其它部署时输入同一口令即可，不依赖 MASTER_KEY。</p>
          <div class="nv-row"><span>备份口令</span><input id="backupPass" type="password" placeholder="至少 12 个字符，含两类字符" autocomplete="new-password"><button type="button" id="backupGen">随机生成</button></div>
          <div class="nv-row"><span>备份文件</span><input id="backupFile" type="file" accept=".json,application/json"></div>
          <p class="nv-tip">导入按账号 ID 覆盖写入；重复导入同一份备份是幂等的。导入后刷新列表即可看到账号。</p>
        </section>
        <section class="nv-sec">
          <p class="nv-tip">主密钥迁移：先把旧密钥填进 <code>MASTER_KEY_OLD</code>，再部署新 <code>MASTER_KEY</code>，然后点下面的按钮把数据迁移到新密钥。迁移完成后删除 <code>MASTER_KEY_OLD</code>。</p>
          <div class="nv-row"><span></span><button type="button" id="rekeyBtn">预览迁移范围</button></div>
        </section>
      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="backupMsg"></span>
        <button type="button" id="backupExport">导出备份</button>
        <button type="button" class="pri" id="backupImport">导入备份</button>
      </div>
    </div>
  </div>

  <!-- 登录设备管理 -->
  <div class="nv-mask" id="sessionsModal" hidden>
    <div class="nv-card card-w460">
      <div class="nv-head">
        <h3>登录设备</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="sessionsClose">×</button>
      </div>
      <div class="nv-body">
        <p class="nv-tip">每个设备登录后会在这里登记。踢掉后该设备立即失效（其它边缘节点最多约 15 秒完成同步），需要重新输入密码。点「退出」会让所有设备下线。</p>
        <div id="sessionsList" class="sessions-list"></div>
      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="sessionsMsg"></span>
        <button type="button" id="sessionsRefresh">刷新</button>
      </div>
    </div>
  </div>

  <!-- 通用确认 / 长文本输入（替代原生 confirm/prompt） -->
  <div class="nv-mask" id="uiModal" hidden>
    <div class="nv-card card-w460">
      <div class="nv-head">
        <h3 id="uiModalTitle">提示</h3>
        <button type="button" class="nv-x" aria-label="关闭" id="uiModalClose">×</button>
      </div>
      <div class="nv-body">
        <p class="nv-tip pre-wrap" id="uiModalText"></p>
        <textarea id="uiModalInput" aria-label="输入内容" spellcheck="false" class="ui-textarea"></textarea>
      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="uiModalMsg"></span>
        <button type="button" id="uiModalCancel">取消</button>
        <button type="button" class="pri" id="uiModalOk">确定</button>
      </div>
    </div>
  </div>

<!-- 右键菜单 -->
<div class="ctx-menu" id="ctxMenu" role="menu" aria-label="账号操作" hidden>
  <div class="ctx-label" id="ctxLabel"></div>
  <button class="ctx-item" role="menuitem" id="ctxSign"><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>签到</button>
  <button class="ctx-item" role="menuitem" id="ctxResign"><svg viewBox="0 0 24 24"><path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>强制重签</button>
  <button class="ctx-item" role="menuitem" id="ctxAuto" hidden><svg viewBox="0 0 24 24"><rect x="1" y="5" width="22" height="14" rx="7"/><circle cx="16" cy="12" r="3"/></svg><span id="ctxAutoText">开启自动领取</span></button>
  <button class="ctx-item" role="menuitem" id="ctxInfo"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>账户信息</button>
  <button class="ctx-item" role="menuitem" id="ctxRename"><svg viewBox="0 0 24 24"><path d="M4 20h3.6L19 8.6a2.2 2.2 0 0 0-3.1-3.1L4.5 16.9V20z"/></svg>修改备注</button>
  <div class="ctx-sep"></div>
  <button class="ctx-item" role="menuitem" id="ctxCopy"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>复制账号名</button>
  <div class="ctx-sep"></div>
  <button class="ctx-item danger" id="ctxDelete" role="menuitem"><svg viewBox="0 0 24 24"><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>删除账号</button>
</div>


<script src="/app.js" defer></script>
</body>
</html>`;

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/* 路由索引（保持单文件下的线性 if 分发，只做导航；详细实现见对应分组）：
 *   页面与静态：GET /、/index.html、/app.css、/app.js、/favicon.svg、/favicon.ico、
 *              /apple-touch-icon.png、/health、/qq/openid-helper.mjs(.sha256)
 *   登录与会话：POST /api/ping、GET /api/session、POST /api/logout、
 *              GET /api/sessions、POST /api/sessions/revoke
 *   版本与维护：GET /api/version（需登录，guardAdmin）、POST /api/maintenance/rekey、
 *              GET /api/stats、POST /api/accounts/export、POST /api/accounts/import、
 *              POST /api/accounts/enable
 *   通知与任务：GET/POST /api/notify、POST /api/notify/test、POST /cron、
 *              POST /api/run-all、POST /api/jobs/<id>/advance、GET /api/jobs/<id>
 *   平台前缀：/{trae,wb,qoder,doubao,mm}/api/* 转发到对应平台模块；
 *              内部 HMAC 令牌只允许 POST /api/run-one 与 POST /api/run-batch
 */

const SELF_ORIGIN_KEY = '__self_origin__';
const SELF_ORIGIN_TTL_SEC = 7 * 86400;
let _selfOriginCleared = false;

/** 自学习 origin 只接受 https（本地开发允许 http://localhost / 127.0.0.1）且不带账号密码 */
function normalizeSelfOrigin(value) {
  try {
    const u = new URL(String(value || '').trim());
    if (u.username || u.password) return '';
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return '';
    return u.origin;
  } catch {
    return '';
  }
}

/** 自学习 origin 存 {origin, at}：过期（默认 7 天）或格式非法都当作没有 */
function readSelfOriginValue(raw) {
  if (!raw) return '';
  try {
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object') return '';
    const at = Number(d.at || 0);
    if (!at || Date.now() - at > SELF_ORIGIN_TTL_SEC * 1000) return '';
    return normalizeSelfOrigin(d.origin);
  } catch {
    // 旧版裸字符串没有时间戳，按过期处理；cron 会退回模块内联执行，不会把令牌发到未知主机
    return '';
  }
}

/** 登录成功后学习自身 origin，供 Cron 自请求使用；WORKER_URL 优先，最多每天续期一次 TTL。 */
function rememberSelfOrigin(env, ctx, origin) {
  if (!env.KV || String(env.WORKER_URL || '').trim()) return;
  const clean = normalizeSelfOrigin(origin);
  if (!clean) return;
  ctx.waitUntil((async () => {
    try {
      const raw = await env.KV.get(SELF_ORIGIN_KEY);
      let cur = '';
      let ageMs = Infinity;
      try {
        const d = JSON.parse(raw || 'null');
        if (d && typeof d === 'object') {
          ageMs = Date.now() - Number(d.at || 0);
          if (normalizeSelfOrigin(d.origin) === clean) cur = clean;
        }
      } catch { /* 旧格式按需要重写 */ }
      // 以前「内容相同就不写」会让 KV 键在首次登录 7 天后自然过期：只要一周没打开
      // 控制台，Cron 就失去 origin 只能本地处理首批账号。改成超过 1 天就续写一次。
      if (cur === clean && ageMs >= 0 && ageMs < 86400 * 1000) return;
      await env.KV.put(SELF_ORIGIN_KEY, JSON.stringify({ origin: clean, at: Date.now() }), {
        expirationTtl: SELF_ORIGIN_TTL_SEC,
      });
    } catch (e) {
      /* 记不上不影响本次请求 */
      warnThrottled(env, 'self_origin.remember', 'self_origin.remember_failed', e);
    }
  })());
}

/**
 * CSRF 纵深防御（SameSite=Strict 之外的第二道闸门）。
 * 只看浏览器一定会带的头：非浏览器客户端（curl、外部调度器、Worker 自请求）不带
 * Sec-Fetch-Site / Origin，因此不会被误伤。
 * 返回 null 表示放行，否则返回拒绝原因。
 */
const FORM_CONTENT_TYPES = new Set([
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
]);

function checkCrossSite(request, url) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') {
    return '跨站请求被拒绝（Sec-Fetch-Site: ' + site + '）';
  }
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) {
    return '跨站请求被拒绝（Origin 不匹配）';
  }
  // 跨站 HTML 表单只能发出这三种 Content-Type，直接拒掉
  const ct = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ct && FORM_CONTENT_TYPES.has(ct)) {
    return '写接口只接受 application/json';
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    // 所有非安全方法都要过 CSRF 闸门：目前 Cookie 是 SameSite=Strict 能挡住跨站，
    // 但一旦有人为了外链跳转把 Cookie 放宽成 Lax，所有写接口会立刻暴露。
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const denied = checkCrossSite(request, url);
      if (denied) return json({ error: denied }, 403);
    }

    // 请求体上限：所有写接口共用，避免超大 body 直接进 JSON 解析。
    // Content-Length 缺失（chunked）时交给 readBody 流式限长；存在但不是合法数字时直接拒绝，
    // 否则 NaN > 上限 恒为 false，预检查会被静默绕过。
    const clHeader = request.headers.get('Content-Length');
    if (clHeader !== null) {
      const contentLength = Number(clHeader);
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        return json({ error: 'Content-Length 不合法' }, 400);
      }
      if (contentLength > MAX_BODY_BYTES) {
        return json({ error: '请求体过大（上限 1MB）' }, 413);
      }
    }

    // 只在管理员鉴权通过时记录 origin，避免未鉴权请求（/health、favicon、爬虫）污染
    // __self_origin__；配置了 WORKER_URL 时以它为准，不读也不写这个 KV 键。
    if (env.KV) {
      if (String(env.WORKER_URL || '').trim()) {
        // 配置 WORKER_URL 时清掉旧的自学习值：否则以后删掉 WORKER_URL 会复活一个过期 origin
        if (!_selfOriginCleared) {
          _selfOriginCleared = true;
          ctx.waitUntil(env.KV.delete(SELF_ORIGIN_KEY).catch(() => {}));
        }
      } else {
        const given =
          request.headers.get('X-Admin-Token') ||
          (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
        if (env.ADMIN_TOKEN && safeEqual(given, env.ADMIN_TOKEN)) {
          rememberSelfOrigin(env, ctx, url.origin);
        }
      }
    }

    try {
      // 站点图标：不需要登录，允许浏览器长缓存
      if (path === '/favicon.svg') {
        return new Response(FAVICON_SVG, {
          headers: securityHeaders({
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=604800',
          }),
        });
      }
      if (path === '/favicon.ico') return redirectResponse(url.origin + '/favicon.svg');
      if (path === '/apple-touch-icon.png') {
        return new Response(appleIcon(), {
          headers: securityHeaders({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' }),
        });
      }

      // 存活检查：故意不鉴权，任何探针都能打；只回一个 ok，不含版本、配置或环境信息
      if (path === '/health') {
        return new Response('ok', {
          headers: securityHeaders({ 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }),
        });
      }

      if (path === '/app.css') return assetResponse(pageAssets().css, 'text/css; charset=utf-8', request);
      if (path === '/app.js') return assetResponse(pageAssets().js, 'text/javascript; charset=utf-8', request);

      if (path === '/' || path === '/index.html') {
        const etag = '"' + pageEtag() + '"';
        if (request.headers.get('If-None-Match') === etag) {
          return new Response(null, { status: 304, headers: securityHeaders({ ETag: etag }) });
        }
        return htmlResponse(pageAssets().html);
      }

      if (path === '/cron') {
        if (method !== 'POST') return json({ error: '请使用 POST' }, 405);
        const c = requireCron(request, env);
        if (!c.ok) {
          // CRON_SECRET 与登录口令一样是共享秘密：失败必须进入同一失败桶并消耗边缘限流，
          // 否则 /cron 就是一条不计数的爆破通道（审计第 14 条）。
          // 未配置 CRON_SECRET 是部署错误（500），不做计数，避免匿名流量把它当爆破刷。
          if (String(env.CRON_SECRET || '')) {
            const ip = request.headers.get('CF-Connecting-IP') || '';
            const edge = await edgeLoginLimit(env, ip);
            if (edge.blocked) return json({ error: '尝试过多，请稍后重试' }, 429);
            const rl = await checkLoginRate(env, ip);
            if (rl.blocked) {
              return json({ error: `尝试过多，请 ${rl.retryAfter} 秒后重试` }, 429);
            }
            const rec = await recordLoginFailure(env, ip);
            await sendLoginAlertThrottled(env, ctx, ip, rec);
          }
          return c.res;
        }
        // 外部调度器（cron-job.org / GitHub Actions / curl）通常 30~60 秒就超时：
        // 同步跑完再返回，账号多时客户端会先断开。改成后台分步任务 + 立即 202：
        // waitUntil 预算内由驱动循环连续推进多步，仍未定稿则交给每 2 分钟的恢复 Cron 接着跑，
        // 直到所有账号都拿到结果（或明确未完成）才定稿写 system:cron:last 并发通知。
        rememberSelfOrigin(env, ctx, url.origin);
        ctx.waitUntil((async () => {
          try {
            const jobId = await startRunAllJob(env, { force: false, source: 'cron', cron: 'external' });
            if (!jobId) {
              // 没绑定 KV：退回旧的一次性运行（单步）
              await runCronJob(env, 'external', ctx, { deadline: Date.now() + Math.min(runBudgetMs(env), 25000) });
              return;
            }
            const job = await driveRunAllJob(env, url.origin, jobId, ctx, { maxMs: RUN_JOB_DRIVE_MAX_MS });
            if (job && job.status === 'running') {
              logEvent(env, 'info', 'cron.resume_pending', { jobId, cron: 'external' });
            }
          } catch (e) {
            logError(env, 'cron.external_failed', e, {});
          }
        })());
        return json({ accepted: true }, 202);
      }

      // 扫码登录只保留已鉴权的 /trae/api/login/claim（粘贴回调地址）；
      // 未鉴权的 /oauth/callback 已移除，避免账号注入与 host SSRF。

      if (path === '/api/ping') {
        // 登录接口只接受 POST：避免密码出现在 GET 查询/日志/代理缓存场景（Cookie 探测走 /api/session）
        if (method !== 'POST') return json({ error: '登录接口请使用 POST' }, 405);
        // 登录接口在鉴权前只接受很小的 JSON；大包直接拒绝，避免先把内存读满再丢弃。
        // header 缺失或不可信（chunked）时由 readBody 的流式上限兜底。
        const cl = Number(request.headers.get('content-length') || 0);
        if (Number.isFinite(cl) && cl > 64 * 1024) {
          return json({ error: '登录请求体过大' }, 413);
        }
        const ip = request.headers.get('CF-Connecting-IP') || '';
        // 已持有有效会话的请求不受 IP 限流影响：避免同 NAT 下其他人的失败连坐管理员。
        const preSession = await checkAdmin(request, env);
        if (preSession.ok) {
          rememberSelfOrigin(env, ctx, url.origin);
          return json({ ok: true, via: preSession.via });
        }
        const rl = await checkLoginRate(env, ip);
        if (rl.blocked) return json({ error: `登录尝试过多，请 ${rl.retryAfter} 秒后重试` }, 429);
        const body = await readBody(request, 64 * 1024);
        if (!body) return json({ error: '登录请求体格式错误' }, 400);
        const pwd = String(body.password || '');
        // Header 里的 X-Admin-Token / Authorization 也是密码候选：
        // 之前只对 POST body 计限流，GET + Header 可以无限猜 ADMIN_TOKEN。
        const headerPwd = String(
          request.headers.get('X-Admin-Token') ||
          (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
          ''
        ).trim();
        const triedPassword = !!(pwd || headerPwd);
        // 只对真正提交密码的请求计边缘限流，避免页面刷新（纯 Cookie 探测）消耗配额
        if (triedPassword) {
          const edge = await edgeLoginLimit(env, ip);
          if (edge.blocked) return json({ error: '登录尝试过多，请稍后重试' }, 429);
        }
        const isPassword =
          (pwd && env.ADMIN_TOKEN && safeEqual(pwd, env.ADMIN_TOKEN)) ||
          (headerPwd && env.ADMIN_TOKEN && safeEqual(headerPwd, env.ADMIN_TOKEN));
        if (!isPassword) {
          const a = await checkAdmin(request, env);
          if (!a.ok) {
            // 只有确实提交了密码（body 或 Header）的失败才进入密码错误桶；
            // 未鉴权 GET / 空密码 / 纯 Cookie 探测不应能被跨站请求用来锁死管理员。
            if (triedPassword) {
              logEvent(env, 'warn', 'login.failed', { ip: rateLimitIp(ip) });
              const rec = await recordLoginFailure(env, ip);
              await sendLoginAlertThrottled(env, ctx, ip, rec);
            }
            return json({ error: triedPassword ? '登录密码不正确' : '请输入登录密码' }, 401);
          }
          await clearLoginRate(env, ip);
          rememberSelfOrigin(env, ctx, url.origin);
          return json({ ok: true, via: a.via });
        }
        logEvent(env, 'info', 'login.success', { ip: rateLimitIp(ip) });
        let s;
        try {
          s = await signSession(env, SESSION_TTL, request.headers.get('user-agent') || '');
        } catch (e) {
          logEvent(env, 'error', 'session.register_failed', {
            error: String((e && e.message) || e),
          });
          return json({ error: '登录会话登记失败，请稍后重试' }, 503);
        }
        await clearLoginRate(env, ip);
        rememberSelfOrigin(env, ctx, url.origin);
        return json({ ok: true, exp: s.exp, sid: s.sid }, 200, {
          'Set-Cookie': sessionCookie(s.token, { secure: url.protocol === 'https:' }),
        });
      }

      // 页面加载时用 Cookie 判断是否还登录着；不记录失败次数，避免刷新把用户锁死
      if (path === '/api/session' && method === 'GET') {
        const a = await checkAdmin(request, env);
        if (a.ok) rememberSelfOrigin(env, ctx, url.origin);
        return a.ok ? json({ ok: true, via: a.via }) : json({ ok: false }, 401);
      }

      // 登出：全局吊销水位，所有已签发会话立即失效
      if (path === '/api/logout' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        try {
          await revokeSessions(env);
        } catch (e) {
          logEvent(env, 'error', 'session.logout_failed', {
            error: String((e && e.message) || e).slice(0, 200),
          });
          // 吊销没有真正落盘：不返回成功、也不清 Cookie，操作者可以立即重试
          return json({ error: '注销未完成，请重试' }, 503);
        }
        return json({ ok: true }, 200, {
          'Set-Cookie': sessionCookie('', { secure: url.protocol === 'https:', clear: true }),
        });
      }

      // 会话列表：展示当前所有活跃设备，可单独踢掉某个设备（FUNC-08）
      if (path === '/api/sessions' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        if (!env.KV) return json({ sessions: [], current: '' });
        const current = cookieValue(request, url.protocol === 'https:' ? '__Host-sid' : 'sid');
        let currentSid = '';
        try {
          const d = JSON.parse(_dec.decode(b64urlDecode(String(current).split('.')[0])));
          currentSid = String(d.sid || '');
        } catch { /* 解不出就当不知道当前会话 */ }
        const sessions = [];
        const floor = await sessionFloor(env).catch(() => 0);
        const now = Date.now();
        let cursor;
        try {
          do {
            const r = await env.KV.list({ prefix: 'session:dev:', cursor });
            for (const k of r.keys) {
              const sid = String(k.name).slice('session:dev:'.length);
              // 优先用 list 返回的 metadata，避免逐个 get 的 N+1 串行读；老记录没有 metadata 再回退读值
              let d = k.metadata && typeof k.metadata === 'object' ? k.metadata : null;
              if (!d) {
                const raw = await env.KV.get(k.name).catch(() => null);
                if (!raw) continue;
                try { d = JSON.parse(raw); } catch { continue; }
              }
              // 过滤已过期或早于全局吊销水位的会话
              if (Number(d.exp || 0) <= now || Number(d.iat || 0) < floor) continue;
              sessions.push({ sid, iat: d.iat, exp: d.exp, ua: d.ua || '', current: sid === currentSid });
            }
            cursor = r.list_complete ? null : r.cursor;
          } while (cursor);
        } catch (e) { /* 列表失败返回空 */
          warnThrottled(env, 'sessions.list_failed', 'sessions.list_failed', e);
        }
        sessions.sort((x, y) => (y.current ? 1 : 0) - (x.current ? 1 : 0) || y.iat - x.iat);
        return json({ sessions, current: currentSid });
      }

      // 踢掉指定设备的会话（不影响其它设备）
      if (path === '/api/sessions/revoke' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        const sid = String(body.sid || '').trim();
        if (!sid) return json({ error: '缺少 sid' }, 400);
        if (!/^[0-9a-f]{16}$/.test(sid)) return json({ error: 'sid 格式不正确' }, 400);
        if (env.KV) {
          try {
            await env.KV.delete('session:dev:' + sid);
            invalidateSessionDev(env, sid);
          } catch (e) {
            logEvent(env, 'error', 'session.revoke_failed', {
              sid,
              error: String((e && e.message) || e).slice(0, 200),
            });
            // 删除失败时不能假装已踢掉：返回 5xx，操作者可重试
            return json({ error: '吊销未完成，请重试' }, 503);
          }
        }
        logEvent(env, 'info', 'session.revoke', { sid });
        return json({ ok: true, revoked: sid });
      }

      // 积分统计：只读 KV 里的按日记录，不触发任何平台请求
      if (path === '/api/stats' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        try {
          return json(await buildStats(env, url.searchParams.get('days')));
        } catch (e) {
          logEvent(env, 'error', 'stats.exception', { error: String(e && e.message || e) });
          return json({ error: '服务器内部错误' }, 500);
        }
      }

      // 上游版本核对：接口突然不认请求时，先确认线上跑的是哪一版、用的是哪个客户端版本号
      // 鉴权边界：与其它管理接口一致必须有效会话（guardAdmin）；匿名无凭据直接 401 且不查 KV；
      // 无效会话只做限流检查（不计入密码失败桶与边缘限流桶）。
      if (path === '/api/version' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const keyMin = { ADMIN_TOKEN: 20, CRON_SECRET: 12, INTERNAL_SECRET: 12, SESSION_SECRET: 12 };
        const weak = [];
        const seenSecrets = new Map();
        for (const k of Object.keys(keyMin)) {
          const v = String(env[k] || '');
          if (!v) continue;
          const low = v.toLowerCase();
          // 登录口令是唯一能直接进控制台的因子，阈值提高到 20；同时拦住全同字符、纯数字与常见弱口令
          const guessable = /^(.)\1+$/.test(v) || /^\d+$/.test(v)
            || ['admin', 'admin123', 'password', '123456', '12345678', '1234567890', 'changeme', 'secret', 'test', 'test1234'].includes(low);
          if (v.length < keyMin[k]) weak.push(k + ' 长度不足（建议 ≥' + keyMin[k] + '）');
          else if (guessable) weak.push(k + ' 可猜测/熵不足');
          if (seenSecrets.has(v)) weak.push(k + ' 与 ' + seenSecrets.get(v) + ' 复用同一值');
          else seenSecrets.set(v, k);
        }
        const warnings = [];
        if (weak.length) {
          warnings.push('密钥存在风险，建议各自换成独立的高熵随机值：' + weak.join('、'));
        }
        const fallback = ['INTERNAL_SECRET', 'SESSION_SECRET'].filter((k) => !String(env[k] || '').trim());
        if (fallback.length) {
          const kdfIter = kdfIterations(env);
          warnings.push('未配置 ' + fallback.join('、') + '：会回退到 ADMIN_TOKEN，一个口令同时承担登录、会话签名与内部调用三种用途；回退路径每次冷启动需在 isolate 内执行 ' + kdfIter + ' 次 PBKDF2-SHA256，免费版 10ms CPU 限额下可能触发 1102。请分别配置独立的随机密钥（≥12 位）；如暂时无法配置，可设 KDF_ITERATIONS=30000 降低回退开销');
        }
        if (env.KDF_ITERATIONS != null && String(env.KDF_ITERATIONS).trim() !== '') {
          const n = Number(env.KDF_ITERATIONS);
          if (!Number.isFinite(n)) warnings.push('KDF_ITERATIONS 不是有效数字，回退路径已按默认 ' + KDF_ITER_DEFAULT + ' 处理');
          else if (n < 10000 || n > 200000) warnings.push('KDF_ITERATIONS 超出 10000–200000，回退路径已钳制到 ' + kdfIterations(env));
        }
        if (env.BACKUP_KDF_ITERATIONS != null && String(env.BACKUP_KDF_ITERATIONS).trim() !== '') {
          const n = Number(env.BACKUP_KDF_ITERATIONS);
          if (!Number.isFinite(n)) warnings.push('BACKUP_KDF_ITERATIONS 不是有效数字，备份加解密已按默认 ' + BACKUP_KDF_ITERATIONS + ' 处理');
          else if (n < BACKUP_KDF_MIN_ITERATIONS || n > BACKUP_KDF_MAX_ITERATIONS) warnings.push('BACKUP_KDF_ITERATIONS 超出 ' + BACKUP_KDF_MIN_ITERATIONS + '–' + BACKUP_KDF_MAX_ITERATIONS + '，备份导出已钳制到 ' + backupIterations(env) + '（免费版 10ms CPU 下默认值偏高时可降到 30000）');
        }
        if (!(env.LOGIN_LIMITER && typeof env.LOGIN_LIMITER.limit === 'function')) {
          warnings.push('未配置 LOGIN_LIMITER 边缘限流：登录防爆破只依赖最终一致的 KV 计数，跨边缘并发可以多试几次');
        }
        const cronRaw = String(env.CRON_PLATFORMS || '').trim();
        if (!cronRaw) {
          warnings.push('未配置 CRON_PLATFORMS：Qoder 专属 Cron 仍按硬编码 "20 2 * * *" 判断，改了 Cron 表达式会导致所有平台全跑');
        }
        const hasSelfBinding = !!(env.SELF && typeof env.SELF.fetch === 'function');
        if (!hasSelfBinding) {
          warnings.push('未绑定 SELF Service Binding：如果也没在 Dashboard 的 Compatibility flags 里开启 global_fetch_strictly_public，批量签到的分片自请求会被平台拒绝（1042），只能本地处理每平台首批账号。若域名开启了 Cloudflare Access / WAF，global_fetch_strictly_public 无法绕过，必须绑定 SELF（Variable name=SELF, Service=本 Worker）。注意：SELF 调用不经过公网，但仍计入 Worker 子请求与调用次数配额（单次调用最多 32 次 Worker 调用）');
        }
        let lastCron = null;
        try {
          const raw = env.KV ? await env.KV.get('system:cron:last') : null;
          if (raw) lastCron = JSON.parse(raw);
        } catch { /* 状态读不到不影响版本接口 */ }
        return json({
          build: BUILD,
          // 前端 CSS/JS 内容哈希：不依赖手工改 BUILD 也能确认线上资源是不是最新
          assetsVer: pageAssets().ver.slice(0, 12),
          upstream: effectiveVersions(env),
          lastCron,
          keyRotation: {
            currentKey: !!String(env.MASTER_KEY || '').trim(),
            oldKeys: oldMasterKeys(env).length,
          },
          metrics: {
            enabled: !!(env.METRICS && typeof env.METRICS.writeDataPoint === 'function'),
          },
          selfRequest: {
            // false 时批量签到只能靠公网回环自请求，远程部署上大概率被平台拦掉
            binding: hasSelfBinding,
          },
          warnings,
          overrides: {
            qoder: ['QODER_CLIENT_VERSION', 'QODER_CLIENT_VERSION_CN', 'QODER_CLIENT_VERSION_INTL'],
            doubao: ['无：账号记录里的旧 clientVersion 已忽略，统一用 UPSTREAM_VERSIONS.doubao'],
            trae: ['无：客户端升级后需要改 UPSTREAM_VERSIONS.trae'],
            minimax: ['MINIMAX_DESKTOP_VERSION'],
          },
          cronPlatforms: {
            configured: !!cronRaw,
            // 回显当前映射，改 Cron 表达式时能立刻看出哪个 Cron 会跑哪些平台
            map: (() => {
              if (!cronRaw) return { '20 2 * * *': ['qoder'] };
              try { return JSON.parse(cronRaw); } catch { return null; }
            })(),
          },
        });
      }

      if (path === '/api/maintenance/rekey' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        // 必须显式确认，避免误触；默认 dryRun，只有 dryRun:false 才真正写回
        if (String(body.confirm || '') !== 'REKEY') {
          return json({ error: '请传 {"confirm":"REKEY"} 确认密钥迁移' }, 400);
        }
        if (masterKeyCandidates(env).length < 2) {
          return json({ error: '未配置 MASTER_KEY_OLD：先把旧密钥填进去，再部署新的 MASTER_KEY' }, 400);
        }
        try {
          const r = await migrateMasterKey(env, { dryRun: body.dryRun !== false });
          if (body.dryRun === false) logEvent(env, 'info', 'rekey.done', { platforms: r.platforms, notify: r.notify });
          return json(r);
        } catch (e) {
          logEvent(env, 'error', 'rekey.exception', { error: String(e && e.message || e) });
          return json({ error: '密钥迁移失败，详见日志' }, 500);
        }
      }

      if (path === '/api/accounts/export' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        if (!backupPassphraseOk(body.passphrase)) {
          return json({ error: '备份口令至少 12 个字符，且要包含两类字符（字母 / 数字 / 符号）' }, 400);
        }
        const accounts = await exportAllAccounts(env);
        const counts = {};
        for (const [k, v] of Object.entries(accounts)) counts[k] = v.length;
        const envelope = await encryptBackup({
          format: 'signin-accounts',
          createdAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
          accounts,
        }, String(body.passphrase), backupIterations(env));
        logEvent(env, 'info', 'accounts.export', { counts });
        return json({ ...envelope, counts });
      }

      if (path === '/api/accounts/import' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        // 暂存会话：首批发 payload+口令，服务端解密后把明文账号包用服务端密钥加密暂存 15 分钟，
        // 后续批次只带 importId（不再重复上传整包、不再重复 6 万次 PBKDF2）；不落明文令牌。
        const sid = String(body.importId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        let payload = null;
        let stageId = '';
        if (sid && body.dryRun !== true) {
          if (!env.KV) return json({ error: '未绑定 KV' }, 500);
          const rawStage = await env.KV.get(IMPORT_SESSION_PREFIX + sid).catch(() => null);
          if (!rawStage) return json({ error: '导入会话已过期，请重新导入' }, 400);
          try {
            payload = await decryptBackup(JSON.parse(rawStage), importSessionPass(env));
          } catch {
            return json({ error: '导入会话无效，请重新导入' }, 400);
          }
          stageId = sid;
        } else {
          if (!backupPassphraseLenOk(body.passphrase)) {
            return json({ error: '请输入备份口令（6-128 个字符）' }, 400);
          }
          let envelope = body.payload;
          if (typeof envelope === 'string') {
            try { envelope = JSON.parse(envelope); } catch { envelope = null; }
          }
          if (!envelope || typeof envelope !== 'object') {
            return json({ error: '缺少备份内容' }, 400);
          }
          try {
            payload = await decryptBackup(envelope, String(body.passphrase));
          } catch (e) {
            return json({ error: '备份解密失败：' + friendlyError(e) }, 400);
          }
          if (body.dryRun !== true && env.KV) {
            stageId = randomHex(12);
            const envStage = await encryptBackup(payload, importSessionPass(env), BACKUP_KDF_MIN_ITERATIONS);
            await env.KV.put(IMPORT_SESSION_PREFIX + stageId, JSON.stringify(envStage), { expirationTtl: IMPORT_SESSION_TTL }).catch(() => null);
          }
        }
        const result = await importAllAccounts(env, payload.accounts, {
          dryRun: body.dryRun === true,
          offset: Math.max(0, Number(body.offset) || 0),
          limit: Math.max(1, Math.min(Number(body.limit) || IMPORT_BATCH, IMPORT_BATCH)),
          overwriteMeta: body.overwriteMeta === true,
          allowRestoreDeleted: body.allowRestoreDeleted === true,
        });
        if (body.dryRun !== true) {
          if (stageId && result.next == null && env.KV) {
            await env.KV.delete(IMPORT_SESSION_PREFIX + stageId).catch(() => null);
            stageId = '';
          }
          logEvent(env, 'info', 'accounts.import', { offset: result.offset, processed: result.processed, platforms: result.platforms, partial: !!result.partial });
        }
        return json({ ok: true, ...result, ...(stageId ? { importId: stageId } : {}) });
      }

      if (path === '/api/accounts/enable' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        if (typeof body.enabled !== 'boolean') {
          return json({ error: '缺少 enabled（true/false）' }, 400);
        }
        const en = await setAllAccountsEnabled(env, ctx, body.enabled, {
          cursors: body.cursors && typeof body.cursors === 'object' ? body.cursors : {},
          limit: body.limit,
        });
        logEvent(env, 'info', body.enabled ? 'accounts.enable_all' : 'accounts.disable_all', { done: en.done });
        return json({ ok: true, enabled: body.enabled, platforms: en.platforms, cursors: en.cursors, done: en.done });
      }

      if (path === '/api/run-all' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        if (!env.KV) return json({ error: '未绑定 KV' }, 500);
        const force = url.searchParams.get('force') === '1';
        // 后台分步任务 + 立即 202：HTTP waitUntil 在 CF 上只有约 30s 墙钟，
        // 单次不可能跑完几十个账号。这里只创建/合并任务并在 waitUntil 预算内循环推进多步；
        // 仍未定稿的任务由每 2 分钟的恢复 Cron 接着跑完，页面轮询只读快照、不承担推进职责。
        const jobId = await startRunAllJob(env, { force, source: 'ui' });
        ctx.waitUntil(
          driveRunAllJob(env, url.origin, jobId, ctx, { maxMs: RUN_JOB_DRIVE_MAX_MS }).catch((e) => {
            logError(env, 'runall.step_failed', e, { jobId });
          })
        );
        return json({ accepted: true, jobId }, 202);
      }

      // 分步任务的同步推进入口：在本次请求内跑完一小步并返回任务快照（调试 / 运维用，不再自请求链）。
      if (path.startsWith('/api/jobs/') && path.endsWith('/advance') && method === 'POST') {
        const jobId = String(path.slice('/api/jobs/'.length, -'/advance'.length) || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!jobId) return json({ error: '缺少 jobId' }, 400);
        const a = await guardAdmin(request, env, { allowInternal: true });
        if (!a.ok) return a.res;
        if (!env.KV) return json({ error: '未绑定 KV' }, 500);
        const job = await advanceRunAllJob(env, url.origin, jobId, ctx);
        if (!job) return json({ accepted: false, busy: true }, 202);
        if (job.status !== 'running' && job.notifyPending) {
          await flushPendingNotify(env, jobId).catch(() => null);
        }
        return json(job);
      }

      if (path.startsWith('/api/jobs/') && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const jobId = String(path.slice('/api/jobs/'.length) || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!jobId) return json({ error: '缺少 jobId' }, 400);
        if (!env.KV) return json({ error: '未绑定 KV' }, 500);
        const raw = await env.KV.get('system:job:' + jobId).catch(() => null);
        if (!raw) return json({ error: '任务不存在或已过期' }, 404);
        let job;
        try {
          job = JSON.parse(raw);
        } catch {
          return json({ error: '任务记录损坏' }, 500);
        }
        // 纯只读快照：刷新页面、开多个标签页、关掉页面都不会创建任务或影响推进；
        // 推进由 /api/run-all 的 waitUntil 驱动循环与恢复 Cron 负责。
        // 唯一副作用是「已完成但通知仍 pending」时在后台补发一次通知（不推进任务、不重复推送）。
        if (job && job.status !== 'running' && job.notifyPending) {
          ctx.waitUntil(flushPendingNotify(env, jobId).catch(() => null));
        }
        return json(job);
      }

      // 本机脚本：用 WebSocket 抓 user_openid（不需要域名/备案）。
      // 故意不鉴权：脚本里没有任何密钥，AppSecret 由用户在本机运行时输入，
      // 下载这一步跨机器/跨终端都要能直接 curl，加登录反而没法用。
      if (path === '/qq/openid-helper.mjs' && method === 'GET') {
        return new Response(QQ_OPENID_HELPER, {
          headers: securityHeaders({
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
            'X-Content-SHA256': await openidHelperSha256(),
          }),
        });
      }

      // 脚本摘要：给用户一个可以自己比对的完整性依据（脚本本身不鉴权）
      if (path === '/qq/openid-helper.mjs.sha256' && method === 'GET') {
        return new Response(await openidHelperSha256(), {
          headers: securityHeaders({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }),
        });
      }

      // 通知配置：读（脱敏）/ 写
      if (path === '/api/notify' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        return json(await notifyConfigForUi(env));
      }

      if (path === '/api/notify' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        let prev;
        try {
          prev = await loadNotifyConfigStrict(env);
        } catch (e) {
          // MASTER_KEY 换过之后旧配置解不开：拒绝保存，避免把旧配置覆盖成默认值
          return json({ error: e.message || String(e) }, 409);
        }
        const pick = (next, key, fallback) => {
          const v = String(next?.[key] ?? '').trim();
          return v || String(fallback?.[key] ?? '');
        };
        const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
        const falsy = (v) => v === false || v === 0 || v === '0' || v === 'false';
        const boolIn = (next, key, fallback, def) => {
          // 以前只认 true / 'true'，传 1 会被静默当成 false
          if (next && next[key] !== undefined) return truthy(next[key]) ? true : falsy(next[key]) ? false : def;
          if (fallback && fallback[key] !== undefined) return !!fallback[key];
          return def;
        };
        const enabledIn = (next, fallback) => {
          if (next && next.enabled !== undefined) return next.enabled !== false;
          if (fallback && fallback.enabled !== undefined) return fallback.enabled !== false;
          return true;
        };

        const tIn = body.telegram || {};
        const qIn = body.qq || {};
        const bkIn = body.bark || {};
        const emIn = body.email || {};
        const limPick = (next, key, fallback, n) => pick(next, key, fallback).slice(0, n);

        const barkServer = limPick(bkIn, 'server', prev.bark, 512);
        if (barkServer && !isPublicHttpsUrl(barkServer)) {
          return json({ error: 'Bark 服务器必须是公网 https 地址（不能是 localhost / 内网 IP）' }, 400);
        }
        const emailFrom = limPick(emIn, 'from', prev.email, 256);
        const emailTo = limPick(emIn, 'to', prev.email, 256);
        if (emailFrom && !isEmailAddress(emailFrom)) return json({ error: '发件地址格式不正确' }, 400);
        if (emailTo && !isEmailAddress(emailTo)) return json({ error: '收件地址格式不正确' }, 400);

        const cfg = {
          telegram: {
            enabled: enabledIn(tIn, prev.telegram),
            token: limPick(tIn, 'token', prev.telegram, 512),
            chatId: limPick(tIn, 'chatId', prev.telegram, 128),
            onlyOnFailure: boolIn(tIn, 'onlyOnFailure', prev.telegram, true),
          },
          qq: {
            enabled: enabledIn(qIn, prev.qq),
            appId: limPick(qIn, 'appId', prev.qq, 128),
            secret: limPick(qIn, 'secret', prev.qq, 512),
            openid: limPick(qIn, 'openid', prev.qq, 256),
            // 前端旧版本不传 sandbox：undefined 时保留旧值，避免保存一次就把沙箱关掉
            sandbox: boolIn(qIn.sandbox, !!prev.qq?.sandbox),
            onlyOnFailure: boolIn(qIn, 'onlyOnFailure', prev.qq, true),
          },
          bark: {
            enabled: enabledIn(bkIn, prev.bark),
            server: barkServer,
            key: limPick(bkIn, 'key', prev.bark, 256),
            sound: limPick(bkIn, 'sound', prev.bark, 64),
            group: limPick(bkIn, 'group', prev.bark, 64),
            onlyOnFailure: boolIn(bkIn, 'onlyOnFailure', prev.bark, true),
          },
          email: {
            enabled: enabledIn(emIn, prev.email),
            accountId: limPick(emIn, 'accountId', prev.email, 128),
            apiToken: limPick(emIn, 'apiToken', prev.email, 512),
            from: emailFrom,
            fromName: limPick(emIn, 'fromName', prev.email, 64),
            to: emailTo,
            onlyOnFailure: boolIn(emIn, 'onlyOnFailure', prev.email, true),
          },
        };
        await saveNotifyConfig(env, cfg);

        const ch = await notifyChannels(env);
        return json({ ok: true, channels: Object.keys(ch) });
      }

      // 按当前环境变量发一条示例通知，用来验证配置对不对（不用等定时任务）
      if (path === '/api/notify/test' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const ch = await notifyChannels(env);
        const only = String(new URL(request.url).searchParams.get('channel') || '').trim();
        if (only && !ch[only]) {
          return json({ error: '指定渠道未配置：' + only }, 400);
        }
        if (!Object.keys(ch).length) {
          return json({ error: '还没有配置通知渠道：先在页面里把 Telegram、QQ 机器人、Bark 或邮箱填好' }, 400);
        }
        const demo = {
          at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
          trae: { results: [{ label: '示例账号', state: 'checked', msg: '+50 积分' }] },
          wb: { results: [{ label: '示例主号', state: 'skipped', msg: '今日已完成' }] },
          qoder: { results: [
            { label: '示例号', state: 'checked', msg: '领取成功 +100 credits' },
            { label: '示例失败号', state: 'error', msg: '签到失败 code=9074（示例，用来演示失败账户展示）' },
          ] },
          doubao: { results: [{ label: '示例豆包', state: 'checked', msg: '领取成功 +200 额度' }] },
          mm: { results: [{ label: '示例 MiniMax', state: 'checked', msg: '签到成功，+400 积分（第 1 天）' }] },
        };
        const r = await notifyRun(env, demo, only ? [only] : null);
        return json({ ...r, channels: only ? [only] : Object.keys(ch) });
      }

      // 平台命名空间：/trae/api/* → 模块内的 /api/*
      if (path === '/trae' || path === '/wb' || path === '/qoder' || path === '/doubao' || path === '/mm') {
        return redirectResponse(url.origin + '/');
      }
      // /cron 和「全部签到」走 runAll() 统一通知；手动单平台/单账号签到也在这里
      // 补一条失败通知（同一账号当天只推一次），否则页面里看到「签到失败」不会发 Bark。
      const PLATFORM_FORWARD = PLATFORM_KEYS.map((key) => ['/' + key + '/', PLATFORM_RUNTIME[key][0], PLATFORM_RUNTIME[key][1]]);
      for (const [prefix, mod, envFn] of PLATFORM_FORWARD) {
        if (!path.startsWith(prefix)) continue;
        const subPath = path.slice(prefix.length - 1) || '/';
        // 内部令牌只允许命中单账号/分片批量入口，不暴露给普通管理 API。
        const allowInternal = (subPath === '/api/run-one' || subPath === '/api/run-batch') && method === 'POST';
        const a = await guardAdmin(request, env, { allowInternal });
        if (!a.ok) return a.res;
        // 不再加外层账号锁：模块 run-one 已经在 runSigninLocked 里用账号锁串行化，
        // 外层锁键名不同、互不感知，只会多出 3~4 次 KV 写。
        // 转发时用进程内 Symbol 标记内部调用，不再把 ADMIN_TOKEN 明文塞进请求头。
        const res = await mod.fetch(repath(request, subPath), envFn(env), trustedCtx(ctx));
        const platform = prefix.replace(/^\/|\/$/g, '');
        // 手动签到失败同样要推送；run-batch 是内部分片，由 run-all/cron 汇总，不重复发
        if (method === 'POST' && (subPath === '/api/run' || subPath === '/api/run-one')) {
          try {
            // 先 clone 再交给 waitUntil：返回后原响应体会被消费，晚 clone 会抛异常
            ctx.waitUntil(notifyManualFailure(env, platform, res.clone()).catch(() => {}));
          } catch (e) {
            /* 通知是旁路，clone 失败不影响签到结果 */
            warnThrottled(env, 'notify.manual_clone', 'notify.manual_clone_failed', e, { platform });
          }
        }
        return res;
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      if (e && e.expose && e.status && e.status < 500) return json({ error: e.message }, e.status);
      // 未鉴权请求也能到这里：不要把内部错误原文回显出去，日志里保留完整堆栈
      logError(env, 'request.error', e, { method, path });
      return json({ error: '服务器内部错误' }, 500);
    }
  },

  /**
   * Cloudflare Cron Trigger：
   * - 与 CRON_RESUME_EXPR（默认每 2 分钟）匹配的恢复型 Cron：不创建新签到任务，
   *   只把仍在 running 的活动任务（页面触发或外部 /cron 触发的）在本次 scheduled 墙钟内继续推进；
   * - 其余 Cron 按 CRON_PLATFORMS 映射选择平台，创建/合并任务后在 scheduled 主体内循环推进，
   *   没跑完的留给下一次恢复 Cron 接着跑。
   */
  async scheduled(event, env, ctx) {
    const cron = String(event?.cron || '');
    ctx.waitUntil((async () => {
      try {
        if (!env || !env.KV) {
          await runCronJob(env, cron, ctx);
          return;
        }
        // 恢复型 Cron：只续跑已有任务，不创建新任务
        if (cron === CRON_RESUME_EXPR) {
          const active = String((await env.KV.get(RUN_JOB_ACTIVE_KEY)) || '');
          if (!active) return;
          const raw = await env.KV.get('system:job:' + active).catch(() => null);
          if (!raw) return;
          let job;
          try { job = JSON.parse(raw); } catch { return; }
          if (!job || job.status !== 'running') return;
          const origin = await resolveSelfOrigin(env);
          const done = await driveRunAllJob(env, origin, active, ctx, { maxMs: CRON_DRIVE_MAX_MS });
          if (done && done.status === 'running') {
            logEvent(env, 'warn', 'cron.resume_pending', { jobId: active, cron });
          }
          return;
        }
        // CRON_PLATFORMS 映射：null=全部平台；空数组=这条 Cron 什么都不跑（例如给外部调度预留）
        const keys = cronPlatforms(env, cron);
        if (Array.isArray(keys) && keys.length === 0) {
          logEvent(env, 'info', 'cron.skipped', { cron });
          return;
        }
        const origin = await resolveSelfOrigin(env);
        const jobId = await startRunAllJob(env, { force: false, source: 'cron', keys, cron });
        if (!jobId) {
          await runCronJob(env, cron, ctx);
          return;
        }
        const job = await driveRunAllJob(env, origin, jobId, ctx, { maxMs: CRON_DRIVE_MAX_MS });
        if (job && job.status === 'running') {
          logEvent(env, 'warn', 'cron.resume_pending', { jobId, cron });
        }
      } catch (e) {
        logError(env, 'cron.scheduled_failed', e, { cron });
        try {
          if (env && env.KV) {
            await env.KV.put('system:cron:last', JSON.stringify({
              at: Date.now(),
              cron,
              ok: false,
              error: String((e && e.message) || e).slice(0, 300),
            }), { expirationTtl: 7 * 86400 });
          }
        } catch { /* 状态写失败不影响 cron 本身 */ }
        recordMetric(env, 'cron', [cron, 'error'], [0]);
      }
    })());
  },
};

/* 仅给 node:test 用的内部函数出口；Cloudflare 运行时不会用到，不含任何密钥 */
export const __test = {
  b64encode,
  b64decode,
  jwtExp,
  safeEqual,
  isPublicHttpsUrl,
  isEmailAddress,
  clipNotifyText,
  tally,
  summarizeResult,
  buildStats,
  writeStatAllDay,
  md5Hex,
  _sealRecord,
  _openRecord,
  signSession,
  verifySession,
  revokeSessions,
  hashHex,
  sanitizeInspect,
  logEvent,
  recordMetric,
  runBudgetMs,
  runLockTtlMs,
  runBatchSize,
  runBatchTimeoutMs,
  runJobStepBudgetMs,
  normalizeJobKeys,
  mergeJobRow,
  mergeFailStreak,
  mergeStatState,
  redactNotifyError,
  rateLimitIp,
  readRawBounded,
  isRuntimeLimitError,
  normalizeSelfOrigin,
  readSelfOriginValue,
  nvSeal,
  nvOpen,
  nvOpenDetailed,
  masterKeyCandidates,
  oldMasterKeys,
  _openRecordWithKeys,
  encryptBackup,
  decryptBackup,
  exportAllAccounts,
  importAllAccounts,
  backupPassphraseOk,
  pageAssets,
  minifyCssSource,
  minifyJsSource,
  runPool,
  withKvLock,
  cronPlatforms,
  makePlatformKit,
  normalizeQrImage,
  // 性能缓存测试钩子（只暴露无密钥的内部函数）
  traeImportPrivateKey: Trae.__test.importPrivateKey,
  qoderMachineIdentityFor: Qoder.__test.machineIdentityFor,
};
