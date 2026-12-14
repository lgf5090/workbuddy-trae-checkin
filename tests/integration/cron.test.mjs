import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../src/index.js';
import { CRON_SECRET, createHarness } from './helpers.mjs';

test('/cron 只接受 X-Cron-Secret，缺少配置返回 500', async (t) => {
  const h = await createHarness({ bindings: { CRON_SECRET: '' } });
  t.after(() => h.dispose());

  const res = await h.fetch('/cron', { method: 'POST' });
  assert.equal(res.status, 500);
});

test('/cron 拒绝查询参数口令，正确 Header 可触发', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());

  const wrong = await h.fetch('/cron', { method: 'POST', headers: { 'X-Cron-Secret': 'wrong' } });
  assert.equal(wrong.status, 401);

  const query = await h.fetch('/cron?key=' + encodeURIComponent(CRON_SECRET), { method: 'POST' });
  assert.equal(query.status, 401);

  const ok = await h.fetch('/cron', { method: 'POST', headers: { 'X-Cron-Secret': CRON_SECRET } });
  assert.equal(ok.status, 202, '外部触发应立即返回 202，结果在后台跑');
  const data = await ok.json();
  assert.equal(data.accepted, true);
});

test('/cron 连续错误口令计入登录失败桶，超过阈值返回 429', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const post = () => h.fetch('/cron', {
    method: 'POST',
    headers: { 'X-Cron-Secret': 'wrong', 'CF-Connecting-IP': '198.51.100.10' },
  });
  for (let i = 0; i < 5; i++) assert.equal((await post()).status, 401);
  assert.equal((await post()).status, 429);
});

test('scheduled 入口能通过真实 KV 环境执行', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const env = await h.mf.getBindings();

  let pending = null;
  const ctx = {
    waitUntil(p) { pending = p; },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: '10 0 * * *', scheduledTime: Date.now() }, env, ctx);
  assert.ok(pending);
  await pending;

  const raw = await h.kv.get('system:cron:last');
  assert.ok(raw, 'scheduled 应写入最近一次运行状态');
  const status = JSON.parse(raw);
  assert.equal(status.ok, true);
  assert.equal(status.cron, '10 0 * * *');
  assert.equal(typeof status.at, 'number');

  const { cookie } = await h.login();
  const version = await (await h.fetch('/api/version', { headers: { Cookie: cookie } })).json();
  assert.equal(version.lastCron.ok, true);
});
