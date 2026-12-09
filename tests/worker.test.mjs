import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../worker.js';
import worker from '../worker.js';

const MASTER = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');
const b64urlJson = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

function makeKV(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '', cursor } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = Number(cursor || 0);
      const page = keys.slice(start, start + 1000);
      return {
        keys: page.map((name) => ({ name })),
        list_complete: start + 1000 >= keys.length,
        cursor: String(start + 1000),
      };
    },
  };
}

test('jwtExp 兼容秒/毫秒/TokenExpireAt/非法值', () => {
  const sec = 1700000000;
  assert.equal(__test.jwtExp('a.' + b64urlJson({ exp: sec }) + '.c'), sec);
  assert.equal(__test.jwtExp('a.' + b64urlJson({ exp: sec * 1000 }) + '.c'), sec);
  assert.equal(__test.jwtExp('a.' + b64urlJson({ TokenExpireAt: sec }) + '.c'), sec);
  assert.equal(__test.jwtExp('not-a-jwt'), 0);
});

test('safeEqual 比较字符串', () => {
  assert.equal(__test.safeEqual('abc', 'abc'), true);
  assert.equal(__test.safeEqual('abc', 'abd'), false);
  assert.equal(__test.safeEqual('abc', 'abcd'), false);
});

test('isPublicHttpsUrl 拒绝内网和 http', () => {
  assert.equal(__test.isPublicHttpsUrl('https://api.day.app'), true);
  assert.equal(__test.isPublicHttpsUrl('http://api.day.app'), false);
  assert.equal(__test.isPublicHttpsUrl('https://localhost:8080'), false);
  assert.equal(__test.isPublicHttpsUrl('https://127.0.0.1'), false);
  assert.equal(__test.isPublicHttpsUrl('https://10.1.2.3'), false);
  assert.equal(__test.isPublicHttpsUrl('https://192.168.1.2'), false);
  assert.equal(__test.isPublicHttpsUrl('https://172.20.0.1'), false);
});

test('AAD v2 加密：绑定 key，换 key 解不开，v1 兼容', async () => {
  const obj = { id: 'a1', label: '甲', refreshToken: 'secret' };
  const sealed = await __test._sealRecord(MASTER, 'trae-signin/v1/account', obj, 'acct:a1');
  assert.match(sealed, /"v":2/);
  const opened = await __test._openRecord(MASTER, 'trae-signin/v1/account', sealed, 'acct:a1');
  assert.deepEqual(opened, obj);
  await assert.rejects(() => __test._openRecord(MASTER, 'trae-signin/v1/account', sealed, 'acct:a2'));

  const v1 = await __test._sealRecord(MASTER, 'trae-signin/v1/account', obj);
  assert.match(v1, /"v":1/);
  assert.deepEqual(await __test._openRecord(MASTER, 'trae-signin/v1/account', v1), obj);
});

test('会话令牌：签名/验签/篡改/过期', async () => {
  const env = { MASTER_KEY: MASTER };
  const s = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, s.token), true);
  assert.equal(await __test.verifySession(env, s.token.slice(0, -1) + 'x'), false);
  const expired = await __test.signSession(env, -1);
  assert.equal(await __test.verifySession(env, expired.token), false);
});

test('登出水位让旧会话失效，新会话仍有效', async () => {
  const kv = makeKV();
  const env = { MASTER_KEY: MASTER, KV: kv };
  const old = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, old.token), true);
  await new Promise((r) => setTimeout(r, 2));
  await __test.revokeSessions(env);
  assert.equal(await __test.verifySession(env, old.token), false);
  const fresh = await __test.signSession(env, 60);
  assert.equal(await __test.verifySession(env, fresh.token), true);
});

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

test('pageAssets 把 style/script 拆成 /app.css 和 /app.js', () => {
  const a = __test.pageAssets();
  assert.equal(a.html.includes('<style>'), false);
  assert.equal(a.html.includes('<script>'), false);
  assert.match(a.html, /\/app\.css\?v=/);
  assert.match(a.html, /\/app\.js\?v=/);
  assert.equal(a.css.length > 100, true);
  assert.equal(a.js.length > 100, true);
  assert.match(a.html, /签到控制台/);
});

test('hashHex 稳定且能区分内容', () => {
  assert.equal(__test.hashHex('abc'), __test.hashHex('abc'));
  assert.notEqual(__test.hashHex('abc'), __test.hashHex('abd'));
});

/* ---------------- handler 级：走真实路由，覆盖共享管道 ---------------- */

/** 带 metadata 的 KV 桩：共享管道依赖 KV.list 的 metadata 走免解密分支 */
function makeScopedKV() {
  const m = new Map();
  return {
    async get(k) {
      const e = m.get(k);
      return e ? e.value : null;
    },
    async put(k, v, o = {}) {
      m.set(k, { value: String(v), metadata: o.metadata ?? null });
    },
    async delete(k) {
      m.delete(k);
    },
    async list({ prefix = '' } = {}) {
      const keys = [...m.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([name, e]) => ({ name, metadata: e.metadata }));
      return { keys, list_complete: true, cursor: '' };
    },
  };
}

function makeEnv() {
  return {
    KV: makeScopedKV(),
    MASTER_KEY: MASTER,
    ADMIN_TOKEN: 'admin-pass',
    CRON_SECRET: 'cron-pass',
    INTERNAL_SECRET: 'internal-pass',
  };
}

const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

async function call(env, path, { method = 'GET', body, token = 'internal-pass' } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-Admin-Token'] = token;
  return worker.fetch(
    new Request('https://signin.test' + path, {
      method,
      headers,
      body: body == null ? undefined : JSON.stringify(body),
    }),
    env,
    { waitUntil() {} }
  );
}

/** 预置一条账号密文（v2 + AAD），模拟老记录没有 metadata 的情况 */
async function seedAccount(env, prefix, info, acct) {
  const key = prefix + 'acct:' + acct.id;
  const sealed = await __test._sealRecord(MASTER, info, acct, 'acct:' + acct.id);
  await env.KV.put(key, sealed);
}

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
  // 令牌 / Cookie 这类能冒用身份的字段不能下发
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

test('共享管道：四个平台的路由都挂上了，坏记录标记为 broken', async () => {
  const env = makeEnv();
  // 一条解不开的密文：列表不能整体 500，只把这条标成 broken
  await env.KV.put('trae:acct:bad', '{"v":2,"s":"x","i":"y","d":"z"}');

  for (const p of ['trae', 'wb', 'qoder', 'doubao']) {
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

  // 存活检查：任何探针直接打，返回固定 ok，不带缓存
  const health = await call(env, '/health', { token: '' });
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  assert.equal(health.headers.get('cache-control'), 'no-store');

  // 本机脚本：要能在没有登录态的另一台机器上直接 curl 下来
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
  assert.equal(data.upstream.doubao.client, '2.33.5');
  // 返回值里不能带任何密钥
  assert.equal(JSON.stringify(data).includes(env.MASTER_KEY), false);
  assert.equal(JSON.stringify(data).includes(env.ADMIN_TOKEN), false);

  // Qoder 支持覆盖：只有国际版被改，国内版保持默认
  env.QODER_CLIENT_VERSION_INTL = '0.9.9';
  const d2 = await (await call(env, '/api/version')).json();
  assert.equal(d2.upstream.qoder.intl, '0.9.9');
  assert.equal(d2.upstream.qoder.cn, '0.4.8');
});


