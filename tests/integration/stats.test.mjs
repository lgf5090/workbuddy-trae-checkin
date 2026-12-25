import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader } from './helpers.mjs';
import { __test } from '../../worker.js';

const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const month = today.slice(0, 7);

test('/api/stats 聚合真实 KV 数据并排除已删除账号排行', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  await h.kv.put(`trae:stat:${month}`, JSON.stringify({
    [today]: {
      a1: ['checked', 10, 120, 'A'],
      a2: ['rate', 0, 100, 'B'],
      ghost: ['checked', 99, 999, '已删除'],
    },
  }));
  await h.kv.put('trae:acct:a1', 'x');
  await h.kv.put('trae:acct:a2', 'x');

  const { cookie } = await h.login();
  const res = await h.fetch('/api/stats?days=7', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.range.days, 7);
  assert.equal(data.range.to, today);
  assert.equal(data.days.length, 7);
  assert.equal(data.summary.today, 109); // 已删除账号的日汇总仍保留
  const trae = data.platforms.find((p) => p.key === 'trae');
  assert.equal(trae.points, 109);
  assert.equal(trae.ok, 2); // a1 + ghost 的日汇总仍保留
  const ids = data.accounts.map((a) => a.id).sort();
  assert.deepEqual(ids, ['a1', 'a2']);
});

test('/api/stats 需要会话，days 会被限制在 30 以内', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const anonymous = await h.fetch('/api/stats?days=7');
  assert.equal(anonymous.status, 401);

  const internal = await h.fetch('/api/stats?days=7', {
    headers: { 'X-Admin-Token': 'test-internal-secret' },
  });
  assert.equal(internal.status, 401);

  const { cookie } = await h.login();
  const res = await h.fetch('/api/stats?days=999', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.range.days, 30);
});

test('/api/stats 会合并抢锁失败时留下的按天 delta', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  await h.kv.put(`trae:stat:${month}`, JSON.stringify({
    [today]: { a1: ['checked', 10, 120, 'A'] },
  }));
  await h.kv.put('trae:acct:a1', 'x');
  await h.kv.put('trae:acct:a2', 'x');
  // 模拟 recordStats 抢不到整月锁时写的 delta：
  // a1 后续补跑失败，不能把当天的成功状态降级；a2 是 delta 里新增的成功记录
  await h.kv.put(`trae:statd:${today}:x1`, JSON.stringify({
    at: Date.now(),
    day: today,
    rows: [['a1', 'error', 0, null, 'A'], ['a2', 'checked', 5, null, 'B']],
  }));
  await h.kv.put('trae:statd:dirty', '1');

  const { cookie } = await h.login();
  const data = await (await h.fetch('/api/stats?days=1', { headers: cookieHeader(cookie) })).json();
  const trae = data.platforms.find((p) => p.key === 'trae');
  assert.equal(trae.points, 15);
  assert.equal(trae.ok, 2);
  assert.equal(trae.fail, 0, '成功日不能被后续失败降级');
});

test('/api/stats 同时兼容旧整月键与新按天键', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const base = Date.parse(today + 'T00:00:00Z');
  const yesterday = new Date(base - 86400e3).toISOString().slice(0, 10);
  // 旧格式：按天嵌在整月键里
  await h.kv.put(`trae:stat:${yesterday.slice(0, 7)}`, JSON.stringify({
    [yesterday]: { a1: ['checked', 10, 120, 'A'] },
  }));
  // 新格式：当天一条独立日键
  await h.kv.put(`trae:stat:${today}`, JSON.stringify({
    a1: ['checked', 5, 110, 'A'],
    __at: Date.now(),
  }));
  await h.kv.put('trae:acct:a1', 'x');

  const { cookie } = await h.login();
  const data = await (await h.fetch('/api/stats?days=2', { headers: cookieHeader(cookie) })).json();
  assert.equal(data.summary.today, 5);
  const trae = data.platforms.find((p) => p.key === 'trae');
  assert.equal(trae.points, 15);
  assert.equal(trae.ok, 2);
  assert.equal(data.accounts[0].points, 15);
});

test('writeStatAllDay 写入月度聚合键 stat:all:YYYY-MM 并记录 __at', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  await __test.writeStatAllDay({ KV: h.kv }, 'trae', today, [
    { id: 'a1', state: 'checked', points: 12, credits: 100, label: 'A' },
  ]);
  await __test.writeStatAllDay({ KV: h.kv }, 'trae', today, [
    { id: 'a1', state: 'error', points: 0, label: 'A' },
    { id: 'a2', state: 'checked', points: 5, credits: 80, label: 'B' },
  ]);
  const raw = await h.kv.get('stat:all:' + month);
  assert.ok(raw, '应写入 stat:all:YYYY-MM 月度键');
  const agg = JSON.parse(raw);
  const box = agg[today].trae;
  assert.ok(box.__at > 0, '平台桶需要记录 __at 供新鲜度合并');
  assert.equal(box.a1[0], 'checked', '同日后续失败不能覆盖已成功状态');
  assert.equal(box.a1[1], 12);
  assert.equal(box.a1[2], 100, '缺失余额时保留已有余额');
  assert.equal(box.a2[1], 5);
});

test('/api/stats 优先读取月度聚合键，并用最近 3 天分平台日键按 __at 修正陈旧聚合', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const base = Date.parse(today + 'T00:00:00Z');
  const oldDay = new Date(base - 5 * 86400e3).toISOString().slice(0, 10);
  const oldMonth = oldDay.slice(0, 7);

  // 历史日期只存在月度聚合里（没有分平台日键），应能直接读出
  if (oldMonth === month) {
    await h.kv.put('stat:all:' + month, JSON.stringify({
      [oldDay]: {
        trae: { __at: Date.now(), a1: ['checked', 20, 100, 'A'] },
        wb: { __at: Date.now(), b1: ['checked', 8, null, 'B'] },
      },
      // 今天的月度聚合停留在旧快照：状态失败、积分 1、余额 90
      [today]: {
        trae: { __at: Date.now() - 60000, a1: ['error', 1, 90, '旧'] },
      },
    }));
  } else {
    await h.kv.put('stat:all:' + oldMonth, JSON.stringify({
      [oldDay]: {
        trae: { __at: Date.now(), a1: ['checked', 20, 100, 'A'] },
        wb: { __at: Date.now(), b1: ['checked', 8, null, 'B'] },
      },
    }));
    await h.kv.put('stat:all:' + month, JSON.stringify({
      [today]: { trae: { __at: Date.now() - 60000, a1: ['error', 1, 90, '旧'] } },
    }));
  }
  // 今天的分平台日键更新：状态成功、积分 12、余额 130
  await h.kv.put(`trae:stat:${today}`, JSON.stringify({
    a1: ['checked', 12, 130, '新'],
    __at: Date.now(),
  }));
  await h.kv.put('trae:acct:a1', 'x');
  await h.kv.put('wb:acct:b1', 'x');

  const { cookie } = await h.login();
  const data = await (await h.fetch('/api/stats?days=7', { headers: cookieHeader(cookie) })).json();
  const trae = data.platforms.find((p) => p.key === 'trae');
  const wb = data.platforms.find((p) => p.key === 'wb');
  assert.equal(trae.points, 32, '历史聚合 20 + 今日 12');
  assert.equal(trae.ok, 2);
  assert.equal(trae.fail, 0, '最近 3 天分平台日键的 __at 更新，应覆盖陈旧月度聚合的失败状态');
  assert.equal(wb.points, 8);
  const acc = data.accounts.find((a) => a.id === 'a1');
  assert.equal(acc.points, 32);
  assert.equal(acc.balance, 130, '较新来源的余额应生效');
  assert.equal(acc.label, '新');
});

test('/api/stats 合并 delta 后删除已合并 delta 键与 dirty 标记', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  await h.kv.put(`trae:statd:${today}:x1`, JSON.stringify({
    at: Date.now(), day: today, rows: [['a1', 'checked', 7, null, 'A']],
  }));
  await h.kv.put('trae:statd:dirty', '1');
  const { cookie } = await h.login();
  const data = await (await h.fetch('/api/stats?days=3', { headers: cookieHeader(cookie) })).json();
  assert.equal(data.summary.today, 7);
  assert.equal(await h.kv.get(`trae:statd:${today}:x1`), null, '已合并 delta 应删除');
  assert.equal(await h.kv.get('trae:statd:dirty'), null, '合并后应清除 dirty 标记');
});
