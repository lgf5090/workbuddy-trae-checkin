import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse } from './helpers.mjs';

const PLATFORMS = ['trae', 'wb', 'qoder', 'doubao', 'mm'];

test('5 平台 run-batch 收到过期 deadline 全部返回 busy 且零上游调用', async (t) => {
  let outboundCalls = 0;
  const h = await createHarness({
    outbound: async () => {
      outboundCalls++;
      return jsonResponse({ error: 'should not be called' }, 502);
    },
  });
  t.after(() => h.dispose());
  for (const p of PLATFORMS) {
    await h.seedAccount(p, {
      id: 'a1',
      label: p + '-A',
      lastState: 'new',
      accessToken: 'at',
      refreshToken: 'rt',
      token: 't',
    });
  }
  const { cookie } = await h.login();
  const headers = { ...cookieHeader(cookie), 'content-type': 'application/json' };
  for (const p of PLATFORMS) {
    const res = await h.fetch(`/${p}/api/run-batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ids: ['a1'], deadline: Date.now() - 1000, batchLocked: true }),
    });
    assert.equal(res.status, 200, p + ' run-batch 应返回 200');
    const body = await res.json();
    assert.equal(body.results.length, 1, p + ' 应返回唯一账号结果');
    assert.equal(body.results[0].state, 'busy', p + ' 过期 deadline 必须返回 busy');
    assert.match(body.results[0].msg, /时间预算/, p + ' busy 文案应说明时间预算已到');
  }
  assert.equal(outboundCalls, 0, '过期 deadline 不应触发任何上游请求');
});