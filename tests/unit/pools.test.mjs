import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../worker.js';
import { makeKV } from './helpers.mjs';

test('runPool 限制并发且保持顺序', async () => {
  let active = 0, max = 0;
  const items = Array.from({ length: 10 }, (_, i) => i);
  const out = await __test.runPool(items, 3, async (n) => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 2;
  });
  assert.equal(max <= 3, true);
  assert.equal(max > 1, true);
  assert.deepEqual(out, items.map((n) => n * 2));
});

test('withKvLock 同一 key 并发时第二个返回 busy', async () => {
  const kv = makeKV();
  let release;
  const first = __test.withKvLock(kv, 'acct:a1', () => new Promise((r) => { release = r; }), 10000);
  await new Promise((r) => setTimeout(r, 0));
  const second = await __test.withKvLock(kv, 'acct:a1', async () => 'second', 10000);
  assert.equal(second.busy, true);
  release('first');
  const done = await first;
  assert.equal(done.value, 'first');
});
