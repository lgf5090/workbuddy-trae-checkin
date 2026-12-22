import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHarness,
  cookieHeader,
  jsonResponse,
  futureJwt,
  MASTER_KEY,
  INFO,
} from './helpers.mjs';
import { __test } from '../../src/index.js';

/** WorkBuddy 国内版上游 mock：按 accessToken 记录谁已经签过 */
function wbMock({ exhaustOnToken } = {}) {
  const checked = new Set();
  let exhausted = false;
  const outbound = async (request) => {
    if (exhausted) throw new Error('Too many subrequests.');
    const u = new URL(request.url);
    const auth = request.headers.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    if (exhaustOnToken && token === exhaustOnToken) {
      // 模拟运行时子请求额度被这一段流程耗尽：从这一刻起本 invocation 里所有 fetch 都会失败
      exhausted = true;
      throw new Error('Too many subrequests.');
    }
    if (u.hostname !== 'copilot.tencent.com') return jsonResponse({ error: 'unexpected host ' + u.hostname }, 502);
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
      return jsonResponse({
        code: 0,
        data: { checked_in_today: checked.has(token), streak_days: 2, total_credits: checked.has(token) ? 30 : 20 },
      });
    }
    if (u.pathname === '/v2/billing/meter/daily-checkin') {
      checked.add(token);
      return jsonResponse({ code: 0, data: { credit: 10 } });
    }
    return jsonResponse({ error: 'unmocked ' + u.pathname }, 502);
  };
  return { outbound };
}

async function seedWb(h, n, prefix = 'wb') {
  const list = [];
  for (let i = 1; i <= n; i++) {
    const id = prefix + '-' + i;
    const token = futureJwt({ sub: id });
    await h.seedAccount('wb', {
      id,
      label: 'WB ' + i,
      region: 'cn',
      accessToken: token,
      refreshToken: 'rt-' + i,
      lastState: 'new',
    });
    list.push({ id, token });
  }
  return list;
}

async function readWb(h, id) {
  const raw = await h.kv.get('wb:acct:' + id, 'text');
  return raw ? __test._openRecord(MASTER_KEY, INFO.wb, raw, 'acct:' + id) : null;
}

function bjToday() {
  return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
}

test('分片自请求不可用（模拟 1042）：批量每次只本地处理 1 个分片，账号不被记失败，下一轮续跑完成', async (t) => {
  const { outbound } = wbMock();
  let selfCalls = 0;
  const h = await createHarness({
    outbound,
    selfHandler: async () => {
      selfCalls++;
      return new Response('error code: 1042', { status: 500, headers: { 'content-type': 'text/plain' } });
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const accts = await seedWb(h, 4);

  const first = await (await h.fetch('/wb/api/run', { method: 'POST', headers, body: '{}' })).json();
  assert.equal(first.checked, 3, JSON.stringify(first));
  assert.equal(first.busy, 1, JSON.stringify(first));
  assert.equal(first.failed, 0);
  assert.match(first.warning || '', /分片自请求不可用/);
  const byId = new Map(first.results.map((r) => [r.id, r]));
  for (let i = 0; i < 3; i++) {
    assert.equal(byId.get(accts[i].id).state, 'checked');
    assert.equal((await readWb(h, accts[i].id)).lastState, 'checked');
  }
  // 第 4 个账号没轮到：保持原样，不能被写成 error
  const untouched = await readWb(h, accts[3].id);
  assert.equal(untouched.lastState, 'new');
  assert.equal(untouched.lastRun, undefined);
  assert.equal(untouched.failStreak || 0, 0);
  assert.equal(byId.get(accts[3].id).state, 'busy');
  assert.ok(selfCalls >= 1, '应该尝试过自请求并失败');

  const second = await (await h.fetch('/wb/api/run', { method: 'POST', headers, body: '{}' })).json();
  assert.equal(second.busy, 0, JSON.stringify(second));
  assert.equal(second.failed, 0);
  for (const a of accts) {
    const rec = await readWb(h, a.id);
    assert.equal(rec.lastState, 'checked');
    assert.equal(rec.lastOkDate, bjToday());
  }
});

test('本地兜底遇到 Too many subrequests：当前与剩余账号保持原状态并返回 busy，不写 error/failStreak', async (t) => {
  const tokens = [1, 2, 3].map((i) => futureJwt({ sub: 'cap-' + i }));
  const { outbound } = wbMock({ exhaustOnToken: tokens[1] });
  const h = await createHarness({
    outbound,
    selfHandler: async () => new Response('error code: 1042', { status: 500 }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const accts = [];
  for (let i = 1; i <= 3; i++) {
    const id = 'wb-cap-' + i;
    await h.seedAccount('wb', {
      id,
      label: 'WB cap ' + i,
      region: 'cn',
      accessToken: tokens[i - 1],
      refreshToken: 'rt-' + i,
      lastState: 'new',
    });
    accts.push(id);
  }

  const res = await (await h.fetch('/wb/api/run', { method: 'POST', headers, body: '{}' })).json();
  assert.equal(res.checked, 1, JSON.stringify(res));
  assert.equal(res.busy, 2, JSON.stringify(res));
  assert.equal(res.failed, 0, JSON.stringify(res));

  const ok = await readWb(h, accts[0]);
  assert.equal(ok.lastState, 'checked');
  for (const id of accts.slice(1)) {
    const rec = await readWb(h, id);
    assert.equal(rec.lastState, 'new', id + ' 不能被写成 error');
    assert.equal(rec.lastRun, undefined, id + ' 不应写入 lastRun');
    assert.equal(rec.failStreak || 0, 0, id + ' 不应累计 failStreak');
    assert.doesNotMatch(String(rec.lastMsg || ''), /子请求|资源/);
  }
});

test('全部分步任务在分片自请求不可用时也能逐轮完成，不留下「子请求超限」失败账号', async (t) => {
  const { outbound } = wbMock();
  const h = await createHarness({
    outbound,
    selfHandler: async () => new Response('error code: 1042', { status: 500 }),
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  const accts = await seedWb(h, 4, 'wb-all');

  const start = await h.fetch('/api/run-all', { method: 'POST', headers, body: '{}' });
  assert.equal(start.status, 202);
  const { jobId } = await start.json();

  let job = null;
  for (let i = 0; i < 60; i++) {
    const r = await h.fetch('/api/jobs/' + jobId, { headers: { cookie } });
    job = await r.json();
    if (job.status === 'done' || job.status === 'error') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(job, '应能读到任务状态');
  assert.equal(job.status, 'done', JSON.stringify(job));
  const wb = job.result && job.result.wb;
  assert.ok(wb, '结果应包含 wb 平台：' + JSON.stringify(job.result));
  assert.equal(wb.failed, 0, JSON.stringify(wb));
  assert.equal(wb.busy, 0, JSON.stringify(wb));
  assert.equal(wb.count, 4);
  for (const a of accts) {
    const rec = await readWb(h, a.id);
    assert.equal(rec.lastState, 'checked');
  }
});

test('isRuntimeLimitError 只把 invocation 级限制认作资源错误', () => {
  assert.equal(__test.isRuntimeLimitError(new Error('Too many subrequests.')), true);
  assert.equal(__test.isRuntimeLimitError(new Error('Worker exceeded resource limits')), true);
  assert.equal(__test.isRuntimeLimitError(new Error('Worker 子请求数超限（单次调用限制），已停止本次运行')), true);
  assert.equal(__test.isRuntimeLimitError(new Error('签到失败 code=9074')), false);
  assert.equal(__test.isRuntimeLimitError(null), false);
});
