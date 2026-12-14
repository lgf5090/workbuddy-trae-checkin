/**
 * 模块二：WorkBuddy —— 扫码授权 / 令牌续期 / 签到
 */
import { UPSTREAM_VERSIONS } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { hashHex } from '../lib/crypto.js';
import { _dec, b64urlDecode, randomId } from '../lib/encoding.js';
import { json, readBody } from '../lib/http.js';
import { friendlyError, sanitizeInspect } from '../lib/log.js';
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
  // 与 signinOne 的跳过条件保持一致：今天成功过且上一轮不是失败
  skipFast: (acct) => {
    const now = Date.now();
    const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
    if (acct.lastOkDate !== today || acct.lastState === 'error') return null;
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
      // total 是累计，credits 只在活动接口真带余额字段时才有值
      credits: typeof a.credits === 'number' ? Math.round(a.credits * 100) / 100 : null,
    };
  },
});

const listAccounts = kit.listAccounts;
const getAccount = kit.getAccount;
const putAccount = kit.putAccount;
const findByIndex = kit.findByIndex;
const handleList = kit.handleList;
const handleRemove = kit.handleRemove;
const handleBulkRemove = kit.handleBulkRemove;
const handleRename = kit.handleRename;
const handleEnable = kit.handleEnable;
const handleRun = kit.handleRun;
const handleRunOne = kit.handleRunOne;
const handleRunBatch = kit.handleRunBatch;

/* ------------------------------------------------------------------ */
/* 与 WorkBuddy 服务端交互                                              */
/* ------------------------------------------------------------------ */

async function wbFetch(region, path, { method = 'POST', headers = {}, body = '{}', timeout = 20000, retries = 1 } = {}) {
  let lastErr = null;
  // 网络抖动/对端 5xx 多是临时性的，重试一次再判定失败，减少「偶发一次就被记成签到失败」
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(region.api + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UPSTREAM_VERSIONS.wb.ua,
          'X-Domain': region.domain,
          ...headers,
        },
        body: method === 'GET' ? undefined : body,
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        if (attempt >= retries) throw new Error(`响应不是 JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
        lastErr = new Error(`响应不是 JSON (HTTP ${res.status})`);
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      if (res.status < 500 || attempt >= retries) return { status: res.status, json };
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

/**
 * 用 refresh_token 换新的双令牌。
 * 注意：refreshToken 会轮换，先前签发的随即失效，调用方必须立刻保存新的。
 */
async function refreshTokens(refreshToken, region = REGIONS.cn) {
  const { status, json } = await wbFetch(region, '/v2/plugin/auth/token/refresh', {
    headers: {
      'X-Refresh-Token': refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
    },
  });

  if (json?.code !== 0 || !json?.data) {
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
async function fetchNickname(at, region = REGIONS.cn) {
  try {
    const { json } = await wbFetch(region, '/v2/accounts', {
      method: 'GET',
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
  const identity = accountUid({ accessToken: args.accessToken }) || String(args.refreshToken || '');
  const locked = await withKvLock(env.WB_KV, 'add:' + hashHex(identity), () => persistAccountInner(env, args), 60000);
  if (locked.busy) throw new Error('正在添加同一个账号，请稍后重试');
  return locked.value;
}

async function persistAccountInner(env, { refreshToken, label, accessToken, region = 'cn' }) {
  const reg = regionOf(region);
  const id = randomId(9);
  let name = String(label ?? '').trim().slice(0, 40);
  if (!name && accessToken) name = await fetchNickname(accessToken, reg);
  if (!name) name = `${reg.key === 'intl' ? 'WB Intl' : '账号'}-${id.slice(0, 4)}`;

  // 同一个人重复扫码不该变成两条记录：accessToken 里的用户标识相同、或 refreshToken 一模一样，
  // 就认定是老账号，只把令牌换新。先查索引（O(1)），未命中再回退全表（老记录）。
  const uid = accountUid({ accessToken });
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
      old.region = reg.key;
      old.tokenRefreshedAt = Date.now();
      old.lastState = 'new';
      old.failStreak = 0;
      old.cooldownUntil = 0;
      old.lastMsg = '重新扫码登录，已更新令牌';
      if (!old.label) old.label = name;
      await putAccount(env, old);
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
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '尚未运行',
    tokenRefreshedAt: Date.now(),
  };
  await putAccount(env, acct);
  return acct;
}

const authHeader = (at) => ({ Authorization: `Bearer ${at}` });

async function checkinStatus(at, region = REGIONS.cn) {
  const { status, json } = await wbFetch(region, '/v2/billing/meter/checkin-activity-status', {
    headers: authHeader(at),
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

async function doCheckin(at, region = REGIONS.cn) {
  const { status, json } = await wbFetch(region, '/v2/billing/meter/daily-checkin', {
    headers: authHeader(at),
  });
  if (status === 429) {
    return { state: 'rate', code: json?.code, msg: json?.msg || '请求过于频繁' };
  }
  if (json?.code === 0) {
    // 上游没回传到账金额时给 null：0 是「到账 0」，缺字段是「不知道」，不能混成一个数
    const raw = json.data?.credit;
    const n = Number(raw);
    const credit = raw == null || raw === '' || !Number.isFinite(n) ? null : n;
    return { state: 'checked', credit, raw: json.data };
  }
  if (json?.code === 10001) {
    return { state: 'already', credit: null };
  }
  return { state: 'error', status, code: json?.code, msg: json?.msg };
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false, retried = false } = {}) {
  const now = Date.now();
  const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10); // 按北京时间算日期
  const region = regionOf(acct.region);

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
      const tokens = await refreshTokens(usedRt, region);
      accessToken = tokens.accessToken;
      acct.refreshToken = tokens.refreshToken;
      acct.accessToken = accessToken;
      acct.tokenRefreshedAt = now;
      // 先落盘新令牌。哪怕后面签到失败，令牌链也不能断。
      await putAccount(env, acct);
    } catch (e) {
      // 并发的另一次调用可能已经轮换过 refreshToken，导致这次用的旧令牌失效：
      // 重读一次，确认令牌确实变了就换新的再试一次。
      if (!retried) {
        const latest = await getAccount(env, acct.id);
        if (latest && latest.refreshToken && latest.refreshToken !== usedRt) {
          return signinOne(env, latest, { force, retried: true });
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
  // 国际版的活动状态也走同一个接口，返回结构一致。
  if (!force) {
    try {
      const st0 = await checkinStatus(accessToken, region);
      if (st0.ok && st0.data.checked_in_today === true) {
        acct.lastState = 'already';
        acct.lastMsg = '今日已签（状态查询确认）';
        acct.lastOkDate = today;
        acct.lastRun = now;
        acct.streak = numOrNull(st0.data.streak_days) ?? numOrNull(acct.streak);
        acct.total = numOrNull(st0.data.total_credits) ?? numOrNull(acct.total);
        await putAccount(env, acct);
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
    } catch {
      /* 状态查不到就照常提交，别把签到卡在这里 */
    }
  }

  let result;
  try {
    result = await doCheckin(accessToken, region);
  } catch (e) {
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
      const tokens = await refreshTokens(acct.refreshToken, region);
      acct.accessToken = tokens.accessToken;
      acct.refreshToken = tokens.refreshToken;
      acct.tokenRefreshedAt = Date.now();
      await putAccount(env, acct);
      return signinOne(env, acct, { force, retried: true });
    } catch (e) {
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
    const st = await checkinStatus(accessToken, region);
    if (st.ok) {
      streak = numOrNull(st.data.streak_days);
      total = numOrNull(st.data.total_credits);
      // 顺手把最新 accessToken 的服务端视图对上，用于判断是否真的已签
      if (st.data.checked_in_today === true && result.state === 'error') {
        result = { state: 'already', credit: 0 };
      }
    }
  } catch {
    /* 状态查询失败不影响主流程 */
  }

  acct.lastRun = now;
  // 状态回查失败（例如子请求超限）时保留上一次的连签/本期值，别把列表刷成 “-”
  acct.streak = streak ?? numOrNull(acct.streak);
  acct.total = total ?? numOrNull(acct.total);

  if (result.state === 'error') {
    acct.lastState = 'error';
    acct.lastMsg = `签到失败 code=${result.code} ${result.msg ?? ''}`;
  } else if (result.state === 'rate') {
    acct.lastState = 'rate';
    acct.cooldownUntil = now + 30 * 60000;
    acct.lastMsg = '签到被限流（HTTP 429），30 分钟后重试';
  } else {
    acct.lastState = result.state; // 'checked' | 'already'
    acct.lastMsg = result.state === 'checked'
      ? (result.credit != null ? `+${result.credit} 积分` : '签到成功（上游未返回到账金额）')
      : '今日已签';
    acct.lastOkDate = today;
    if (result.state === 'checked') {
      if (result.credit != null) acct.lastCredit = result.credit;
      acct.totalSigned = (acct.totalSigned ?? 0) + 1;
    }
  }

  await putAccount(env, acct);
  return {
    id: acct.id,
    label: acct.label,
    state: acct.lastState,
    msg: acct.lastMsg,
    streak: acct.streak,
    total: acct.total,
    points: result.state === 'checked' ? (result.credit ?? null) : 0,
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
        return json({ status: 'ok', id: d.id, label: d.label, region: d.region });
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
  await env.WB_KV.put(
    `login:done:${state}`,
    JSON.stringify({ id: acct.id, label: acct.label, region: region.key }),
    { expirationTtl: 300 },
  ).catch(() => null);
  await env.WB_KV.delete(`login:${state}`);
  return json({ status: 'ok', id: acct.id, label: acct.label, region: region.key });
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
      const region = regionOf(fresh.region);
      let accessToken = String(fresh.accessToken || '');
      const exp = jwtExp(accessToken);
      if (!(accessToken && (!exp || exp * 1000 - now > 120000))) {
        try {
          const tokens = await refreshTokens(fresh.refreshToken, region);
          accessToken = tokens.accessToken;
          fresh.refreshToken = tokens.refreshToken;
          fresh.accessToken = accessToken;
          fresh.tokenRefreshedAt = now;
          await putAccount(env, fresh);
        } catch (e) {
          const newer = await kit.reloadIfRotated(env, fresh, { accessToken, refreshToken: fresh.refreshToken });
          if (newer && newer.accessToken) return newer;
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
    const st = await checkinStatus(acct.accessToken, region);
    const streak = st.ok ? numOrNull(st.data.streak_days) : null;
    const total = st.ok ? numOrNull(st.data.total_credits) : null;
    // 活动状态如果带了余额字段就一并写回；没有就返回 null，前端继续保持「—」
    const bal = st.ok ? liveBalance(st.data) : null;
    // 实时查询得到的连签/累计（以及可能存在的余额）写回记录，列表刷新后仍是最新值
    if (streak != null || total != null || bal != null) {
      await kit.withAccountLock(env, id, async (fresh) => {
        if (!fresh) return null;
        if (streak != null) fresh.streak = streak;
        if (total != null) fresh.total = total;
        if (bal != null) { fresh.credits = bal; fresh.balanceAt = Date.now(); }
        await putAccount(env, fresh);
        return fresh;
      }).catch(() => null);
    }
    return json({
      ok: true,
      id,
      label: acct.label,
      // 状态查询失败时给 null（未知），别把失败当成「今日未签」
      checkedToday: st.ok ? st.data.checked_in_today === true : null,
      // 活动状态接口里的 total_credits 是「累计获得」，streak_days 是连签天数；
      // 余额只有在活动数据真带 credits/balance 一类字段时才有。
      streak,
      total,
      credits: bal,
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
