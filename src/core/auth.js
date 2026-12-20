/**
 * 管理员鉴权 / 会话令牌 / 登录限流 / 内部自请求签名
 */
import { _dec, _enc, b64urlDecode, b64urlEncode, randomHex } from '../lib/encoding.js';
import { MAX_BODY_BYTES, json, readRawBounded } from '../lib/http.js';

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
 * 令牌绑定「方法 + 路径 + 过期时间」，有效期 60 秒且不能跨路径复用；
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
  const cacheKey = (dedicated ? 'd:' : 'p:') + secret;
  const cached = _internalKeyCache.get(cacheKey);
  if (cached) return cached;
  const key = dedicated
    ? await crypto.subtle.importKey('raw', _enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    : await pbkdf2HmacKey(secret, 'signin-internal-v1', ['sign', 'verify']);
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
  // 一次性使用：60 秒内同一签名只接受一次，截获的令牌不能重复触发签到。
  // best-effort（KV 最终一致），读失败不阻塞自请求。
  if (env && env.KV) {
    const usedKey = 'self:used:' + parts[1] + ':' + String(parts[2]).slice(0, 32);
    const replayTtl = Math.max(60, Math.ceil((exp - Date.now()) / 1000) + 30);
    try {
      if (await env.KV.get(usedKey)) return false;
      await env.KV.put(usedKey, '1', { expirationTtl: replayTtl });
    } catch { /* KV 异常时保持可用 */ }
  }
  return true;
}

/* ---------------- 短期会话令牌 ---------------- */
const SESSION_TTL = 12 * 3600; // 12 小时
const _sessionKeyCache = new Map();
const _internalKeyCache = new Map();

/** 把人类口令派生成 HMAC 密钥：PBKDF2 抬高离线爆破成本（每 isolate 只算一次） */
async function pbkdf2HmacKey(secret, salt, usage) {
  const base = await crypto.subtle.importKey('raw', _enc.encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: _enc.encode(salt), iterations: 100000, hash: 'SHA-256' },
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
  const material = sessionSecret
    ? 's1:' + sessionSecret + '\u0000' + adminToken
    : adminToken
      ? 'p1:' + adminToken
      : masterKey
        ? 'm1:' + masterKey
        : '';
  if (!material) throw new Error('未配置 SESSION_SECRET / ADMIN_TOKEN / MASTER_KEY，无法签发或校验会话');
  const cached = _sessionKeyCache.get(material);
  if (cached) return cached;
  let key;
  if (material.startsWith('p1:')) {
    key = await pbkdf2HmacKey(adminToken, 'signin-session-v1', ['sign', 'verify']);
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


const MODULE_AUTH = Symbol('module-auth');
function trustedCtx(ctx) {
  return {
    [MODULE_AUTH]: true,
    waitUntil: (p) => (ctx && typeof ctx.waitUntil === 'function' ? ctx.waitUntil(p) : Promise.resolve(p)),
    passThroughOnException: () => { if (ctx && typeof ctx.passThroughOnException === 'function') ctx.passThroughOnException(); },
  };
}

const _sessionDevCache = new WeakMap();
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

export { LOGIN_GLOBAL_MAX, LOGIN_GLOBAL_WINDOW_SEC, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_SEC, SESSION_TTL, _internalKey, _internalKeyCache, _sessionFloors, _sessionKey, _sessionKeyCache, authToken, bodyDigest, checkAdmin, checkLoginRate, clearLoginRate, cookieValue, edgeLoginLimit, expandIpv6, guardAdmin, internalSecret, pbkdf2HmacKey, rateLimitIp, recordLoginFailure, requireCron, revokeSessions, safeEqual, sessionCookie, sessionFloor, signSelfToken, signSession, verifySelfToken, verifySession, MODULE_AUTH, trustedCtx, invalidateSessionDev };
