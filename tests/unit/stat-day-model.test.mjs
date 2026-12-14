import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
import { makeEnv } from './helpers.mjs';

function makeKit(env) {
  return __test.makePlatformKit({
    kv: (e) => e.KV,
    masterKey: (e) => e.MASTER_KEY,
    info: 'stat-test/v1/account',
    selfPrefix: '/stat',
    signin: async () => ({ state: 'new' }),
    fields: () => ({}),
  });
}

const at = (day) => Date.parse(day + 'T12:00:00+08:00');

async function checked(kit, env, day, points, label = '甲') {
  await kit.recordStats(env, [{ id: 'a1', state: 'checked', points, credits: 100, label }], day);
}

test('recordStats 只写当天键，不再重写整月明细', async () => {
  const env = makeEnv();
  const kit = makeKit(env);
  await checked(kit, env, '2026-12-08', 10);
  await checked(kit, env, '2026-12-09', 20);
  await checked(kit, env, '2026-12-10', 30);

  const day = JSON.parse(await env.KV.get('stat:2026-12-10'));
  assert.equal(day.a1[0], 'checked');
  assert.equal(day.a1[1], 30);
  assert.equal(await env.KV.get('stat:2026-12'), null, '旧整月键不应再被写入');

  // 月度位图下标 0 是 1 号：8/9/10 号对应下标 7/8/9
  const ok = JSON.parse(await env.KV.get('statok:2026-12'));
  assert.equal(ok.a1.slice(7, 10), '111');
  assert.equal((await kit.statStreaks(env, at('2026-12-10'))).get('a1'), 3);
});

test('当天后续失败不降级日键状态，位图仍算成功', async () => {
  const env = makeEnv();
  const kit = makeKit(env);
  await checked(kit, env, '2026-12-09', 20);
  await checked(kit, env, '2026-12-10', 30);
  await kit.recordStats(env, [{ id: 'a1', state: 'error', message: 'boom' }], '2026-12-10');

  const day = JSON.parse(await env.KV.get('stat:2026-12-10'));
  assert.equal(day.a1[0], 'checked', '成功日不能被后续失败降级');
  assert.equal(day.a1[1], 30);
  assert.equal((await kit.statStreaks(env, at('2026-12-10'))).get('a1'), 2);
});

test('位图缺失时用今天的日键兜底连签', async () => {
  const env = makeEnv();
  const kit = makeKit(env);
  await checked(kit, env, '2026-12-09', 20);
  await checked(kit, env, '2026-12-10', 30);
  await env.KV.delete('statok:2026-12');
  assert.equal((await kit.statStreaks(env, at('2026-12-10'))).get('a1'), 1);
});

test('连签可以跨月，旧整月键与新位图一起参与计算', async () => {
  const env = makeEnv();
  const kit = makeKit(env);
  // 旧格式：11 月整月明细
  await env.KV.put('stat:2026-11', JSON.stringify({
    '2026-11-30': { a1: ['checked', 5, null, '甲'] },
  }));
  await checked(kit, env, '2026-12-01', 10);

  assert.equal((await kit.statStreaks(env, at('2026-12-01'))).get('a1'), 2);
});
