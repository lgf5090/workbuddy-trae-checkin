import test from 'node:test';
import assert from 'node:assert/strict';
import { call, makeEnv, seedAccount, today } from './helpers.mjs';

test('共享管道：列表读密文、改名后走 metadata、删除后清空', async () => {
  const env = makeEnv();
  await seedAccount(env, 'doubao:', 'doubao-signin/v1/account', {
    id: 'd1',
    label: '豆包-测试',
    kind: 'work',
    cookie: 'sessionid=secret',
    lastState: 'checked',
    lastOkDate: today,
    lastRun: Date.now(),
    totalCredit: 12,
  });

  let res = await call(env, '/doubao/api/list');
  assert.equal(res.status, 200);
  let data = await res.json();
  assert.equal(data.count, 1);
  assert.equal(data.accounts[0].label, '豆包-测试');
  assert.equal(data.accounts[0].kindName, '豆包工作');
  assert.equal(data.accounts[0].signedToday, true);
  assert.equal(data.accounts[0].totalCredit, 12);
  assert.equal('cookie' in data.accounts[0], false);

  res = await call(env, '/doubao/api/rename', { method: 'POST', body: { id: 'd1', label: '改过的备注' } });
  assert.equal(res.status, 200);

  res = await call(env, '/doubao/api/list');
  data = await res.json();
  assert.equal(data.accounts[0].label, '改过的备注');

  res = await call(env, '/doubao/api/remove', { method: 'POST', body: { id: 'd1' } });
  assert.equal(res.status, 200);
  res = await call(env, '/doubao/api/list');
  data = await res.json();
  assert.equal(data.count, 0);
});

test('共享管道：五个平台的路由都挂上了，坏记录标记为 broken', async () => {
  const env = makeEnv();
  await env.KV.put('trae:acct:bad', '{"v":2,"s":"x","i":"y","d":"z"}');

  for (const p of ['trae', 'wb', 'qoder', 'doubao', 'mm']) {
    const res = await call(env, `/${p}/api/list`);
    assert.equal(res.status, 200, p + ' 列表应可用');
    const data = await res.json();
    assert.equal(Array.isArray(data.accounts), true);
    assert.equal(typeof data.broken, 'number');
  }

  const res = await call(env, '/trae/api/list');
  const data = await res.json();
  assert.equal(data.broken, 1);
  assert.deepEqual(data.brokenIds, ['bad']);
});

test('共享管道：未带口令 401，错误口令也 401', async () => {
  const env = makeEnv();
  let res = await call(env, '/wb/api/list', { token: '' });
  assert.equal(res.status, 401);
  res = await call(env, '/wb/api/list', { token: 'wrong' });
  assert.equal(res.status, 401);
  res = await call(env, '/wb/api/list');
  assert.equal(res.status, 200);
});

test('共享管道：批量签到在没有账号时返回空结果并带上汇总字段', async () => {
  const env = makeEnv();
  const res = await call(env, '/qoder/api/run', { method: 'POST' });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.accounts, 0);
  assert.equal(data.count, 0);
  assert.deepEqual(data.results, []);
  assert.equal(typeof data.cooling, 'number');
});

test('公开入口：/health 与 /qq/openid-helper.mjs 不需要口令且不含密钥', async () => {
  const env = makeEnv();

  const health = await call(env, '/health', { token: '' });
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  assert.equal(health.headers.get('cache-control'), 'no-store');

  const helper = await call(env, '/qq/openid-helper.mjs', { token: '' });
  assert.equal(helper.status, 200);
  assert.match(helper.headers.get('content-type') || '', /javascript/);
  const body = await helper.text();
  assert.match(body, /^#!\/usr\/bin\/env node/);
  for (const secret of [env.MASTER_KEY, env.ADMIN_TOKEN, env.INTERNAL_SECRET, env.CRON_SECRET]) {
    assert.equal(body.includes(secret), false, '脚本里不能出现任何密钥');
  }
});

test('上游版本核对：/api/version 需要登录，环境变量覆盖能反映到返回值', async () => {
  const env = makeEnv();

  let res = await call(env, '/api/version', { token: '' });
  assert.equal(res.status, 401);

  res = await call(env, '/api/version');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(typeof data.build, 'string');
  assert.equal(data.upstream.trae.ide, '1.107.1');
  assert.equal(data.upstream.qoder.cn, '0.4.8');
  assert.equal(data.upstream.qoder.intl, '0.4.8');
  assert.equal(data.upstream.doubao.client, '2.36.10');
  assert.equal(JSON.stringify(data).includes(env.MASTER_KEY), false);
  assert.equal(JSON.stringify(data).includes(env.ADMIN_TOKEN), false);
  assert.equal(data.metrics.enabled, false);

  env.QODER_CLIENT_VERSION_INTL = '0.9.9';
  const d2 = await (await call(env, '/api/version')).json();
  assert.equal(d2.upstream.qoder.intl, '0.9.9');
  assert.equal(d2.upstream.qoder.cn, '0.4.8');

  env.METRICS = { writeDataPoint() {} };
  const d3 = await (await call(env, '/api/version')).json();
  assert.equal(d3.metrics.enabled, true);
});
