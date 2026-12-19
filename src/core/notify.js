/**
 * 签到结果通知：Telegram / QQ / Bark / Cloudflare Email
 */
import { LOGIN_GLOBAL_MAX, expandIpv6, rateLimitIp } from './auth.js';
import { PLATFORM_KEYS, PLATFORM_LABEL } from '../config/platforms.js';
import { STATE_DONE, STATE_FAIL, STATE_SUCCESS } from './state.js';
import { masterKeyCandidates } from '../lib/crypto.js';
import { _enc, bjDay } from '../lib/encoding.js';
import { redactNotifyError } from '../lib/log.js';
import { withKvLock } from '../lib/runtime.js';
import { kvFor, platformModules } from '../shell/env.js';

/* ------------------------------------------------------------------ */
/* 签到结果通知：Telegram / QQ 官方机器人                              */
/*                                                                     */
/* 三个渠道都靠环境变量开关，配了哪个发哪个；全部没配就静默跳过。          */
/* 通知失败只记在返回值的 notifyError 里，绝不影响签到本身。              */
/* ------------------------------------------------------------------ */

const NOTIFY_TIMEOUT = 12000;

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
      // 默认只在有失败时才推送，别每天刷屏；显式填 CF_EMAIL_ONLY_ON_FAILURE=0 才会改成每次都发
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

/* 通知配置自带一套加解密：sealRecord 定义在 Trae 模块内部，顶层拿不到，
   而且这里用独立的 HKDF info，和账号记录互不影响。 */
function nvB64(buf) {
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += String.fromCharCode(b[i]);
  return btoa(out);
}

function nvUnb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function nvKeyRaw(masterKeyB64, salt, info = 'notify/v1/config') {
  const raw = String(masterKeyB64 || '').trim();
  if (!raw) throw new Error('缺少 MASTER_KEY');
  const master = nvUnb64(raw);
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节');
  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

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
    const text = await r.text();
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
  } catch { /* KV 读取失败就继续换 token */ }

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
  } catch { /* 缓存写入失败不影响本次发送 */ }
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
    try { sent = Number(await env?.KV?.get(capKey)) || 0; } catch { /* 读不到就按 0 算 */ }
    if (sent >= cap) throw new Error(`QQ 今日已发送 ${sent} 条，达到上限 ${cap}，已跳过`);
    const token = await qqAccessToken(env, cfg);
    // 换 token 期间可能已有别的发送方推进了计数：发送前再读一次，避免突破每日上限。
    let latest = sent;
    try { latest = Math.max(latest, Number(await env?.KV?.get(capKey)) || 0); } catch { /* 读不到就按本地值 */ }
    if (latest >= cap) throw new Error(`QQ 今日已发送 ${latest} 条，达到上限 ${cap}，已跳过`);
    const base = cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
    const r = await notifyFetch(base + '/v2/users/' + encodeURIComponent(cfg.openid) + '/messages', {
      headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token },
      body: { content: text, msg_type: 0 },
    });
    if (r.status >= 400) {
      throw new Error('QQ 发送失败 HTTP ' + r.status + '：' + (r.json.message || r.text.slice(0, 140)));
    }
    try { await env.KV.put(capKey, String(latest + 1), { expirationTtl: 172800 }); } catch { /* 计数失败不影响发送 */ }
  };
  // 计数 + 发送 + 自增放在同一把锁里，避免并发时突破每日上限
  const locked = await withKvLock(env?.KV, (alert ? 'qq-alert-cap:' : 'qq-cap:') + bjDay(), send, 30000);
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
   成功=checked；已处理=already/skipped；待处理=冷却/无活动/需客户端等非故障状态；
   失败只有 error/token_dead。 */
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
  const errors = outcomes.filter(Boolean).map((e) => redactNotifyError(env, e));
  const out = errors.length ? { errors } : { ok: true, channels: Object.keys(ch) };
  // sent = 真正送达的渠道数；调用方据此决定是否落失败去重标记
  out.sent = outcomes.length - errors.length;
  if (skippedOnSuccess.length) out.skippedOnSuccess = skippedOnSuccess;
  return out;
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
    try { return !!(await store.get(key)); } catch { return true; }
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

export { EMAIL_RE, NOTIFY_KEY, NOTIFY_TIMEOUT, QQ_OPENID_HELPER, _openidHelperSha, clipNotifyText, collectFreshFailures, commitFailureMarks, envNotifyDefaults, isEmailAddress, isPublicHttpsUrl, loadNotifyConfig, loadNotifyConfigStrict, notifyChannels, notifyConfigForUi, notifyFetch, notifyManualFailure, notifyRun, nvB64, nvKey, nvKeyRaw, nvOpen, nvOpenDetailed, nvSeal, nvUnb64, openidHelperSha256, qqAccessToken, saveNotifyConfig, sendAdminAlert, sendBark, sendCloudflareEmail, sendLoginAlertThrottled, sendQQ, sendTelegram, summarizeResult, tally };
