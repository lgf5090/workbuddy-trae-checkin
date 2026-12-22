/**
 * 模块四：豆包 / 豆包工作 —— Cookie + campaign 查询 / 领取
 */
import { UPSTREAM_VERSIONS } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { hashHex, md5Hex } from '../lib/crypto.js';
import { _enc, b64encode, bjDay, randomHex } from '../lib/encoding.js';
import { json, readBody, readBytesBounded, readResponseTextBounded } from '../lib/http.js';
import { friendlyError, isRuntimeLimitError, sanitizeInspect } from '../lib/log.js';
import { fetchWithTimeout, withKvLock } from '../lib/runtime.js';


/* ================================================================== */
/* 模块四：豆包 / 豆包工作 —— Cookie + campaign 查询 / 领取 */
/* ================================================================== */

const QR_IMAGE_HOSTS = ['byteimg.com', 'douyinpic.com', 'bytedance.com', 'bytecdn.cn', 'doubao.com', 'pstatp.com', 'snssdk.com'];
const QR_ALLOWED_MIMES = /^image\/(png|jpeg|jpg|webp|gif)$/;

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
      const text = await res.text();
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

async function signinOne(env, acct, { force = false } = {}) {
  const now = Date.now();
  const today = bjDay(now);
  const base = { id: acct.id, label: acct.label, kind: acct.kind };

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
        // 回执只代表动作被接受，必须再用详情确认 checked_in_today
        let confirmed = false;
        let confirmedTask = null;
        for (let i = 0; i < 3 && !confirmed; i++) {
          await new Promise((r) => setTimeout(r, 1000));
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
  importAccount: (env, acct) => kit.putAccount(env, acct),
};
})();

export { Doubao, normalizeQrImage };
