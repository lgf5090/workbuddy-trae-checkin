/**
 * 积分统计聚合
 */
import { STATE_DONE, STATE_FAIL, STATE_SUCCESS, mergeStatState } from '../core/state.js';
import { PLATFORMS } from '../config/platforms.js';
import { statsCacheOf } from '../core/stats-cache.js';
import { bjDay } from '../lib/encoding.js';
import { logEvent, recordMetric } from '../lib/log.js';
import { runPool } from '../lib/runtime.js';

/* ------------------------------------------------------------------ */
/* 积分统计                                                            */
/*                                                                     */
/* 数据来自各模块签到后写的按天统计键（旧版整月键继续兼容），这里只做聚合， */
/* 不再回查平台接口，所以打开统计页不会消耗任何签到配额。                */
/* ------------------------------------------------------------------ */

const STAT_PLATFORMS = PLATFORMS.map((p) => ({ key: p.key, name: p.label }));

/* 成功 / 失败 / 其它（无活动、冷却）三类，成功率只算前两类 */
const STAT_OK = new Set([...STATE_SUCCESS, ...STATE_DONE]);
const STAT_FAIL = STATE_FAIL;

function dayRange(days, end = bjDay()) {
  const out = [];
  const base = Date.parse(end + 'T00:00:00Z');
  for (let i = days - 1; i >= 0; i--) {
    out.push(new Date(base - i * 86400e3).toISOString().slice(0, 10));
  }
  return out;
}

async function readStatMonth(env, platform, month) {
  try {
    const raw = await env.KV.get(`${platform}:stat:${month}`);
    return raw ? JSON.parse(raw) || {} : {};
  } catch (e) {
    // 统计是旁路，读坏了不能把整页拖垮；但留一条告警，便于发现 KV 数据损坏
    logEvent(env, 'warn', 'stats.read_failed', { platform, month, error: String((e && e.message) || e) });
    recordMetric(env, 'stats_error', [platform, 'read'], [1]);
    return {};
  }
}

/** 新格式：stat:YYYY-MM-DD = { [id]: [state, points, balance, label], __at } */
async function readStatDay(env, platform, day) {
  try {
    const raw = await env.KV.get(`${platform}:stat:${day}`);
    return raw ? JSON.parse(raw) || {} : {};
  } catch (e) {
    logEvent(env, 'warn', 'stats.read_failed', { platform, day, error: String((e && e.message) || e) });
    recordMetric(env, 'stats_error', [platform, 'read'], [1]);
    return {};
  }
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * 统计写入抢不到整月锁时留下的按天 delta。
 * 正常路径不会产生这些键；只有并发冲突才会写，读取时按时间先后合并回来。
 */
async function readStatDeltas(env, platform, days) {
  const prefix = platform + ':statd:';
  // 无冲突脏标记时跳过 list（正常路径 99.9% 无 delta，省下 5 次 list/次）
  try {
    const dirty = await env.KV.get(prefix + 'dirty');
    if (!dirty) return [];
  } catch { /* 读失败兜底走 list */ }
  const keys = [];
  try {
    let cursor;
    do {
      const r = await env.KV.list({ prefix, cursor });
      for (const k of r.keys) {
        const rest = String(k.name).slice(prefix.length);
        const day = rest.split(':')[0];
        if (days.has(day)) {
          keys.push(k.name);
          if (keys.length >= 200) break;
        }
      }
      cursor = r.list_complete || keys.length >= 200 ? null : r.cursor;
    } while (cursor);
  } catch {
    return [];
  }
  if (!keys.length) return [];
  const vals = await Promise.all(keys.map((k) => env.KV.get(k).catch(() => null)));
  return vals
    .filter(Boolean)
    .map((raw) => {
      try { return JSON.parse(raw); } catch { return null; }
    })
    .filter((x) => x && Array.isArray(x.rows))
    .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
}

async function buildStats(env, days) {
  if (!env.KV) throw new Error('未绑定 KV：统计需要 KV 命名空间');
  const n = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 30);
  const cacheKey = String(n);
  const statsCache = statsCacheOf(env);
  const hit = statsCache && statsCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 120000 && hit.value) {
    return hit.value;
  }
  const list = dayRange(n);
  const months = Array.from(new Set(list.map((d) => d.slice(0, 7))));

  // 一个月一个键，30 天最多读 3~4 个键 × 4 个平台
  const boxes = {};
  const jobs = [];
  for (const p of STAT_PLATFORMS) {
    boxes[p.key] = {};
    for (const m of months) {
      jobs.push(
        readStatMonth(env, p.key, m).then((b) => {
          boxes[p.key][m] = b;
        })
      );
    }
  }
  await Promise.all(jobs);

  // 优先读跨平台每日聚合键 stat:all:YYYY-MM-DD（5 平台合 1 键，读次数降为 1/5）；
  // 没有聚合键的历史日期自动回退读旧的分平台日键，保证老数据零丢失。
  const dayAt = {};
  for (const p of STAT_PLATFORMS) dayAt[p.key] = {};
  const mergeDayBucket = (platform, day, bucket) => {
    const ids = Object.keys(bucket).filter((k) => k !== '__at');
    if (!ids.length) return;
    const month = day.slice(0, 7);
    const box = boxes[platform][month] || (boxes[platform][month] = {});
    const target = box[day] || (box[day] = {});
    for (const id of ids) {
      const row = bucket[id];
      if (!Array.isArray(row)) continue;
      const prev = target[id];
      const prevPt = prev ? Number(prev[1]) || 0 : 0;
      const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
      const balNow = row[2] == null ? null : Number(row[2]);
      // 日键比整月快照更新：成功状态不降级，积分取最大，余额/备注以新值为准
      target[id] = [
        mergeStatState(prev ? prev[0] : '', row[0]),
        Math.max(prevPt, Number(row[1]) || 0),
        Number.isFinite(balNow) ? balNow : prevBal,
        String(row[3] || '') || (prev ? prev[3] || '' : ''),
      ];
    }
    const at = Number(bucket.__at) || 0;
    if (at) (dayAt[platform][month] || (dayAt[platform][month] = {}))[day] = at;
  };

  const missingDays = [];
  const missingPlatformDays = [];
  await runPool(list, 16, async (day) => {
    let agg = null;
    try {
      const raw = await env.KV.get('stat:all:' + day);
      if (raw) agg = JSON.parse(raw);
    } catch { agg = null; }
    if (agg && typeof agg === 'object') {
      for (const p of STAT_PLATFORMS) {
        if (agg[p.key] && typeof agg[p.key] === 'object') {
          mergeDayBucket(p.key, day, agg[p.key]);
        } else {
          // 聚合键里缺这个平台（例如该平台写 stat:all 时抢锁失败，聚合键停在旧快照）：
          // 回退读该平台当天的分平台日键，避免当天的数据被静默漏掉
          missingPlatformDays.push({ platform: p.key, day });
        }
      }
      return;
    }
    missingDays.push(day);
  });

  if (missingDays.length || missingPlatformDays.length) {
    const dayTasks = [];
    for (const p of STAT_PLATFORMS) {
      for (const d of missingDays) dayTasks.push({ platform: p.key, day: d });
    }
    for (const t of missingPlatformDays) dayTasks.push(t);
    await runPool(dayTasks, 16, async ({ platform, day }) => {
      const bucket = await readStatDay(env, platform, day);
      mergeDayBucket(platform, day, bucket);
    });
  }

  // 合并锁冲突时留下的 delta：积分取最大、余额缺失保留旧值、状态按时间后写覆盖
  const daySet = new Set(list);
  await Promise.all(STAT_PLATFORMS.map(async (p) => {
    const deltas = await readStatDeltas(env, p.key, daySet);
    for (const delta of deltas) {
      const day = String(delta.day || '');
      if (!daySet.has(day)) continue;
      const month = day.slice(0, 7);
      if (!boxes[p.key][month]) boxes[p.key][month] = {};
      const bucket = boxes[p.key][month][day] || (boxes[p.key][month][day] = {});
      const monthAt = Number(boxes[p.key][month].__at) || 0;
      const dayMainAt = (dayAt[p.key][month] || {})[day] || 0;
      const mainAt = Math.max(monthAt, dayMainAt);
      const newer = (Number(delta.at) || 0) >= mainAt;
      for (const row of delta.rows) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const [id, state, pts, bal, label] = row;
        if (!id) continue;
        const prev = bucket[id];
        const prevPt = prev ? Number(prev[1]) || 0 : 0;
        const prevBal = prev && prev[2] != null ? Number(prev[2]) : null;
        const balNow = bal == null ? null : Number(bal);
        // 比主记录更旧的 delta 不能覆盖状态/余额/备注，只补积分最大值
        const nextState = newer
          ? mergeStatState(prev ? prev[0] : '', state)
          : (prev ? prev[0] : String(state || ''));
        bucket[id] = [
          nextState,
          Math.max(prevPt, Number(pts) || 0),
          newer && Number.isFinite(balNow) ? balNow : prevBal,
          (newer ? String(label || '') : '') || (prev ? prev[3] || '' : ''),
        ];
      }
    }
  }));

  // 排行只展示当前仍存在的账号：删除账号后历史记录还留在 stat 里，但不再出现在排行
  const currentIds = {};
  await Promise.all(STAT_PLATFORMS.map(async (p) => {
    const prefix = p.key + ':acct:';
    const ids = new Map();
    try {
      let cursor;
      do {
        const r = await env.KV.list({ prefix, cursor });
        for (const k of r.keys) {
          ids.set(String(k.name).slice(prefix.length), String((k.metadata && k.metadata.label) || ''));
        }
        cursor = r.list_complete ? null : r.cursor;
      } while (cursor);
      currentIds[p.key] = ids;
    } catch {
      currentIds[p.key] = null; // 列表读失败就不做过滤，宁可多显示也不误删
    }
  }));

  const dayRows = [];
  const accountMap = new Map();
  const agg = {};
  for (const p of STAT_PLATFORMS) agg[p.key] = { points: 0, ok: 0, fail: 0 };

  for (const d of list) {
    const m = d.slice(0, 7);
    const row = { d, total: 0, ok: 0, fail: 0 };
    for (const p of STAT_PLATFORMS) row[p.key] = 0;
    for (const p of STAT_PLATFORMS) {
      const bucket = (boxes[p.key][m] || {})[d] || {};
      let pts = 0;
      let pOk = 0, pFail = 0;
      for (const id of Object.keys(bucket)) {
        const v = bucket[id] || [];
        const st = String(v[0] || '');
        const pt = Number(v[1]) || 0;
        const bal = v[2];
        const label = String(v[3] || '');
        pts += pt;

        const good = STAT_OK.has(st);
        const bad = STAT_FAIL.has(st);
        if (good) {
          row.ok++;
          pOk++;
          agg[p.key].ok++;
        } else if (bad) {
          row.fail++;
          pFail++;
          agg[p.key].fail++;
        }

        // 已删除账号不参与排行（历史日汇总仍保留）
        if (currentIds[p.key] && !currentIds[p.key].has(id)) continue;
        // 备注以当前账号记录为准：改名后历史统计里的旧备注不应继续显示
        const currentLabel = currentIds[p.key] ? currentIds[p.key].get(id) : '';

        const k = p.key + '|' + id;
        const acc =
          accountMap.get(k) ||
          { platform: p.key, id, label: currentLabel || label || id, points: 0, okDays: 0, failDays: 0, last: '', balance: null };
        acc.points += pt;
        if (currentLabel) acc.label = currentLabel;
        else if (label) acc.label = label;
        if (good) acc.okDays++;
        if (bad) acc.failDays++;
        if (d > acc.last) acc.last = d;
        if (bal != null && Number.isFinite(Number(bal))) acc.balance = Number(bal);
        accountMap.set(k, acc);
      }
      row[p.key] = round2(pts);
      // 按平台拆开的当天成功/失败次数，给失败趋势图用；不拆开的话前端没法单独画某个平台的失败曲线
      row[p.key + '_ok'] = pOk;
      row[p.key + '_fail'] = pFail;
      agg[p.key].points += pts;
    }
    row.total = round2(STAT_PLATFORMS.reduce((s, p) => s + (Number(row[p.key]) || 0), 0));
    dayRows.push(row);
  }

  // 连续签到：从今天往前数，某天至少有一个账号成功就算；今天还没跑时允许从昨天起算
  let streak = 0;
  for (let i = dayRows.length - 1; i >= 0; i--) {
    if (dayRows[i].ok > 0) streak++;
    else if (i === dayRows.length - 1) continue;
    else break;
  }

  const sumOf = (rows) => round2(rows.reduce((s, r) => s + r.total, 0));
  const today = dayRows[dayRows.length - 1] || { total: 0, ok: 0, fail: 0 };
  const last7 = dayRows.slice(-7);
  const last30 = dayRows.slice(-30);
  const okTotal = dayRows.reduce((s, r) => s + r.ok, 0);
  const failTotal = dayRows.reduce((s, r) => s + r.fail, 0);
  const grand = sumOf(dayRows);

  const platforms = STAT_PLATFORMS.map((p) => {
    const a = agg[p.key];
    const tried = a.ok + a.fail;
    return {
      key: p.key,
      name: p.name,
      points: round2(a.points),
      share: grand > 0 ? round2((a.points / grand) * 100) : 0,
      ok: a.ok,
      fail: a.fail,
      rate: tried ? round2((a.ok / tried) * 100) : null,
      failRate: tried ? round2((a.fail / tried) * 100) : null,
    };
  });

  const accounts = Array.from(accountMap.values())
    .map((a) => ({ ...a, points: round2(a.points) }))
    .sort((x, y) => y.points - x.points || y.okDays - x.okDays);

  const best = dayRows.reduce((m, r) => (r.total > m.total ? r : m), { total: 0, d: '' });

  const result = {
    range: { days: n, from: list[0], to: list[list.length - 1] },
    summary: {
      today: today.total,
      week: sumOf(last7),
      month: sumOf(last30),
      // month 是历史字段名，实际是「最近 30 天」；新代码/页面用 lastNDays 更准确
      lastNDays: sumOf(last30),
      windowDays: last30.length,
      all: grand,
      streak,
      successRate: okTotal + failTotal ? round2((okTotal / (okTotal + failTotal)) * 100) : null,
      failRate: okTotal + failTotal ? round2((failTotal / (okTotal + failTotal)) * 100) : null,
      activeDays: dayRows.filter((r) => r.ok > 0).length,
      failTotal,
      bestDay: best.d,
      bestDayPoints: round2(best.total),
    },
    platforms,
    days: dayRows,
    accounts,
    generatedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
  };
  if (statsCache) {
    if (statsCache.size >= 8 && !statsCache.has(cacheKey)) {
      const oldest = statsCache.keys().next().value;
      if (oldest !== undefined) statsCache.delete(oldest);
    }
    statsCache.set(cacheKey, { at: Date.now(), value: result });
  }
  return result;
}

export { STAT_FAIL, STAT_OK, STAT_PLATFORMS, buildStats, dayRange, readStatDay, readStatDeltas, readStatMonth, round2 };
