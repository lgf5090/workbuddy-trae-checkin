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

test('/api/stats 需要会话，days 会被限制在 180 以内', async (t) => {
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
  assert.equal(data.range.days, 180);
});
