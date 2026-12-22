/**
 * 模块五：MiniMax Code —— 设备码授权 / MD5 签名签到
 */
import { minimaxDesktopVersion } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { hashHex, md5Hex } from '../lib/crypto.js';
import { _dec, _enc, b64urlDecode, b64urlEncode, bjDay, randomHex, randomId } from '../lib/encoding.js';
import { json, readBody } from '../lib/http.js';
import { friendlyError, isRuntimeLimitError, sanitizeInspect } from '../lib/log.js';
import { withKvLock } from '../lib/runtime.js';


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
    const text = await res.text();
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
    const text = await res.text();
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

async function minimaxApi(env, region, path, { method = 'GET', token, subject = '', body } = {}) {
  const problems = [];
  let sawAuth = false;
  let sawRate = false;
  const appVersion = minimaxDesktopVersion(env);
  for (const host of region.agents) {
    for (const mode of ['signed', 'plain']) {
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

async function signinOne(env, acct, { force = false, retried = false } = {}) {
  const now = Date.now();
  const today = bjDay(now);
  const region = regionOf(acct.region);
  const base = { id: acct.id, label: acct.label };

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
          return signinOne(env, latest, { force, retried: true });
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
        return await minimaxApi(env, region, path, { method, token: acct.accessToken, subject: acct.subject, body, env });
      } catch (e) {
        if (e && e.auth && !refreshedAfterAuth) {
          refreshedAfterAuth = true;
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
    const done = await env.MM_KV.get(`login:done:${nonce}`);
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
        /* 快照损坏按过期处理 */
      }
    }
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
  await env.MM_KV.put(
    `login:done:${nonce}`,
    JSON.stringify({ id: acct.id, label: acct.label, region: region.key, account: snapshot }),
    { expirationTtl: 300 },
  ).catch(() => null);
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
  const locked = await withKvLock(env.MM_KV, 'add:' + hashHex(identity), () => persistAccountInner(env, args), 60000);
  if (locked.busy) throw new Error('正在添加同一个账号，请稍后重试');
  return locked.value;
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
  importAccount: (env, acct) => kit.putAccount(env, acct),
};
})();

export { MiniMax };
