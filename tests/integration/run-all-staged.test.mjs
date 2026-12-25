import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker.js';
import { createHarness, cookieHeader, futureJwt, jsonResponse, CRON_SECRET } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function subOf(request) {
  const tok = String(request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  try {
    return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).sub || '';
  } catch {
    return '';
  }
}

/**
 * WorkBuddy 上游慢响应 mock：
 * - 所有接口延迟 latency 毫秒，模拟线上国际版慢场景；
 * - 按账号 sub 记录签到状态；
 * - hangBalanceMs > 0 时，国际版余额接口挂起指定时长（模拟查余额卡死）。
 */
function slowWbMock({ latency = 0, hangBalanceMs = 0, checked = new Map() } = {}) {
  return async (request) => {
    const u = new URL(request.url);
    if (latency) await sleep(latency);
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
      const done = checked.has(subOf(request));
      return jsonResponse({
        code: 0,
        data: {
          active: true,
          today_checked_in: done,
          checked_in_today: done,
          cumulative_days: done ? 3 : 2,
          streak_days: done ? 3 : 2,
          total_credits: done ? 50 : 25,
        },
      });
    }
    if (u.pathname === '/v2/billing/meter/daily-checkin') {
      checked.set(subOf(request), true);
      return jsonResponse({
        code: 0,
        data: { credit: 25, cumulative_days: 3, streak_days: 3, tomorrow_credit: 25 },
      });
    }
    if (u.pathname.startsWith('/billing/meter/get-user-resource-')) {
      if (hangBalanceMs) await sleep(hangBalanceMs);
      if (u.pathname.endsWith('summary')) {
        return jsonResponse({ code: 0, data: { Packages: [{ PackageCode: 'p', CycleRemainCapacity: 50 }] } });
      }
      return jsonResponse({ code: 0, data: { Accounts: [] } });
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
}

async function seedIntlWb(h, n) {
  for (let i = 0; i < n; i++) {
    await h.seedAccount('wb', {
      id: 'wb-intl-' + i,
      label: '国际号 ' + i,
      region: 'intl',
      uid: 'uid-' + i,
      accessToken: futureJwt({ sub: 'intl-' + i }),
      refreshToken: 'rt-' + i,
      lastState: 'new',
    });
  }
}

test('批量签到分步任务：上游慢时按步续跑，所有账号最终都签到成功且没有 busy', { timeout: 60000 }, async (t) => {
  const checked = new Map();
  const h = await createHarness({
    bindings: { JOB_STEP_BUDGET_MS: '5000' },
    outbound: slowWbMock({ latency: 300, checked }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await seedIntlWb(h, 8);

  const res = await h.fetch('/api/run-all', { method: 'POST', headers, body: '{}' });
  assert.equal(res.status, 202);
  const { jobId } = await res.json();

  let job = null;
  for (let i = 0; i < 80; i++) {
    const r = await h.fetch('/api/jobs/' + jobId, { headers: { cookie } });
    job = await r.json();
    if (job.status === 'done' || job.status === 'error') break;
    await sleep(400);
  }
  assert.equal(job && job.status, 'done', (job && job.error) || '任务应正常完成');
  assert.ok(Number(job.rounds) >= 2, '慢上游下应分成多步续跑，而不是一步截断后草草收尾');
  const wb = job.result.wb;
  assert.equal(wb.count, 8);
  assert.equal(wb.checked, 8, '所有 8 个账号都应签上，不能留下 busy/未签');
  assert.equal(wb.busy, 0);
  assert.equal(wb.failed, 0);
  assert.equal(checked.size, 8);

  const list = await (await h.fetch('/wb/api/list', { headers: { cookie } })).json();
  assert.equal(list.accounts.filter((a) => a.signedToday).length, 8);
  assert.equal(await h.kv.get('wb:lock:run:wb'), null, '运行结束后平台锁应释放');
});

test('国际版查余额卡死时不丢签到结果：先落盘已签，再查余额并受本轮截止时间约束', { timeout: 40000 }, async (t) => {
  const checked = new Map();
  const h = await createHarness({
    bindings: { JOB_STEP_BUDGET_MS: '5000' },
    outbound: slowWbMock({ latency: 0, hangBalanceMs: 15000, checked }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  await seedIntlWb(h, 1);

  const t0 = Date.now();
  const res = await h.fetch('/api/run-all', { method: 'POST', headers, body: '{}' });
  const { jobId } = await res.json();
  let job = null;
  for (let i = 0; i < 60; i++) {
    const r = await h.fetch('/api/jobs/' + jobId, { headers: { cookie } });
    job = await r.json();
    if (job.status === 'done' || job.status === 'error') break;
    await sleep(300);
  }
  const elapsed = Date.now() - t0;
  assert.equal(job && job.status, 'done', (job && job.error) || '');
  assert.ok(elapsed < 12000, '查余额不能把本轮拖到 15 秒余额接口返回，实际耗时 ' + elapsed + 'ms');
  assert.equal(job.result.wb.checked, 1);
  assert.equal(job.result.wb.busy, 0);
  assert.equal(job.result.wb.failed, 0);

  const list = await (await h.fetch('/wb/api/list', { headers: { cookie } })).json();
  assert.equal(list.accounts[0].signedToday, true, '余额接口卡死不能影响「今日已签」落盘');
  assert.equal(list.accounts[0].lastState, 'checked');
});

test('/cron 外部触发：不依赖前端轮询，靠驱动循环多步续跑到全部账号完成并写 system:cron:last', { timeout: 60000 }, async (t) => {
  const checked = new Map();
  const h = await createHarness({
    bindings: { JOB_STEP_BUDGET_MS: '5000' },
    outbound: slowWbMock({ latency: 300, checked }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await sleep(100); // 等登录时记下的自请求 origin 写入 KV
  await seedIntlWb(h, 8);

  const res = await h.fetch('/cron', { method: 'POST', headers: { 'x-cron-secret': CRON_SECRET } });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).accepted, true);

  let jobId = '';
  for (let i = 0; i < 40 && !jobId; i++) {
    jobId = String((await h.kv.get('system:job:active')) || '');
    if (!jobId) await sleep(100);
  }
  assert.ok(jobId, '应在 KV 里登记运行中的分步任务');

  // 这里只读 KV、不调用 /api/jobs/:id，避免轮询本身驱动任务，确保验证的是 /cron 自请求链
  let job = null;
  for (let i = 0; i < 100; i++) {
    const raw = await h.kv.get('system:job:' + jobId);
    if (raw) {
      job = JSON.parse(raw);
      if (job.status === 'done' || job.status === 'error') break;
    }
    await sleep(300);
  }
  assert.equal(job && job.status, 'done', (job && job.error) || '任务应由自请求链推进到完成');
  assert.equal(job.source, 'cron');
  assert.ok(Number(job.rounds) >= 2, '应跨多个步骤完成');
  assert.equal(job.result.wb.checked, 8);
  assert.equal(job.result.wb.busy, 0);

  const cronLast = JSON.parse(await h.kv.get('system:cron:last'));
  assert.equal(cronLast.ok, true);
  assert.equal(cronLast.cron, 'external');
  assert.equal(cronLast.result.wb, 8);

  const list = await (await h.fetch('/wb/api/list', { headers: { cookie } })).json();
  assert.equal(list.accounts.filter((a) => a.signedToday).length, 8);
});

test('GET /api/jobs/:id 是只读快照：反复刷新不推进任务', { timeout: 30000 }, async (t) => {
  const h = await createHarness({ bindings: { JOB_STEP_BUDGET_MS: '5000' } });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const jobId = 'readonlyjob1';
  const now = Date.now();
  await h.kv.put('system:job:' + jobId, JSON.stringify({
    id: jobId, status: 'running', at: now, startedAt: now, updatedAt: 1700000000000,
    force: false, source: 'ui', keys: ['wb'], rounds: 0, stalls: 0,
    platforms: {}, platformErrors: {}, progress: { done: 0, total: 0 },
  }), { expirationTtl: 600 });
  for (let i = 0; i < 3; i++) {
    const r = await h.fetch('/api/jobs/' + jobId, { headers: { cookie } });
    assert.equal(r.status, 200);
    const job = await r.json();
    assert.equal(job.status, 'running');
    assert.equal(job.rounds, 0, 'GET 不应推进任务（rounds 不应增加）');
    assert.equal(job.updatedAt, 1700000000000, 'GET 不应改写任务');
  }
  await sleep(200);
  const stored = JSON.parse(await h.kv.get('system:job:' + jobId));
  assert.equal(stored.rounds, 0, 'waitUntil 里也不应因为 GET 而运行任务步骤');
});

test('恢复型 Cron（*/2 * * * *）不创建新任务：只把 running 的活动任务推进到定稿', { timeout: 30000 }, async (t) => {
  // 说明：Miniflare 不会模拟 scheduled 里的出站 fetch（自请求分片在真实 Cloudflare scheduled 里可用），
  // 这里用「无账号的 wb 平台」验证机制本身：恢复 Cron 不新建任务、只推进已有 running 任务、定稿后释放 active。
  const h = await createHarness({ bindings: { JOB_STEP_BUDGET_MS: '5000' } });
  t.after(() => h.dispose());
  await h.login();
  const jobId = 'resumejob01';
  const now = Date.now();
  await h.kv.put('system:job:' + jobId, JSON.stringify({
    id: jobId, status: 'running', at: now, startedAt: now, updatedAt: now, force: false, source: 'ui',
    keys: ['wb'], rounds: 0, stalls: 0, platforms: {}, platformErrors: {}, progress: { done: 0, total: 0 },
  }), { expirationTtl: 3600 });
  await h.kv.put('system:job:active', jobId, { expirationTtl: 3600 });

  const env = await h.mf.getBindings();
  let pending = null;
  const ctx = { waitUntil(p) { pending = p; }, passThroughOnException() {} };
  await worker.scheduled({ cron: '*/2 * * * *', scheduledTime: Date.now() }, env, ctx);
  assert.ok(pending, 'scheduled 应用 waitUntil 承接驱动循环');
  await pending;

  const job = JSON.parse(await h.kv.get('system:job:' + jobId));
  assert.equal(job.status, 'done', (job && job.warning) || '恢复 Cron 应把任务推进到定稿');
  assert.ok(job.rounds >= 1, '恢复驱动应实际执行了任务步骤');
  assert.equal(job.source, 'ui', '恢复型 Cron 不应改写任务来源');
  assert.equal(await h.kv.get('system:job:active'), null, '定稿后应释放 active 指针');
  assert.equal(await h.kv.get('system:cron:last'), null, '恢复型 Cron 不写 cron:last');

  // 没有活动任务时，恢复型 Cron 什么都不做（不创建新任务）
  await worker.scheduled({ cron: '*/2 * * * *', scheduledTime: Date.now() }, env, ctx);
  await pending;
  assert.equal(await h.kv.get('system:job:active'), null, '没有活动任务时恢复 Cron 不应创建新任务');
  const jobKeys = (await h.kv.list({ prefix: 'system:job:' })).keys.map((k) => k.name);
  assert.deepEqual(jobKeys, ['system:job:' + jobId]);
});

test('任务定稿如实标记未完成：平台锁一直被占用时以 partial 收尾并写 cron ok:false', { timeout: 30000 }, async (t) => {
  const checked = new Map();
  const h = await createHarness({
    bindings: { JOB_STEP_BUDGET_MS: '5000' },
    outbound: slowWbMock({ latency: 0, checked }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  await seedIntlWb(h, 1);
  const jobId = 'partialjob1';
  const now = Date.now();
  await h.kv.put('system:job:' + jobId, JSON.stringify({
    id: jobId, status: 'running', at: now, startedAt: now, updatedAt: now, force: false,
    source: 'cron', cron: 'external', keys: ['wb'], rounds: 29, stalls: 0,
    platforms: {}, platformErrors: {}, progress: { done: 0, total: 0 },
  }), { expirationTtl: 3600 });
  await h.kv.put('wb:lock:run:wb', JSON.stringify({ token: 'other-driver', exp: now + 120000 }), { expirationTtl: 180 });

  const res = await h.fetch('/api/jobs/' + jobId + '/advance', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  const job = await res.json();
  assert.equal(job.status, 'partial', '有平台没拿到数据时不能报 done');
  assert.equal(job.result.partial, true);
  assert.ok(job.result.wb && job.result.wb.error, '缺失平台必须在 result 里带 error，而不是被悄悄漏掉');
  assert.deepEqual(job.result.missing, ['wb']);
  assert.ok(/未完整完成/.test(job.warning || ''), '应写明未完成原因，而不是承诺稍后自动重试');
  assert.equal(/稍后会自动重试/.test(job.warning || ''), false);

  const cronLast = JSON.parse(await h.kv.get('system:cron:last'));
  assert.equal(cronLast.ok, false, '未完整完成的任务写 cron:last 时不能记 ok:true');
  assert.equal(cronLast.status, 'partial');
  assert.deepEqual(cronLast.missing, ['wb']);
});