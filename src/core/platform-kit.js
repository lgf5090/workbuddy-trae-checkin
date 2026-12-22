/**
 * 平台共用管道：账号存储 / 列表 / 批量执行 / 统计埋点 / 模块路由
 */
import { MODULE_AUTH, signSelfToken } from './auth.js';
import { FAIL_STATES, STAT_OK_STATES, STAT_TTL, mergeFailStreak, mergeStatState } from './state.js';
import { ROOT_KV, invalidateStatsCache } from './stats-cache.js';
import { _openRecordWithKeys, _sealRecord, oldMasterKeys } from '../lib/crypto.js';
import { _enc, b64urlEncode, bjDay, randomHex } from '../lib/encoding.js';
import { json, readBody, readResponseTextBounded } from '../lib/http.js';
import { friendlyError, isRuntimeLimitError, logEvent, recordMetric } from '../lib/log.js';
import { fetchWithTimeout, runBatchSize, runBatchTimeoutMs, runBudgetMs, runLockTtlMs, runParentSubreqBudget, runPool, selfFetchImpl, withKvLock } from '../lib/runtime.js';


/** 去重回退扫描上限：索引没命中时最多扫 100 条老记录，防止账号多时 CPU 爆表（PERF-04） */
const DEDUP_FALLBACK_LIMIT = 100;
/* ================================================================== */
/* 平台共用管道：账号存储 / 列表摘要 / 批量执行 / 统计 / 路由            */
/*                                                                     */
/* 四个平台的签到业务各不相同（设备签名、令牌轮换、PKCE、Cookie），但外围 */
/* 管道是同一套。这里只留一份实现，平台通过 spec 描述自己的差异项，       */
/* 改一处四个平台一起生效。                                            */
/* ================================================================== */

/**
 * 造一个平台的公共管道。spec 里只有真正的差异项：
 *   name       平台标识（日志用）
 *   kv         (env) => 带前缀的 KV 视图
 *   masterKey  (env) => 主密钥
 *   info       HKDF info 串：决定密文与平台绑定，换平台就解不开
 *   selfPrefix 自请求前缀（'/trae' / '/wb' / '/qoder' / '/doubao'）
 *   signin     (env, acct, { force }) => 签到结果
 *   skipFast   (acct) => 结果行 | null：今天已完成且无需任何维护时直接返回，省掉账号锁（可选）
 *   fields     (a, now, today) => 平台专属对外字段
 *   listHooks  { extra(env, ctx), patch(account, ctx, extra) } 列表附加信息（可选）
 */
/** 写入跨平台每日聚合统计键 stat:all:YYYY-MM-DD（5 平台合为一键，读取次数降为 1/5） */
async function writeStatAllDay(env, platform, day, rows) {
  if (!env || !env.KV || !platform || !rows || !rows.length) return;
  const key = 'stat:all:' + day;
  const apply = async () => {
    let all = {};
    const raw = await env.KV.get(key);
    if (raw) {
      try { all = JSON.parse(raw) || {}; } catch { all = {}; }
    }
    const box = all[platform] && typeof all[platform] === 'object' ? all[platform] : {};
    for (const r of rows) {
      const pt = Number(r.points ?? r.lastCredit ?? 0) || 0;
      const bal = r.credits == null ? NaN : Number(r.credits);
      const label = String(r.label || '').slice(0, 40);
      const prev = box[r.id];
      const prevPt = prev ? Number(prev[1]) || 0 : 0;
      const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
      const balNow = Number.isFinite(bal) ? Math.round(bal * 100) / 100 : null;
      box[r.id] = [
        mergeStatState(prev ? prev[0] : '', r.state),
        Math.max(prevPt, pt),
        balNow == null ? prevBal : balNow,
        label || (prev ? prev[3] || '' : ''),
      ];
    }
    box.__at = Date.now();
    all[platform] = box;
    await env.KV.put(key, JSON.stringify(all), { expirationTtl: STAT_TTL });
  };
  let locked = { busy: true };
  let failed = null;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 80 * (1 << attempt) + Math.random() * 80));
      locked = await withKvLock(env.KV, key, apply, 15000);
      if (!locked.busy) break;
    }
  } catch (e) {
    failed = e;
  }
  if (failed || locked.busy) {
    // 不能静默：stat:all 会停留在旧快照，buildStats 只有在发现聚合缺某个平台时才会回退读分平台日键；
    // 写失败/抢锁失败本身必须可观测，否则这类「某天少一个平台」的漏数据永远查不到原因。
    logEvent(env, 'warn', failed ? 'stats.all_write_failed' : 'stats.all_lock_busy', {
      platform,
      day,
      error: failed ? String((failed && failed.message) || failed) : '',
    });
    recordMetric(env, 'stats_error', [platform, failed ? 'all_write' : 'all_busy'], [1]);
  }
}

function makePlatformKit(spec) {
  const { kv, masterKey, info, selfPrefix, signin, fields, listHooks } = spec;
  const indexOf = spec.indexOf || null;
  const platform = selfPrefix.replace(/^\//, '') || 'unknown';
  const acctKey = (id) => `acct:${id}`;
  const deletedKey = (id) => `deleted:${id}`;
  const ACCT_PREFIX = acctKey('');
  /* 签到期间记录最后一次成功写入的账号对象：签到结束合并 failStreak 时直接基于内存对象写回，
     不再做「写后立即回读 KV」——KV 最终一致下回读可能拿到旧快照，覆盖刚轮换的一次性令牌。 */
  const signinTrackers = new Map(); // acctId -> { last: object|null }

  const sealRecord = (env, obj, aad) => _sealRecord(masterKey(env), info, obj, aad);
  // 解密允许历史密钥：轮换 MASTER_KEY 后，旧记录仍能读，写入继续用当前密钥
  const openRecord = async (env, text, aad) =>
    (await _openRecordWithKeys([masterKey(env), ...oldMasterKeys(env)], info, text, aad)).obj;

  /* 去重索引：把稳定标识（uid / sessionid）哈希后映射到账号 id。
     新增/更新账号时维护；查重先查索引，未命中再回退全量解密（兼容老数据）。 */
  async function indexKey(kind, value) {
    const digest = await crypto.subtle.digest('SHA-256', _enc.encode(String(value)));
    return 'idx:' + kind + ':' + b64urlEncode(digest).slice(0, 32);
  }
  async function indexPut(env, kind, value, id) {
    if (!value) return;
    try {
      const key = await indexKey(kind, value);
      // 索引已经指向同一个账号就不重复写：签到会多次 putAccount，
      // 每次都写索引会让 KV 日写入配额成倍放大（免费版 1000 次/天）。
      if ((await kv(env).get(key)) === String(id)) return;
      await kv(env).put(key, String(id));
    } catch (e) {
      // 索引是旁路，失败不影响账号本身；但要留痕并计数，否则去重索引静默缺失很难排查
      logEvent(env, 'warn', 'account.index_put_failed', {
        platform,
        kind,
        account: id,
        error: String((e && e.message) || e),
      });
      recordMetric(env, 'account_error', [platform, 'index_put'], [1]);
    }
  }
  async function indexDelete(env, kind, value) {
    if (!value) return;
    await kv(env).delete(await indexKey(kind, value)).catch(() => null);
  }
  async function findByIndex(env, kind, value) {
    if (!value) return null;
    const id = await kv(env).get(await indexKey(kind, value)).catch(() => null);
    if (!id) return null;
    const acct = await getAccount(env, id).catch(() => null);
    return acct;
  }

  /** 以 KV.list 为准：索引键在并发写入下会丢账号，账号键本身不会 */
  async function listAccounts(env) {
    const out = [];
    let cursor;
    do {
      const r = await kv(env).list({ prefix: ACCT_PREFIX, cursor });
      for (const k of r.keys) {
        const id = String(k.name || '').slice(ACCT_PREFIX.length);
        // metadata 里存着这份记录的对外字段，列表页拿到就不用再逐条解密；老记录没有就是 null
        if (id) out.push({ id, metadata: k.metadata || null });
      }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return out;
  }

  async function getAccount(env, id) {
    const raw = await kv(env).get(acctKey(id));
    if (!raw) return null;
    // 记录与所在的 KV key 绑定（AAD）：换个键名解不开，防止密文在账号之间被挪用
    return openRecord(env, raw, acctKey(id));
  }

  /**
   * 单次调用最多解密多少条旧记录。
   * 每条解密都要一次 HKDF deriveKey + AES-GCM（旧密钥候选还会成倍放大），
   * 导入或升级后有 N 条旧记录时，一次性全解密很容易吃掉免费版 10ms CPU（1102）。
   */
  const LIST_DECRYPT_CAP = 20;

  /** 只返回未停用的账号；老 metadata 没有 enabled 字段时退回解密确认 */
  async function listEnabledAccounts(env) {
    const list = await listAccounts(env);
    const out = [];
    let decrypted = 0;
    for (const m of list) {
      const fresh = m.metadata && typeof m.metadata === 'object' && m.metadata.v === META_VER;
      if (fresh) {
        if (m.metadata.enabled !== false) out.push(m);
        continue;
      }
      if (decrypted >= LIST_DECRYPT_CAP) {
        // 超出上限的旧记录先按「未停用」放行：签到路径会在账号锁内重读并复查
        // enabled，停用的账号在那里被跳过，不会被误签。
        out.push(m);
        continue;
      }
      decrypted++;
      const a = await getAccount(env, m.id).catch(() => null);
      if (a && a.enabled !== false) out.push(m);
    }
    return out;
  }

  /**
   * 账号级锁：所有“读整条记录 → 修改 → 写回”的入口都应在锁内重读，
   * 避免后写者用旧快照覆盖刚轮换的 refreshToken。
   * 批量签到持有平台级运行锁 lock:run:<platform> 时，这里先用 1 次便宜的读避让。
   */
  async function withAccountLock(env, id, fn, ttlMs = 300000, { tolerateError = false } = {}) {
    try {
      const runRaw = await kv(env).get('lock:run:' + platform);
      if (runRaw) {
        const cur = JSON.parse(runRaw);
        if (Number(cur.exp || 0) > Date.now()) return { ok: false, busy: true };
      }
    } catch { /* 读不到按无平台锁继续由账号锁保护 */ }
    return withKvLock(kv(env), 'acct:' + id, async () => {
      let fresh;
      if (tolerateError) {
        fresh = await getAccount(env, id).catch(() => null);
      } else {
        fresh = await getAccount(env, id);
      }
      return fn(fresh);
    }, ttlMs);
  }

  /** 锁内执行签到核心逻辑：供单账号锁与平台级批量锁共用 */
  async function execSigninCore(env, acct, fresh, opts = {}) {
    if (!fresh) return { id: acct.id, label: acct.label, state: 'error', msg: '账号不存在或已删除' };
    if (fresh.enabled === false) {
      return { id: fresh.id, label: fresh.label, state: 'disabled', msg: '账号已停用，本次签到已跳过' };
    }
    const tracker = { last: null };
    signinTrackers.set(acct.id, tracker);
    let r;
    try {
      r = await signin(env, fresh, opts);
      // 失败计数也在锁内合并：直接改签到时最后成功写出的内存对象再落盘，
      // 不做「写后回读 KV」——那会拿到旧快照并覆盖刚轮换的 refreshToken / 签到结果。
      if (r && r.state && r.state !== 'busy') {
        const target = tracker.last || fresh;
        const { was, next } = mergeFailStreak(target, r.state);
        r.failStreak = next;
        if (next !== was) {
          try {
            await putAccount(env, target);
          } catch (e) {
            // failStreak 是旁路：签到结果已经由 signin() 自己落盘，这里写失败不能把成功结果吞掉
            if (!isRuntimeLimitError(e)) throw e;
            logEvent(env, 'warn', 'signin.fail_streak_skipped', {
              platform,
              account: fresh.id,
              error: friendlyError(e),
            });
          }
        }
      }
    } finally {
      if (signinTrackers.get(acct.id) === tracker) signinTrackers.delete(acct.id);
    }
    return r;
  }

  /** 在账号锁（或外层已持有的平台级批量锁）内执行签到。 */
  async function runSigninLocked(env, acct, opts = {}) {
    const startedAt = Date.now();
    // 快路径：今天已经签过、且平台确认这次不需要任何维护工作时，不拿账号锁。
    // 锁的 put + delete 是两次 KV 写（delete 也计入写配额），「今日已签、跳过」这条
    // 最快的路径原本也要付这个代价；账号多了会先撞上免费版每天 1000 次写的上限。
    const fast = !opts.force && acct && acct.enabled !== false && typeof spec.skipFast === 'function'
      ? spec.skipFast(acct)
      : null;
    let out = fast;
    if (!out) {
      if (opts.skipAcctLock) {
        // 调用方已持有 lock:run:<platform>，跳过单账号锁 put+delete（节省 ~50% 写删配额）
        out = await execSigninCore(env, acct, acct, opts);
      } else {
        const locked = await withAccountLock(env, acct.id, (fresh) => execSigninCore(env, acct, fresh, opts));
        out = locked.busy
          ? { id: acct.id, label: acct.label, state: 'busy', msg: '另一个任务正在处理该账号' }
          : locked.value;
      }
    }
    if (out && out.state) {
      const level = FAIL_STATES.has(out.state)
        ? 'error'
        : ['rate', 'cooldown', 'pending', 'busy'].includes(out.state)
          ? 'warn'
          : 'info';
      const ms = Date.now() - startedAt;
      logEvent(env, level, 'signin.result', {
        platform,
        account: acct.id,
        state: out.state,
        ms,
        message: out.msg || '',
      });
      recordMetric(env, 'signin', [platform, out.state], [ms, Number(out.points ?? out.lastCredit ?? 0) || 0]);
    }
    return out;
  }

  /**
   * 刷新令牌失败后的兜底：别处的签到可能刚把新令牌写回 KV。
   * 只有 accessToken/refreshToken 确实变了才返回最新记录，避免拿旧快照重试。
   */
  async function reloadIfRotated(env, acct, before = {}) {
    const latest = await getAccount(env, acct.id).catch(() => null);
    if (!latest) return null;
    const a0 = String(before.accessToken ?? acct.accessToken ?? '');
    const r0 = String(before.refreshToken ?? acct.refreshToken ?? '');
    const a1 = String(latest.accessToken || '');
    const r1 = String(latest.refreshToken || '');
    return (a1 && a1 !== a0) || (r1 && r1 !== r0) ? latest : null;
  }

  /**
   * metadata 版本号：公开字段一改就要 +1。
   * 老记录的 metadata 里没有新字段（例如 WB 的 lastCredit），列表会退回去解密，
   * 否则页面上「本次」会一直显示成 “—”。
   */
  const META_VER = 2;

  /** 对外字段：只放页面要展示的；令牌 / 私钥这类能直接冒用身份的字段一律不出去 */
  function publicAccount(a, now, today) {
    return {
      v: META_VER,
      id: a.id,
      label: a.label,
      lastState: a.lastState,
      lastMsg: a.lastMsg,
      lastRun: a.lastRun ? new Date(a.lastRun + 8 * 3600e3).toISOString().replace('Z', ' +08:00') : null,
      lastOkDate: a.lastOkDate ?? null,
      totalSigned: a.totalSigned ?? 0,
      enabled: a.enabled !== false,
      cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
      failStreak: Number(a.failStreak) || 0,
      today,
      signedToday: a.lastOkDate === today,
      ranToday: a.lastRun ? bjDay(a.lastRun) === today : false,
      ...(fields ? fields(a, now, today) : {}),
    };
  }

  /**
   * 连续签到天数：旧格式读 3 个月的整月明细，新格式读月度成功位图。
   * 位图一个月一个键，recordStats 只改成功那一位，不再重写整月明细。
   * 结果缓存 5 分钟：连签天数不会频繁变化，列表页不必每次都打 7 次 KV。
   */
  /* 连签缓存按 KV 命名空间隔离（WeakMap），避免测试/多绑定环境之间串缓存 */
  const _streakCaches = new WeakMap();
  function streakCacheOf(env) {
    const key = env && (env.KV || env[ROOT_KV]);
    if (!key) return null;
    let c = _streakCaches.get(key);
    if (!c) {
      c = { at: 0, value: new Map() };
      _streakCaches.set(key, c);
    }
    return c;
  }
  async function statStreaks(env, now = Date.now()) {
    const streakCache = streakCacheOf(env);
    if (streakCache && Date.now() - streakCache.at < 300000) return streakCache.value;
    const today = bjDay(now);
    const months = [];
    const cur = new Date(now + 8 * 3600e3);
    for (let i = 0; i < 3; i++) {
      months.push(cur.toISOString().slice(0, 7));
      cur.setUTCDate(1);
      cur.setUTCMonth(cur.getUTCMonth() - 1);
    }
    const [boxes, bitmaps, todayBox] = await Promise.all([
      Promise.all(months.map((m) => kv(env).get('stat:' + m).catch(() => null))),
      Promise.all(months.map((m) => kv(env).get('statok:' + m).catch(() => null))),
      // 今天的日键是最新明细：位图写失败或尚未传播时用它兜底
      kv(env).get('stat:' + today).catch(() => null),
    ]);
    const okDays = new Map(); // id -> Set(YYYY-MM-DD)
    const mark = (id, day) => {
      let set = okDays.get(id);
      if (!set) okDays.set(id, (set = new Set()));
      set.add(day);
    };
    const markBox = (box, day) => {
      for (const [id, v] of Object.entries(box)) {
        if (id === '__at') continue;
        const st = String((Array.isArray(v) ? v[0] : '') || '');
        if (STAT_OK_STATES.has(st)) mark(id, day);
      }
    };
    // 旧格式：stat:YYYY-MM = { [day]: { [id]: [state, ...] } }
    for (const raw of boxes) {
      if (!raw) continue;
      let box;
      try {
        box = JSON.parse(raw) || {};
      } catch {
        continue;
      }
      for (const [day, bucket] of Object.entries(box)) {
        if (!bucket || typeof bucket !== 'object') continue;
        markBox(bucket, day);
      }
    }
    // 新格式：statok:YYYY-MM = { [id]: '0101...' }，下标 0 是 1 号
    bitmaps.forEach((raw, i) => {
      if (!raw) return;
      let box;
      try {
        box = JSON.parse(raw) || {};
      } catch {
        return;
      }
      for (const [id, bits] of Object.entries(box)) {
        if (id === '__at') continue;
        const s = String(bits || '');
        for (let d = 0; d < s.length && d < 31; d++) {
          if (s[d] === '1') mark(id, `${months[i]}-${String(d + 1).padStart(2, '0')}`);
        }
      }
    });
    if (todayBox) {
      try {
        markBox(JSON.parse(todayBox) || {}, today);
      } catch { /* 坏数据忽略 */ }
    }
    const out = new Map();
    for (const [id, set] of okDays) {
      const cursor = new Date(now + 8 * 3600e3);
      // 今天还没跑就从昨天起算，别把「今天没到点」算成断签
      if (!set.has(today)) cursor.setUTCDate(cursor.getUTCDate() - 1);
      let streak = 0;
      for (; streak < 400; streak++) {
        if (!set.has(cursor.toISOString().slice(0, 10))) break;
        cursor.setUTCDate(cursor.getUTCDate() - 1);
      }
      if (streak) out.set(id, streak);
    }
    if (streakCache) {
      streakCache.at = Date.now();
      streakCache.value = out;
    }
    return out;
  }

  /**
   * 删除 tombstone 检查：读失败先短暂重试；仍失败就抛错，不能把瞬时 KV 错误
   * 当成「账号已删除」而静默放弃写入（否则令牌轮换后的新 refreshToken 会丢）。
   */
  async function isDeleted(env, id) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return !!(await kv(env).get(deletedKey(id)));
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
      }
    }
    const reason = String((lastErr && lastErr.message) || lastErr || '未知错误');
    logEvent(env, 'error', 'account.tombstone_read_failed', { platform, account: id, error: reason });
    recordMetric(env, 'account_error', [platform, 'tombstone_read'], [1]);
    throw new Error('读取账号删除标记失败，已放弃本次写入：' + reason);
  }

  async function putAccount(env, acct) {
    const key = acctKey(acct.id);
    // 删除后的短 TTL tombstone：正在跑的签到不能把已删除账号重新写回来。
    if (await isDeleted(env, acct.id)) return false;
    const text = await sealRecord(env, acct, key);
    // metadata 供列表页免解密；KV 对 metadata 有 1KB 上限，按 UTF-8 字节数判断，
    // 超了先截短说明文字，还超就直接留空（宁可少显示一行，也不能写失败）
    let meta = publicAccount(acct, Date.now(), bjDay());
    const size = () => _enc.encode(JSON.stringify(meta)).length;
    if (size() > 1000) meta = { ...meta, lastMsg: String(meta.lastMsg ?? '').slice(0, 120) };
    if (size() > 1000) meta = { ...meta, lastMsg: '' };
    if (size() > 1000) meta = undefined;
    // 封印（HKDF + AES-GCM）期间可能有人删了这个账号：写回前再确认一次，
    // 把「读 tombstone → 封印 → 写回」的窗口收窄到最后一次读。
    if (await isDeleted(env, acct.id)) return false;
    try {
      await kv(env).put(key, text, meta ? { metadata: meta } : undefined);
    } catch (e) {
      logEvent(env, 'error', 'account.persist_failed', {
        platform,
        account: acct.id,
        error: String((e && e.message) || e),
      });
      recordMetric(env, 'account_error', [platform, 'persist'], [1]);
      throw e;
    }
    // 记录签到期间最后成功写出的对象（供 failStreak 合并复用同一份内存快照）
    const activeTracker = signinTrackers.get(acct.id);
    if (activeTracker) activeTracker.last = acct;
    // 维护去重索引：令牌轮换不影响稳定 uid / sessionid；失败不影响账号本身
    if (indexOf) {
      try {
        for (const it of indexOf(acct) || []) await indexPut(env, it.kind, it.value, acct.id);
      } catch { /* 索引是旁路 */ }
    }
    return true;
  }

  /**
   * 月度成功位图：只给连签用，记录「这一天成功过」。
   * 值形如 { [id]: '0101...' }（下标 0 是 1 号），一个月一个键，
   * 不会随着月份里的明细增长而变大。
   */
  async function recordStatOk(env, day, rows) {
    const ids = Array.from(
      new Set(
        rows
          .filter((r) => STAT_OK_STATES.has(String(r.state || '')))
          .map((r) => String(r.id))
      )
    );
    if (!ids.length) return;
    const index = Number(day.slice(8, 10)) - 1;
    if (!(index >= 0 && index <= 30)) return;
    const key = 'statok:' + day.slice(0, 7);
    // 先读后锁：全部位图已置 '1' 时直接返回，补跑/重跑 0 次 put + 0 次 delete
    try {
      const preRaw = await kv(env).get(key);
      if (preRaw) {
        const preBox = JSON.parse(preRaw) || {};
        const allSet = ids.every((id) => String(preBox[id] || '')[index] === '1');
        if (allSet) return;
      }
    } catch { /* 预读失败走正常加锁路径 */ }
    const apply = async () => {
      let box = {};
      const raw = await kv(env).get(key);
      if (raw) {
        try { box = JSON.parse(raw) || {}; } catch { box = {}; }
      }
      let changed = false;
      for (const id of ids) {
        let bits = String(box[id] || '');
        if (bits.length < 31) bits = bits.padEnd(31, '0');
        if (bits[index] === '1') continue;
        box[id] = bits.slice(0, index) + '1' + bits.slice(index + 1);
        changed = true;
      }
      if (!changed) return;
      box.__at = Date.now();
      await kv(env).put(key, JSON.stringify(box), { expirationTtl: STAT_TTL });
    };
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 200 * attempt));
        const locked = await withKvLock(kv(env), key, apply, 15000);
        if (!locked.busy) return;
      }
      // 位图抢不到锁也没关系：statStreaks 会直接读今天的日键兜底。
    } catch { /* 连签是旁路 */ }
  }

  /**
   * 每日统计埋点：只记结果不记令牌。
   * 新格式按天一条 stat:YYYY-MM-DD，值为 { [id]: [状态, 当日到账, 余额, 备注] }，
   * 写入只影响当天，不再重写整月明细；旧格式 stat:YYYY-MM 仍能读取。
   * 只有 Trae 拿得到真实余额（usage_summary），其它平台第 3 列留空，
   * 别把「本期累计 / 累计领取」当成余额写进来。
   */
  async function recordStats(env, results, day = bjDay()) {
    // busy（这轮没轮到）与 skipped（当天已成功、未变更）都不必重写统计键
    const rows = (results || []).filter((r) => r && r.id && r.state !== 'busy' && r.state !== 'skipped');
    if (!rows.length) return;
    const sc = streakCacheOf(env);
    if (sc) { sc.at = 0; sc.value = new Map(); }
    invalidateStatsCache(env);
    const key = 'stat:' + day;
    // 只读改写当天：账号多时也只是一天的数据，不会随月份增长
    const apply = async () => {
      let box = {};
      const raw = await kv(env).get(key);
      if (raw) {
        try { box = JSON.parse(raw) || {}; } catch { box = {}; }
      }
      for (const r of rows) {
        const pt = Number(r.points ?? r.lastCredit ?? 0) || 0;
        // 余额缺失（例如这一轮只是「已签跳过」）别当 0 记：Number(null) 会变成 0
        const bal = r.credits == null ? NaN : Number(r.credits);
        const label = String(r.label || '').slice(0, 40);
        const prev = box[r.id];
        const prevPt = prev ? Number(prev[1]) || 0 : 0;
        const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
        const balNow = Number.isFinite(bal) ? Math.round(bal * 100) / 100 : null;
        // 同一天可能跑好几轮：积分只取最大值（后面那轮多半是「已签跳过」，别把到账覆盖成 0）；
        // 状态一律用本次结果，否则失败/失效会被上一轮的成功状态盖住，趋势图看不出问题。
        box[r.id] = [
          mergeStatState(prev ? prev[0] : '', r.state),
          Math.max(prevPt, pt),
          balNow == null ? prevBal : balNow,
          label || (prev ? prev[3] || '' : ''),
        ];
      }
      box.__at = Date.now();
      await kv(env).put(key, JSON.stringify(box), { expirationTtl: STAT_TTL });
    };
    try {
      let locked = { busy: true };
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 100 * (1 << attempt) + Math.random() * 100));
        locked = await withKvLock(kv(env), key, apply, 15000);
        if (!locked.busy) break;
      }
      if (!locked.busy) {
        await recordStatOk(env, day, rows);
        await writeStatAllDay(env, platform, day, rows).catch(() => null);
        return;
      }
      // 抢不到当天锁时不再直接丢弃：写一条按天的小 delta，由统计读取时合并。
      // 这样极端并发下最多多几个键，不会丢当天结果；delta 8 天后自动过期。
      const at = Date.now();
      const lines = rows.map((r) => {
        const pt = Math.max(0, Number(r.points ?? r.lastCredit ?? 0) || 0);
        const bal = r.credits == null ? null : Number(r.credits);
        return [
          String(r.id),
          String(r.state || ''),
          pt,
          Number.isFinite(bal) ? Math.round(bal * 100) / 100 : null,
          String(r.label || '').slice(0, 40),
        ];
      });
      await kv(env).put('statd:' + day + ':' + at.toString(36) + '-' + randomHex(3), JSON.stringify({ at, day, rows: lines }), {
        expirationTtl: 8 * 86400,
      });
      // 写脏标记：buildStats 先读 1 次便宜的 get，无冲突时彻底省掉 5 次 statd: list
      await kv(env).put('statd:dirty', '1', { expirationTtl: 8 * 86400 }).catch(() => null);
      await recordStatOk(env, day, rows);
      await writeStatAllDay(env, platform, day, rows).catch(() => null);
    } catch {
      /* 统计是旁路，坏了不影响签到 */
    }
  }

  /** 连续失败计数：失败 +1，成功清零，限流/待确认等中间状态不变；用来提醒"反复失败需要人工处理" */
  async function trackFailStreak(env, acct, state, forcePersist = false, patch = null) {
    // 异常落盘必须在账号锁内重读最新记录，避免并发写入覆盖新轮换的 refreshToken；
    // 若读取抛错或账号已删除，严禁用内存中的旧快照兜底写回。
    const locked = await withAccountLock(env, acct.id, async (latest) => {
      if (latest === null) {
        acct.failStreak = Number(acct.failStreak) || 0;
        return { skipped: true };
      }
      const { was, next } = mergeFailStreak(latest, state, patch);
      acct.failStreak = next;
      if (forcePersist || next !== was) await putAccount(env, latest);
      return { skipped: false, next };
    }, 30000);
    if (locked.busy) {
      logEvent(env, 'warn', 'signin.fail_streak_busy', { platform, account: acct.id });
    }
  }

  /**
   * 分片自请求：一次最多处理 RUN_BATCH_SIZE 个账号，让子调用各自拥有独立配额。
   * 父调用只为每个分片花 1 个子请求，账号数再多也不会先把自己的配额打满。
   */
  async function selfRunBatch(origin, env, ids, force, deadline = 0, batchLocked = false) {
    const path = selfPrefix + '/api/run-batch';
    // deadline 是子调用自己的截止时间（handleRun 会传比父截止时间更早的值）。
    // 父调用在子截止时间之后再等 3 秒：给子调用留出收尾/落盘的时间，
    // 避免父调用提前 abort 后误判失败，而子请求仍在后台继续写（重复处理 / 令牌轮换竞态）。
    const remMs = deadline && Number.isFinite(deadline) ? Math.max(2000, deadline - Date.now()) : runBatchTimeoutMs(env);
    const timeoutMs = Math.min(runBatchTimeoutMs(env), remMs + 3000);
    const bodyText = JSON.stringify({ ids, force, stats: false, ...(batchLocked ? { batchLocked: true } : {}), ...(deadline ? { deadline } : {}) });
    const token = await signSelfToken(env, 'POST', path, bodyText, 60000, origin);
    if (!token) {
      const err = new Error('未配置 INTERNAL_SECRET / ADMIN_TOKEN，改用本地执行');
      err.selfRequestFailed = true;
      throw err;
    }
    let res;
    try {
      res = await fetchWithTimeout(
        origin + path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Internal-Token': token },
          body: bodyText,
        },
        timeoutMs,
        selfFetchImpl(env)
      );
    } catch (e) {
      // fetchWithTimeout 只能靠 AbortError 区分「到点主动放弃」；其余（1042/未绑定 SELF/网络拒绝）
      // 都算自请求通道不可用，调用方据此决定是否降级到本地兜底。
      const err = new Error((e && e.message) || '自请求失败');
      err.name = e && e.name ? e.name : 'Error';
      err.selfRequestFailed = true;
      err.timedOut = !!(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))));
      throw err;
    }
    let data = null;
    try {
      const text = await readResponseTextBounded(res, 1024 * 1024);
      data = text ? JSON.parse(text) : null;
    } catch {
      logEvent(env, 'warn', 'self_request.bad_json', { platform, status: res.status });
    }
    if (!data) {
      const err = new Error('自请求失败 HTTP ' + res.status);
      err.selfRequestFailed = true;
      throw err;
    }
    if (data.error) {
      const err = new Error(data.error);
      err.selfRequestFailed = true;
      throw err;
    }
    if (!Array.isArray(data.results)) {
      const err = new Error('自请求返回格式不正确');
      err.selfRequestFailed = true;
      throw err;
    }
    return data.results;
  }

  /** 签到抛异常时把 error 状态与失败计数落盘；单账号与批量路径共用同一口径 */
  async function persistSigninException(env, acct, e) {
    // invocation 级限制（子请求/CPU 超限）不是账号错误：不改账号记录与 failStreak，只标 busy 留到下一轮
    if (isRuntimeLimitError(e)) {
      logEvent(env, 'warn', 'signin.runtime_limit', {
        platform,
        account: acct && acct.id,
        error: friendlyError(e),
      });
      return { id: acct.id, label: acct.label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮重试' };
    }
    const msg = friendlyError(e) || String(e);
    acct.lastState = 'error';
    acct.lastMsg = msg;
    acct.lastRun = Date.now();
    try {
      await trackFailStreak(env, acct, 'error', true, {
        lastState: acct.lastState,
        lastMsg: acct.lastMsg,
        lastRun: acct.lastRun,
      });
    } catch (err) {
      logEvent(env, 'error', 'signin.exception_persist_failed', {
        platform,
        account: acct.id,
        error: String((err && err.message) || err),
      });
    }
    return { id: acct.id, label: acct.label, state: 'error', msg };
  }

  /** 本地兜底：只在一个分片内执行，避免父调用把所有账号的上游请求都揽下来 */
  async function runIdsLocally(env, ids, force, deadline = 0, opts = {}) {
    const results = [];
    const skipAcctLock = opts && opts.skipAcctLock === true;
    // 至少留 2.5 秒才值得启动一个账号：否则上游请求刚发出就到点，账号会被误记成
    // error（写 lastRun / failStreak），而不是像 busy 一样干净地留到下一轮。
    const MIN_START_MS = 2500;
    // 一旦本 invocation 已经触到平台限制（Too many subrequests / 1102），后面的每个子请求都会立刻失败：
    // 剩余账号直接记 busy，不再继续读 KV、更不能再把异常写成账号失败。
    let capacityExhausted = false;
    for (const id of ids) {
      let label = id;
      if (capacityExhausted) {
        results.push({ id, label, state: 'busy', msg: '本次调用资源已耗尽，留到下一轮' });
        continue;
      }
      // 兜底路径同样要守预算：分片超时后父调用会本地重跑同一批账号，
      // 没有 deadline 的话这条路径可以无限超出 runBudgetMs / runBatchTimeoutMs。
      if (deadline && Date.now() >= deadline - MIN_START_MS) {
        results.push({ id, label, state: 'busy', msg: '本次运行时间预算已到，留到下一轮' });
        continue;
      }
      let acct = null;
      try {
        acct = await getAccount(env, id);
        if (!acct) {
          results.push({ id, label, state: 'error', msg: '账号不存在' });
          continue;
        }
        label = acct.label || id;
        // 把本轮截止时间透传给平台签到逻辑：单账号内的每个上游请求都受它约束，
        // 时间不够时及时中止并返回，而不是让一个慢账号拖到被运行时强杀。
        const r = await runSigninLocked(env, acct, { force, skipAcctLock, deadline });
        results.push(r);
      } catch (e) {
        if (isRuntimeLimitError(e)) {
          capacityExhausted = true;
          logEvent(env, 'warn', 'signin.runtime_limit', {
            platform,
            account: acct ? acct.id : id,
            error: friendlyError(e),
          });
          results.push({
            id: acct ? acct.id : id,
            label: acct ? (acct.label || id) : id,
            state: 'busy',
            msg: '本次调用资源已耗尽，留到下一轮重试',
          });
          continue;
        }
        if (acct) {
          results.push(await persistSigninException(env, acct, e));
        } else {
          results.push({ id, label, state: 'error', msg: friendlyError(e) });
        }
      }
    }
    return results;
  }

  /** 内部批量签到：只接受父调用的分片请求，统计由父调用统一记录 */
  async function handleRunBatch(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const all = (Array.isArray(body.ids) ? body.ids : [])
      .map((x) => String(x ?? '').trim())
      .filter(Boolean);
    const limit = runBatchSize(env, platform);
    const ids = all.slice(0, limit);
    const ignoredIds = all.slice(limit);
    if (!ids.length) return json({ error: '缺少 ids' }, 400);
    const force = body.force === true || body.force === 1 || body.force === '1';
    const skipAcctLock = body.batchLocked === true;
    const bodyDeadline = Number(body.deadline);
    const localDeadline = Date.now() + runBatchTimeoutMs(env);
    const effectiveDeadline = Number.isFinite(bodyDeadline) && bodyDeadline > 0
      ? Math.min(localDeadline, bodyDeadline)
      : localDeadline;
    const results = await runIdsLocally(env, ids, force, effectiveDeadline, { skipAcctLock });
    if (body.stats !== false) await recordStats(env, results);
    return json({ results, ...(ignoredIds.length ? { ignoredIds } : {}) });
  }

  /** 基于 metadata 在派发分片前提前跳过已完成账号：省掉无用的 selfRunBatch 与 self:used:* 写入 */
  function metaSkipRow(m) {
    const meta = m && m.metadata && typeof m.metadata === 'object' ? m.metadata : null;
    if (!meta || meta.v !== META_VER || meta.enabled === false) return null;
    const today = bjDay(Date.now());
    if (platform === 'trae') {
      if (
        meta.lastOkDate === today &&
        meta.ranToday === true &&
        meta.creditVerified === true &&
        !(Number(meta.cooldownUntil || 0) > Date.now()) &&
        (meta.lastState === 'checked' || meta.lastState === 'already')
      ) {
        return {
          id: m.id,
          label: meta.label || m.id,
          state: 'skipped',
          msg: '今日已完成',
          points: meta.lastCredit ?? null,
          credits: meta.credits ?? null,
        };
      }
      return null;
    }
    return typeof spec.skipFast === 'function' ? spec.skipFast(meta) : null;
  }

  /** 批量签到：派发前基于 metadata 跳过已完成账号；用 1 把平台级运行锁替代逐账号锁 */
  async function handleRun(request, env, force) {
    const list = await listEnabledAccounts(env);
    const origin = new URL(request.url).origin;
    // 与上层共享整轮截止时间（runAll / cron 传入），避免每层各自重新计 240s 导致总时长超标
    const rawDeadline = Number(env.RUN_DEADLINE);
    const sharedDeadline = Number.isFinite(rawDeadline) && rawDeadline > 0 ? rawDeadline : Infinity;
    const deadline = Math.min(Date.now() + runBudgetMs(env), sharedDeadline);

    const preSkipped = [];
    const pendingList = [];
    for (const m of list) {
      const fast = !force ? metaSkipRow(m) : null;
      if (fast) preSkipped.push(fast);
      else pendingList.push(m);
    }

    let executed = [];
    let selfSkipped = false;
    let lockedBusy = false;
    if (pendingList.length) {
      const chunks = [];
      const batch = runBatchSize(env, platform);
      // 排序：今天还没跑过的账号优先；今天已经失败过的账号排到最后，并且每个单独成片。
      // 之前固定按 KV 列表顺序切片，只要排在前面的一个账号持续超时/挂起，它所在分片
      // 后面的账号每一轮都跟着被截成 busy，永远轮不到（批量时大量账号“今日未签”的根因之一）。
      const failedToday = (m) => {
        const md = m && m.metadata;
        return !!(md && typeof md === 'object' && md.ranToday === true
          && ['error', 'token_dead', 'rate', 'cooldown'].includes(String(md.lastState || '')));
      };
      const freshPending = pendingList.filter((m) => !failedToday(m));
      const retryPending = pendingList.filter((m) => failedToday(m));
      for (let i = 0; i < freshPending.length; i += batch) chunks.push(freshPending.slice(i, i + batch));
      for (const m of retryPending) chunks.push([m]);
      let fallbackUsed = false;
      const sharedBudget = env && env.RUN_PARENT_BUDGET && typeof env.RUN_PARENT_BUDGET === 'object'
        ? env.RUN_PARENT_BUDGET
        : null;
      const parentBudget = sharedBudget ? (Number(sharedBudget.total) || runParentSubreqBudget(env)) : runParentSubreqBudget(env);
      let dispatched = 0;
      // 本地兜底配额：每次 invocation 最多只在本地接住 1 个分片。
      // 分步任务里 5 个平台共享同一个 invocation 的 50 个外部子请求额度，如果每个平台都回退本地，
      // 上游请求叠加起来必然 Too many subrequests（还会把正常账号误记成失败）。
      const claimLocalFallback = () => {
        if (fallbackUsed) return false;
        if (sharedBudget && Number(sharedBudget.localFallbackUsed || 0) >= 1) return false;
        fallbackUsed = true;
        if (sharedBudget) sharedBudget.localFallbackUsed = Number(sharedBudget.localFallbackUsed || 0) + 1;
        return true;
      };
      const chunkBusy = (chunk, msg) => chunk.map((meta) => ({
        id: meta.id,
        label: (meta.metadata && meta.metadata.label) || meta.id,
        state: 'busy',
        msg,
      }));

      // 平台锁 TTL 跟本轮实际截止时间走：分步任务每步 ~20s，只锁 ~40s。
      // 之前固定用「RUN_BUDGET_MS + 30s = 270s」，一旦 invocation 被运行时强杀
      // 没走到 finally 释放，接下来 4 分多钟内手动单账号签到/下一轮任务全被锁成 busy。
      const runLockTtl = Math.max(20000, Math.min(runLockTtlMs(env), Math.max(0, deadline - Date.now()) + 20000));
      const locked = await withKvLock(kv(env), 'run:' + platform, async () => {
        const grouped = await runPool(chunks, 2, async (chunk) => {
          if (Date.now() >= deadline) {
            return chunkBusy(chunk, '本次运行时间预算已到，留到下一轮');
          }
          const exhausted = sharedBudget ? sharedBudget.remaining <= 0 : dispatched >= parentBudget;
          if (exhausted) {
            // 父调用的子请求预算用完了：继续发分片只会让整次调用在
            // 「Too many subrequests」里失败，剩余账号明确标记为待处理。
            logEvent(env, 'warn', 'self_request.budget', { platform, accounts: chunk.length, budget: parentBudget });
            recordMetric(env, 'self_request', [platform, 'budget'], [chunk.length]);
            return chunkBusy(chunk, '本次运行的子请求预算已到，留到下一轮');
          }
          const ids = chunk.map((meta) => meta.id);
          // 子请求比父截止时间提前 1.2s 收尾，父调用在 selfRunBatch 里再多等 3s：
          // 子请求能正常返回结果并落盘，不会出现「父已放弃、子还在后台写」的双跑竞态。
          const childDeadline = Math.max(Date.now() + 1200, deadline - 1200);
          // 本次 invocation 已确认自请求通道不可用（例如没绑 SELF 且公网回环被 1042 拒绝）：
          // 不再为每个分片重复撞一次必然失败的请求，本地最多接住 1 个分片，其余留到下一轮。
          if (sharedBudget && sharedBudget.selfUnavailable) {
            if (claimLocalFallback()) {
              logEvent(env, 'warn', 'self_request.fallback', { platform, accounts: chunk.length, error: 'selfUnavailable' });
              recordMetric(env, 'self_request', [platform, 'fallback'], [chunk.length]);
              return await runIdsLocally(env, ids, force, Math.max(Date.now() + 1500, deadline - 500), { skipAcctLock: true });
            }
            selfSkipped = true;
            return chunkBusy(chunk, '分片自请求不可用，留到下一轮重试');
          }
          if (sharedBudget) sharedBudget.remaining--;
          dispatched++;
          try {
            const got = await selfRunBatch(origin, env, ids, force, childDeadline, true);
            const byId = new Map(got.map((r) => [String(r && r.id), r]));
            return chunk.map((meta) => byId.get(meta.id) || {
              id: meta.id,
              label: (meta.metadata && meta.metadata.label) || meta.id,
              state: 'error',
              msg: '自请求没有返回这个账号的结果',
            });
          } catch (e) {
            if (e && e.timedOut) {
              // 子调用只是慢（可能仍在后台收尾）：父调用立刻本地重跑同一批会双跑并引发令牌轮换竞态，
              // 直接留到下一轮，由 metadata / 已落盘结果去重。
              logEvent(env, 'warn', 'self_request.timeout', { platform, accounts: chunk.length, error: friendlyError(e) });
              recordMetric(env, 'self_request', [platform, 'timeout'], [chunk.length]);
              return chunkBusy(chunk, '分片处理超时，留到下一轮');
            }
            if (sharedBudget) sharedBudget.selfUnavailable = true;
            // 本地兜底前必须确认还有配额：每个 invocation 只允许 1 个分片回退到本地，
            // 且 runIdsLocally 自己会守 deadline，时间不够返回 busy，不会误记成 error。
            if (claimLocalFallback()) {
              logEvent(env, 'warn', 'self_request.fallback', {
                platform,
                accounts: chunk.length,
                error: friendlyError(e),
              });
              recordMetric(env, 'self_request', [platform, 'fallback'], [chunk.length]);
              return await runIdsLocally(env, ids, force, Math.max(Date.now() + 1500, deadline - 500), { skipAcctLock: true });
            }
            selfSkipped = true;
            logEvent(env, 'warn', 'self_request.skipped', {
              platform,
              accounts: chunk.length,
              error: friendlyError(e),
            });
            recordMetric(env, 'self_request', [platform, 'skipped'], [chunk.length]);
            return chunkBusy(chunk, '分片自请求不可用，本次未执行：' + friendlyError(e));
          }
        });
        return grouped.flat();
      }, runLockTtl);
      if (locked.busy) {
        lockedBusy = true;
        executed = pendingList.map((meta) => ({
          id: meta.id,
          label: (meta.metadata && meta.metadata.label) || meta.id,
          state: 'busy',
          msg: '本平台正在批量签到中，请稍后重试',
        }));
      } else {
        executed = locked.value || [];
      }
    }

    const results = [...preSkipped, ...executed];
    await recordStats(env, executed);
    return json({
      at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
      accounts: results.length,
      count: results.length,
      checked: results.filter((r) => r.state === 'checked').length,
      already: results.filter((r) => r.state === 'already' || r.state === 'skipped').length,
      failed: results.filter((r) => FAIL_STATES.has(String(r.state || ''))).length,
      cooling: results.filter((r) => ['rate', 'cooldown'].includes(r.state)).length,
      pending: results.filter((r) => r.state === 'pending' || r.state === 'confirming').length,
      skipped: results.filter((r) => r.state === 'skipped').length,
      busy: results.filter((r) => r.state === 'busy').length,
      // locked=true 表示本平台被另一轮运行占着，整批 busy 只是“等一会儿再试”，
      // 分步任务据此避免把它当成停滞或最终结果。
      ...(lockedBusy ? { locked: true } : {}),
      ...(selfSkipped ? { warning: '分片自请求不可用，本次只本地处理了 1 个分片，剩余账号留到下一轮（请确认部署已启用 SELF Service Binding）' } : {}),
      results,
    });
  }

  /** 单账号签到：控制台每一行的「签到 / 重签」按钮走这里 */
  async function handleRunOne(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const id = String(body.id ?? '').trim();
    const force = body.force === true || body.force === 1 || body.force === '1';
    // 批量签到由外层 handleRun 统一记统计，自请求带 stats:false，别把同一次运行记两遍
    const withStats = body.stats !== false;
    if (!id) return json({ error: '缺少 id' }, 400);

    let acct;
    try {
      acct = await getAccount(env, id);
    } catch (e) {
      logEvent(env, 'error', 'account.decrypt_failed', { platform, account: id, error: String((e && e.message) || e) });
      recordMetric(env, 'account_error', [platform, 'decrypt'], [1]);
      // 解密失败（记录损坏 / 换了 MASTER_KEY）不该让接口 500，给个能指导用户处理的提示
      return json({ error: '账号记录损坏，请删除后重新添加' }, 400);
    }
    if (!acct) return json({ error: '账号不存在' }, 404);

    let r;
    try {
      r = await runSigninLocked(env, acct, { force });
    } catch (e) {
      logEvent(env, 'error', 'signin.exception', { platform, account: id, error: String((e && e.message) || e) });
      r = await persistSigninException(env, acct, e);
    }
    if (r.failStreak == null) r.failStreak = Number(acct.failStreak) || 0;
    if (withStats) await recordStats(env, [r]);
    return json(r);
  }

  async function handleList(request, env) {
    const list = await listAccounts(env);
    const now = Date.now();
    const today = bjDay(now);

    // 优先用 KV 里的 metadata：多数情况下整个列表一次解密都不用做。
    // 没带 metadata、或 metadata 是旧版本（缺新字段）的老记录才真读一遍密文，
    // 且单条失败只标记出来，不让整个列表 500。
    const need = list.filter((m) => !m.metadata || typeof m.metadata !== 'object' || m.metadata.v !== META_VER);
    // 单次只解密前 LIST_DECRYPT_CAP 条：其余的这次先不显示，等渐进迁移把它们
    // 带到新 metadata 之后自然就出现在列表里，避免一次性全量解密触发 1102。
    const needHead = need.slice(0, LIST_DECRYPT_CAP);
    const pendingIds = need.slice(LIST_DECRYPT_CAP).map((m) => m.id);
    const pendingSet = new Set(pendingIds);
    const loaded = new Map();
    const brokenIds = [];
    const brokenSet = new Set();
    const needMigrate = [];
    if (needHead.length) {
      const settled = await Promise.allSettled(needHead.map((m) => getAccount(env, m.id)));
      settled.forEach((s, i) => {
        if (s.status === 'fulfilled' && s.value) {
          loaded.set(needHead[i].id, publicAccount(s.value, now, today));
          needMigrate.push(needHead[i].id);
        } else {
          if (!brokenSet.has(needHead[i].id)) {
            brokenSet.add(needHead[i].id);
            brokenIds.push(needHead[i].id);
          }
        }
      });
    }

    // 渐进迁移旧记录：旧 metadata 补全 + v1 密文重写为带 AAD 的 v2。
    // 必须在账号锁内重读后再写，避免列表快照覆盖并发签到刚更新的令牌；
    // 每次最多处理 10 条，剩下的下次打开列表继续。
    if (needMigrate.length) {
      await Promise.allSettled(needMigrate.slice(0, 10).map((id) =>
        withAccountLock(env, id, async (fresh) => {
          if (fresh) await putAccount(env, fresh);
        })
      ));
    }

    const extra = listHooks && listHooks.extra ? await listHooks.extra(env, { now, today }) : null;
    // 连签来自本地统计键，读 3 个月足够；失败就当没有，不影响列表
    const streaks = await statStreaks(env, now).catch(() => new Map());
    const accounts = [];
    for (const m of list) {
      // 旧版本 metadata 可能缺新字段，这种情况用刚解密出来的那份，别为了省一次解密让页面少显示
      const metaOk = m.metadata && typeof m.metadata === 'object' && m.metadata.v === META_VER;
      const a = metaOk ? m.metadata : loaded.get(m.id);
      if (!a) {
        // 还没轮到解密的旧记录不算损坏，别把它们误报成「无法解密」
        if (!pendingSet.has(m.id) && !brokenSet.has(m.id)) {
          brokenSet.add(m.id);
          brokenIds.push(m.id);
        }
        continue;
      }
      // today / signedToday / ranToday 跨天会过期，按当前时间重新判定
      const item = {
        ...a,
        enabled: a.enabled !== false,
        today,
        signedToday: a.lastOkDate === today,
        ranToday: !!a.lastRun && String(a.lastRun).slice(0, 10) === today,
        cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
        // 令牌与私钥永不下发
      };
      if (streaks.has(m.id)) item.statStreak = streaks.get(m.id);
      if (listHooks && listHooks.patch) Object.assign(item, listHooks.patch(item, { now, today }, extra));
      accounts.push(item);
    }
    return json({
      count: accounts.length,
      today,
      accounts,
      ...(extra || {}),
      broken: brokenIds.length,
      brokenIds: brokenIds.slice(0, 20),
      // 旧记录超过单次解密上限：这次先不显示，刷新几次后随渐进迁移出现
      pending: pendingIds.length,
      pendingIds: pendingIds.slice(0, 20),
    });
  }

  async function handleRemove(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const id = String(body.id ?? '').trim();
    if (!id) return json({ error: '缺少 id' }, 400);
    // 删除必须与签到共用账号锁：否则在途签到会在 tombstone 读与写回之间把记录复活。
    const locked = await withAccountLock(env, id, async (old) => {
      // 删除前先读旧记录：去重索引要靠它清理，否则下次用同一 uid 添加会被索引误导。
      // 解不开或损坏也照常删除，清索引失败只是旁路。
      // 先写短 TTL tombstone，再删记录；正在跑的签到写回时会被 putAccount 拒绝。
      await kv(env).put(deletedKey(id), '1', { expirationTtl: 86400 });
      await kv(env).delete(acctKey(id));
      if (indexOf && old) {
        for (const it of indexOf(old) || []) await indexDelete(env, it.kind, it.value);
      }
      return true;
    });
    if (locked.busy) return json({ error: '账号正在处理中，请稍后重试' }, 409);
    invalidateStatsCache(env);
    logEvent(env, 'info', 'accounts.remove', { platform, account: id });
    return json({ ok: true, removed: id });
  }

  /** 批量删除：一次请求删多条，逐条独立 try/catch，单条失败不影响其它条 */
  async function handleBulkRemove(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const ids = Array.from(new Set(
      (Array.isArray(body.ids) ? body.ids : [])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean)
    )).slice(0, 100);
    if (!ids.length) return json({ error: '缺少 ids' }, 400);
    const removed = [];
    const failed = [];
    await runPool(ids, 4, async (id) => {
      try {
        const locked = await withAccountLock(env, id, async (old) => {
          await kv(env).put(deletedKey(id), '1', { expirationTtl: 86400 });
          await kv(env).delete(acctKey(id));
          if (indexOf && old) {
            for (const it of indexOf(old) || []) await indexDelete(env, it.kind, it.value);
          }
          return true;
        }, 300000, { tolerateError: true });
        if (locked.busy) failed.push(id);
        else removed.push(id);
      } catch {
        failed.push(id);
      }
    });
    logEvent(env, 'info', 'accounts.bulk_remove', { platform, removed: removed.length, failed: failed.length });
    if (removed.length) invalidateStatsCache(env);
    return json({ ok: true, removed, failed });
  }

  /** 改备注：昵称取不到时就靠这个，改成什么由用户定 */
  async function handleRename(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    const id = String(body.id ?? '').trim();
    const label = String(body.label ?? '').trim().slice(0, 40);
    if (!id) return json({ error: '缺少 id' }, 400);
    if (!label) return json({ error: '备注不能为空' }, 400);

    let locked;
    try {
      locked = await withAccountLock(env, id, async (acct) => {
        if (!acct) return null;
        acct.label = label;
        if (!(await putAccount(env, acct))) return null;
        return acct;
      });
    } catch {
      return json({ error: '读取或写入账号失败，请稍后重试' }, 503);
    }
    if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
    if (!locked.value) return json({ error: '账号不存在' }, 404);
    invalidateStatsCache(env);
    return json({ ok: true, id, label });
  }

  /**
   * 启停账号：
   *   { id, enabled }     只改一个账号
   *   { all: true, enabled } 改这个平台的全部账号
   * 停用只影响后续批量/Cron 签到；手动单账号签到也会被跳过。
   */
  async function handleEnable(request, env) {
    const body = await readBody(request);
    if (!body) return json({ error: '请求体JSON格式错误' }, 400);
    if (typeof body.enabled !== 'boolean') return json({ error: '缺少 enabled（true/false）' }, 400);
    const enabled = body.enabled;

    if (body.all === true) {
      const list = await listAccounts(env);
      let updated = 0;
      let unchanged = 0;
      let busy = 0;
      let failed = 0;
      await runPool(list, 4, async (m) => {
        // metadata 里已有当前版本 enabled：状态没变的账号直接跳过，省掉整把锁的 KV 开销
        const meta = m.metadata && typeof m.metadata === 'object' ? m.metadata : null;
        if (meta && meta.v === META_VER && typeof meta.enabled === 'boolean' && meta.enabled === enabled) {
          unchanged++;
          return;
        }
        try {
          const r = await withAccountLock(env, m.id, async (acct) => {
            if (!acct) return 'gone';
            if ((acct.enabled !== false) === enabled) return 'unchanged';
            acct.enabled = enabled;
            if (!(await putAccount(env, acct))) return 'gone';
            return 'updated';
          });
          if (r.busy) busy++;
          else if (r.value === 'updated') updated++;
          else unchanged++;
        } catch {
          failed++;
        }
      });
      return json({ ok: true, all: true, enabled, total: list.length, updated, unchanged, busy, failed });
    }

    const id = String(body.id ?? '').trim();
    if (!id) return json({ error: '缺少 id' }, 400);
    let locked;
    try {
      locked = await withAccountLock(env, id, async (acct) => {
        if (!acct) return null;
        acct.enabled = enabled;
        if (!(await putAccount(env, acct))) return null;
        return acct;
      });
    } catch {
      return json({ error: '读取或写入账号失败，请稍后重试' }, 503);
    }
    if (locked.busy) return json({ error: '账号正在处理，请稍后重试' }, 409);
    if (!locked.value) return json({ error: '账号不存在' }, 404);
    return json({ ok: true, id, enabled });
  }

  /** 原生 Cron Trigger 没有 request、拿不到自己的域名，域名由外壳缓存在 env.SELF_ORIGIN */
  return {
    acctKey,
    sealRecord,
    openRecord,
    listAccounts,
    listEnabledAccounts,
    getAccount,
    putAccount,
    findByIndex,
    publicAccount,
    recordStats,
    statStreaks,
    trackFailStreak,
    withAccountLock,
    runSigninLocked,
    reloadIfRotated,
    selfRunBatch,
    handleRun,
    handleRunOne,
    handleRunBatch,
    handleList,
    handleRemove,
    handleBulkRemove,
    handleRename,
    handleEnable,
  };
}

/**
 * 模块入口：统一处理路径归一、/api/* 管理员鉴权与异常兜底，
 * 各平台只交一张「方法 + 路径 → 处理函数」的路由表。
 */
function makeModuleFetch({ routes }) {
  return async function fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();
    try {
      if (!path.startsWith('/api/')) return json({ error: 'not found' }, 404);
      if (!(ctx && ctx[MODULE_AUTH] === true)) return json({ error: 'forbidden' }, 403);
      const hit = routes[method + ' ' + path];
      if (!hit) return json({ error: 'not found' }, 404);
      return await hit(request, env, url);
    } catch (e) {
      if (e && e.expose && e.status && e.status < 500) return json({ error: e.message }, e.status);
      // 与顶层 500 保持一致：不把内部错误回显给调用方，详细原因只写进结构化日志
      logEvent(env, 'error', 'module.exception', { path, method, error: String(e && e.message || e) });
      return json({ error: '服务器内部错误' }, 500);
    }
  };
}

export { DEDUP_FALLBACK_LIMIT, makeModuleFetch, makePlatformKit, writeStatAllDay };
