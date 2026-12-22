/**
 * 自学习 origin 与 CSRF 校验
 */

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const SELF_ORIGIN_KEY = '__self_origin__';
const SELF_ORIGIN_TTL_SEC = 7 * 86400;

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
    } catch {
      /* 记不上不影响本次请求 */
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

export { FORM_CONTENT_TYPES, SELF_ORIGIN_KEY, SELF_ORIGIN_TTL_SEC, checkCrossSite, normalizeSelfOrigin, readSelfOriginValue, rememberSelfOrigin };
