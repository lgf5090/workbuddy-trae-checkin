/**
 * 模块四：豆包 / 豆包工作 —— Cookie + campaign 查询 / 领取
 */
import { UPSTREAM_VERSIONS } from '../config/upstream.js';
import { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit } from '../core/platform-kit.js';
import { hashHex } from '../lib/crypto.js';
import { bjDay } from '../lib/encoding.js';
import { json, readBody } from '../lib/http.js';
import { friendlyError, sanitizeInspect } from '../lib/log.js';
import { withKvLock } from '../lib/runtime.js';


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
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const COOLDOWN_MIN = 30;
const OFFICIAL_CODE = 710010702;   // 需要官方活动页 SDK；继续重试只会浪费当天机会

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

const listAccounts = kit.listAccounts;
const getAccount = kit.getAccount;
const putAccount = kit.putAccount;
const publicAccount = kit.publicAccount;
const findByIndex = kit.findByIndex;
const handleList = kit.handleList;
const handleRemove = kit.handleRemove;
const handleBulkRemove = kit.handleBulkRemove;
const handleRename = kit.handleRename;
const handleEnable = kit.handleEnable;
const handleRun = kit.handleRun;
const handleRunOne = kit.handleRunOne;
const handleRunBatch = kit.handleRunBatch;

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

function queryParams(acct) {
  const p = new URLSearchParams({
    aid: '1044603',
    real_aid: '1044603',
    device_platform: 'web',
    version_code: '20800',
    samantha_web: '1',
    web_platform: 'desktop',
    doubao_device_platform: 'desktop',
    client_platform: 'pc_client',
    pkg_type: 'release_version',
    runtime: 'web',
    runtime_version: RUNTIME_VERSION,
    // 版本号统一取当前常量：账号记录里的旧 clientVersion 只是历史残留，
    // 继续沿用会让升级后的 UPSTREAM_VERSIONS 对老账号永远不生效。
    pc_version: CLIENT_VERSION,
    doubao_pc_version: CLIENT_VERSION,
    'use-olympus-account': '1',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
  });
  if (acct.deviceId) {
    p.set('device_id', acct.deviceId);
    p.set('fp', 'verify_' + acct.deviceId);
  } else if (acct.fingerprint) {
    p.set('fp', acct.fingerprint);
  }
  if (acct.webId) p.set('web_id', acct.webId);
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
      const daily = !!(info && typeof info === 'object' && typeof info.checked_in_today === 'boolean');
      const checked = daily && info.checked_in_today === true;
      const reward = daily && info.reward && typeof info.reward === 'object' ? info.reward : null;
      const summaries = Array.isArray(row.reward_summaries) ? row.reward_summaries[0] : null;
      const rawPoints = (reward && reward.reward_amount) ?? (summaries && summaries.reward_amount) ?? null;
      const nPoints = Number(rawPoints);
      // 缺字段是「不知道」，0 是「到账 0」，别混成一个数
      const points = rawPoints == null || rawPoints === '' || !Number.isFinite(nPoints) ? null : nPoints;
      const streak = daily ? Number(info.continuous_days ?? 0) || 0 : 0;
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

async function probeAccount(acct) {
  const launch = await fetchLaunch(acct);
  if (!launch.group) {
    return {
      ok: false,
      state: 'inactive',
      msg: '活动组未下发：可能是 Cloudflare 出口 IP 不在中国大陆，或该账号没有活动',
      group: '',
      tasks: [],
    };
  }
  const detail = await fetchDetail(acct, launch.group);
  const tasks = collectTasks(detail.json?.data || detail.json, launch.group).filter((t) => t.daily);
  if (!tasks.length) {
    const raw = JSON.stringify(detail.json || {});
    const looksLikeCampaign = /campaign|task|milestone/i.test(raw);
    return {
      ok: false,
      state: 'inactive',
      msg: looksLikeCampaign
        ? '活动详情结构未识别：接口返回了 campaign 数据，但没有每日签到字段'
        : '没有每日签到任务：豆包工作/企业号通常没有，或活动未投放',
      group: launch.group,
      tasks,
    };
  }
  if (tasks.length > 1) {
    return {
      ok: false,
      state: 'wait',
      msg: '存在多个每日签到任务，已停止自动领取',
      group: launch.group,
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
    group: launch.group,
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
  // 710010702 / 待确认 当天不再提交，避免重复领取把当天机会耗掉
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
      // 保留当天第一次被熔断的真实原因，避免所有情况都显示“需客户端”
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
        acct.noClaimDate = today;
        acct.noClaimState = 'official';
        acct.noClaimMsg = '领取被拒（710010702）：需要豆包电脑版客户端发起；今天不要再重试，避免作废当天额度';
        acct.lastState = 'official';
        acct.lastMsg = acct.noClaimMsg;
        result = { ...base, state: 'official', msg: acct.lastMsg };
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
      await putAccount(env, candidate);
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

  await putAccount(env, acct);
  return json({ ok: true, account: publicAccount(acct, Date.now(), bjDay()) });
}

async function handleCookie(request, env) {
  const body = await readBody(request);
  if (!body) return json({ error: '请求体JSON格式错误' }, 400);
  const id = String(body.id || '').trim();
  if (!id) return json({ error: '账号不存在' }, 404);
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
      deviceId: String(pairs.device_id || acct.deviceId || ''),
      webId: String(pairs.web_id || acct.webId || ''),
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
  if (!id) return json({ error: '账号不存在' }, 404);
  const autoClaim = body.autoClaim === true;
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
    const launch = await fetchLaunch(acct);
    let detail = null;
    let tasks = [];
    if (launch.group) {
      detail = await fetchDetail(acct, launch.group);
      tasks = collectTasks(detail.json?.data || detail.json, launch.group);
    }
    const daily = tasks.filter((t) => t.daily);
    const out = {
      label: acct.label,
      kind: acct.kind,
      autoClaim: !!acct.autoClaim,
      group: launch.group,
      dailyTasks: sanitizeInspect(daily),
      tasks: sanitizeInspect(tasks.slice(0, 12)),
      launch: sanitizeInspect(launch.raw),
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

export { Doubao };
