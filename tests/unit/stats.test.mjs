import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
import { makeKV } from './helpers.mjs';

test('tally 把冷却/无活动归为待处理，不误报失败', () => {
  const t = __test.tally({ results: [
    { state: 'checked' }, { state: 'already' }, { state: 'skipped' },
    { state: 'rate' }, { state: 'cooldown' }, { state: 'wait' },
    { state: 'inactive' }, { state: 'official' }, { state: 'error' },
  ] });
  assert.deepEqual(t, { ok: 1, skip: 2, bad: 1, avail: 0, pending: 5, total: 9 });
});

test('summarizeResult 不把待处理算失败', () => {
  const r = __test.summarizeResult({
    at: '2026-12-10T10:00:00 +08:00',
    trae: { results: [{ label: 'A', state: 'checked' }, { label: 'B', state: 'rate' }] },
  });
  assert.equal(r.platformStats[0].bad, 0);
  assert.equal(r.platformStats[0].pending, 1);
  assert.equal(r.anyBad, false);
});

test('summarizeResult 只有可领取账号时也要显示原因', () => {
  const r = __test.summarizeResult({
    at: '2026-12-10T10:00:00 +08:00',
    trae: { results: [{ label: 'A', state: 'available' }] },
  });
  assert.match(r.text, /可领取/);
});

test('mergeStatState 保证签到成功不被后续失败/限流降级', () => {
  assert.equal(__test.mergeStatState('checked', 'error'), 'checked');
  assert.equal(__test.mergeStatState('already', 'rate'), 'already');
  assert.equal(__test.mergeStatState('error', 'checked'), 'checked');
  assert.equal(__test.mergeStatState('', 'rate'), 'rate');
  assert.equal(__test.mergeStatState('rate', ''), 'rate');
  assert.equal(__test.mergeStatState('pending', 'error'), 'pending');
  assert.equal(__test.mergeStatState('error', 'rate'), 'rate');
});

test('buildStats：rate 不计失败，已删除账号不进排行', async () => {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const kv = makeKV({
    [`trae:stat:${month}`]: JSON.stringify({ [today]: {
      a1: ['checked', 10, null, 'A'],
      a2: ['rate', 0, null, 'B'],
      ghost: ['checked', 99, null, '已删除'],
    } }),
    'trae:acct:a1': 'x',
    'trae:acct:a2': 'x',
  });
  const d = await __test.buildStats({ KV: kv }, 1);
  assert.equal(d.days[0].ok, 2); // a1 + ghost 的日汇总仍保留
  assert.equal(d.days[0].fail, 0); // rate 不再算失败
  const ids = d.accounts.map((x) => x.id).sort();
  assert.deepEqual(ids, ['a1', 'a2']);
});
