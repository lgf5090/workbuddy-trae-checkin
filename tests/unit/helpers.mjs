import { __test } from '../../src/index.js';

export const MASTER = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');
export const b64urlJson = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

export function makeKV(seed = {}) {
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

/** 带 metadata 的 KV 桩：共享管道依赖 KV.list 的 metadata 走免解密分支 */
export function makeScopedKV() {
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

export function makeEnv() {
  return {
    KV: makeScopedKV(),
    MASTER_KEY: MASTER,
    ADMIN_TOKEN: 'admin-pass',
    CRON_SECRET: 'cron-pass',
    INTERNAL_SECRET: 'internal-pass',
  };
}

export const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

export async function call(env, path, { method = 'GET', body, token = 'internal-pass' } = {}) {
  const { default: worker } = await import('../../src/index.js');
  const headers = { 'Content-Type': 'application/json' };
  if (token === 'internal-pass') {
    // 共享管道测试用真实会话，而不是 INTERNAL_SECRET；后者现在只允许 run-one。
    const s = await __test.signSession(env);
    headers.Cookie = '__Host-sid=' + s.token;
  } else if (token) {
    headers['X-Admin-Token'] = token;
  }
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

/** 预置一条账号密文（v2 + AAD），模拟没有 metadata 的老记录 */
export async function seedAccount(env, prefix, info, acct) {
  const key = prefix + 'acct:' + acct.id;
  const sealed = await __test._sealRecord(MASTER, info, acct, 'acct:' + acct.id);
  await env.KV.put(key, sealed);
}
