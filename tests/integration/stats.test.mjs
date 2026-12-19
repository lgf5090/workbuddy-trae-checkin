import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader } from './helpers.mjs';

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
