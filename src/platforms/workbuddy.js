/**
 * 模块二：WorkBuddy —— 扫码授权 / 令牌续期 / 签到
 */
import { UPSTREAM_VERSIONS } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { isPublicHttpsUrl } from '../core/notify.js';
import { hashHex } from '../lib/crypto.js';
import { _dec, b64urlDecode, bjDay, randomHex, randomId } from '../lib/encoding.js';
import { json, readBody } from '../lib/http.js';
import { friendlyError, isRuntimeLimitError, sanitizeInspect } from '../lib/log.js';
import { jwtExp, withKvLock } from '../lib/runtime.js';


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
      const text = await res.text();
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
  const locked = await withKvLock(env.WB_KV, 'add:' + hashHex(identity), () => persistAccountInner(env, args), 60000);
  if (locked.busy) throw new Error('正在添加同一个账号，请稍后重试');
  return locked.value;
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
    const done = await env.WB_KV.get(`login:done:${state}`);
    if (done) {
      try {
        const d = JSON.parse(done);
        return json({
          status: 'ok',
          id: d.id,
          label: d.label,
          region: d.region,
          ...(d.account ? { account: d.account } : {}),
        });
      } catch {
        /* 快照损坏就按过期处理 */
      }
    }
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
  await env.WB_KV.put(
    `login:done:${state}`,
    JSON.stringify({ id: acct.id, label: acct.label, region: region.key, account: snapshot }),
    { expirationTtl: 300 },
  ).catch(() => null);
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
    if (!domain) return json({ error: '域名格式不正确（只填主机名，如 www.workbuddy.ai）' }, 400);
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
  importAccount: (env, acct) => kit.putAccount(env, acct),
};
})();

export { WorkBuddy };
