/**
 * 模块三：Qoder —— 设备授权登录 / 活动领取式签到
 */
import { UPSTREAM_VERSIONS, clientVersionOf } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { hashHex } from '../lib/crypto.js';
import { _dec, _enc, b64urlDecode, b64urlEncode, bjDay, randomHex, randomId } from '../lib/encoding.js';
import { json, readBody } from '../lib/http.js';
import { friendlyError, isRuntimeLimitError, sanitizeInspect } from '../lib/log.js';
import { jwtExp, withKvLock } from '../lib/runtime.js';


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
      const text = await res.text();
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
    const done = await env.QODER_KV.get(`login:done:${nonce}`);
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
  await env.QODER_KV.put(
    `login:done:${nonce}`,
    JSON.stringify({ id: acct.id, label: acct.label, region: region.key, account: snapshot }),
    { expirationTtl: 300 },
  ).catch(() => null);
  await env.QODER_KV.delete(loginKey(nonce)).catch(() => null);
  return json({ status: 'ok', id: acct.id, label: acct.label, region: region.key, account: snapshot });
}

/** 把一条令牌落成账号记录（加密存 KV；同一账号重复授权时更新已有记录） */
/** 「查重 + 写入」放在同一把锁里，避免并发授权同一个账号产生两条记录 */
async function persistAccount(env, args) {
  const identity = String(args.userId || '').trim() || String(args.refreshToken || '').trim();
  const locked = await withKvLock(env.QODER_KV, 'add:' + hashHex(identity), () => persistAccountInner(env, args), 60000);
  if (locked.busy) throw new Error('正在添加同一个账号，请稍后重试');
  return locked.value;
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

async function signinOne(env, acct, { force = false, retried = false } = {}) {
  const now = Date.now();
  const today = bjDay(now);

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
        return signinOne(env, latest, { force, retried: true });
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
        return signinOne(env, latest, { force, retried: true });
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
  importAccount: (env, acct) => kit.putAccount(env, acct),
  __test: { machineIdentityFor },
};
})();

export { Qoder };
