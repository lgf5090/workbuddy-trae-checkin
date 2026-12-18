import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.mjs';

test('/api/run-all 返回 202 与 jobId，可通过 /api/jobs/:id 轮询完成结果', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { cookie, 'content-type': 'application/json' };

  const res = await h.fetch('/api/run-all', { method: 'POST', headers, body: '{}' });
  assert.equal(res.status, 202);
  const data = await res.json();
  assert.equal(data.accepted, true);
  assert.match(data.jobId, /^[0-9a-f]{16}$/);

  let job = null;
  for (let i = 0; i < 100; i++) {
    const r = await h.fetch('/api/jobs/' + data.jobId, { headers: { cookie } });
    if (r.status === 200) {
      job = await r.json();
      if (job.status === 'done' || job.status === 'error') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(job, '应能读到任务状态');
  assert.equal(job.status, 'done', job.error || '');
  assert.equal(job.result && typeof job.result, 'object');
  for (const p of ['trae', 'wb', 'qoder', 'doubao', 'mm']) {
    assert.ok(job.result[p], '结果应包含平台 ' + p);
  }

  // 未登录不能读取任务
  const unauth = await h.fetch('/api/jobs/' + data.jobId);
  assert.equal(unauth.status, 401);
});

test('/api/jobs/:id 对非法/不存在的任务返回明确错误', async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const r = await h.fetch('/api/jobs/ffffffffffffffff', { headers: { cookie } });
  assert.equal(r.status, 404);
});
