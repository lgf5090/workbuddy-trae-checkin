/**
 * 模块一：Trae —— 设备身份 / 扫码授权 / 签到
 */
import { UPSTREAM_VERSIONS } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { hashHex } from '../lib/crypto.js';
import { _dec, _enc, b64decode, b64encode, b64urlDecode, b64urlEncode, bjDay, randomHex, randomId } from '../lib/encoding.js';
import { json, readBody } from '../lib/http.js';
import { friendlyError, isRuntimeLimitError } from '../lib/log.js';
import { jwtExp, withKvLock } from '../lib/runtime.js';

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
      const text = await res.text();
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
    const staleBalance = !acct.balanceAt || now - Number(acct.balanceAt) > 24 * 3600e3;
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

async function signinOne(env, acct, { force = false, retried = false } = {}) {
  const now = Date.now();
  const today = bjDay(now);
  const base = { id: acct.id, label: acct.label };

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
    if (!acct.balanceAt || now - Number(acct.balanceAt) > 6 * 3600e3) {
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
          return signinOne(env, latest, { force, retried: true });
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
          return signinOne(env, latest, { force, retried: true });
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
      // 余额更新可能比 checked_in 晚一拍，等 1.2 秒再补一次
      await new Promise((r) => setTimeout(r, 1200));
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
  importAccount: (env, acct) => kit.putAccount(env, acct),
  __test: { importPrivateKey },
};
})();

export { Trae };
