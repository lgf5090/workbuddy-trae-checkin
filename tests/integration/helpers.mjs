import { Miniflare, NoOpLog, convertV4MiniflareOptions } from 'miniflare';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { __test } from '../../worker.js';

// 设置后启用 workerd 内 V8 精确覆盖率：每次 dispose 前导出本 harness 的覆盖率到该目录
const COVERAGE_DIR = process.env.WORKERD_COVERAGE_DIR || '';
const COVERAGE_PATH = '/__workerd_coverage__';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MASTER_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');
export const ADMIN_TOKEN = 'test-admin-token';
export const CRON_SECRET = 'test-cron-secret';
export const INTERNAL_SECRET = 'test-internal-secret';
export const SESSION_SECRET = 'test-session-secret';
export const INFO = {
  trae: 'trae-signin/v1/account',
  wb: 'wb-signin/v1/account',
  qoder: 'qoder-signin/v1/account',
  doubao: 'doubao-signin/v1/account',
  mm: 'minimax-signin/v1/account',
};
const PREFIX = { trae: 'trae:', wb: 'wb:', qoder: 'qoder:', doubao: 'doubao:', mm: 'mm:' };

const DEFAULT_BINDINGS = {
  ADMIN_TOKEN,
  MASTER_KEY,
  CRON_SECRET,
  INTERNAL_SECRET,
  SESSION_SECRET,
  QQ_DAILY_LIMIT: '100',
  // 测试默认关掉结构化日志，避免 96 项集成测试刷屏；需要断言日志时单独传 LOG_LEVEL
  LOG_LEVEL: 'silent',
};

function defaultOutbound(request) {
  return new Response(JSON.stringify({ error: 'unmocked upstream: ' + request.url }), {
    status: 502,
    headers: { 'content-type': 'application/json' },
  });
}

export async function createHarness({ bindings = {}, outbound = defaultOutbound, origin = 'https://worker.test', ratelimits, selfHandler } = {}) {
  const selfHost = new URL(origin).hostname;
  const outboundService = async (request) => {
    const url = new URL(request.url);
    if (url.hostname === selfHost) {
      // 生产环境上 Worker 公网回环 fetch 会被平台以 1042 拒绝；用 selfHandler 可以模拟这条失败路径。
      if (selfHandler) return selfHandler(request);
      // 让 Worker 对自身 origin 的 fetch 回到同一个 Miniflare 实例，
      // 这样可以真实验证 /api/run 的自请求路径，而不是只测本地降级。
      return mf.dispatchFetch(request.url, request);
    }
    return outbound(request);
  };

  const mf = new Miniflare(convertV4MiniflareOptions(COVERAGE_DIR
    ? {
        // 覆盖率模式需要入口 + coverage-start + worker.js 三个模块同时进入 workerd
        modulesRoot: ROOT,
        modules: [
          { path: path.join(ROOT, 'tests/integration/coverage-entry.mjs'), type: 'ESModule' },
          { path: path.join(ROOT, 'tests/integration/coverage-start.mjs'), type: 'ESModule' },
          { path: path.join(ROOT, 'worker.js'), type: 'ESModule' },
        ],
        compatibilityDate: '2026-12-10',
        compatibilityFlags: ['nodejs_compat', 'enable_nodejs_inspector_local_dev', 'enable_nodejs_inspector_module'],
        kvNamespaces: ['KV'],
        bindings: { ...DEFAULT_BINDINGS, ...bindings },
        ...(ratelimits ? { ratelimits } : {}),
        outboundService,
        log: new NoOpLog(),
      }
    : {
        scriptPath: path.join(ROOT, 'worker.js'),
        modules: true,
        compatibilityDate: '2026-12-10',
        kvNamespaces: ['KV'],
        bindings: { ...DEFAULT_BINDINGS, ...bindings },
        ...(ratelimits ? { ratelimits } : {}),
        outboundService,
        log: new NoOpLog(),
      }));

  const kv = await mf.getKVNamespace('KV');
  const env = await mf.getBindings();

  async function fetch(pathname, init = {}) {
    return mf.dispatchFetch(origin + pathname, init);
  }

  async function login(password = ADMIN_TOKEN) {
    const res = await fetch('/api/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const setCookie = res.headers.get('set-cookie') || '';
    return { res, cookie: setCookie.split(';')[0] || '' };
  }

  async function seedAccount(platform, acct, { metadata } = {}) {
    const key = PREFIX[platform] + 'acct:' + acct.id;
    const sealed = await __test._sealRecord(MASTER_KEY, INFO[platform], acct, 'acct:' + acct.id);
    await kv.put(key, sealed, metadata ? { metadata } : undefined);
    return { key, sealed };
  }

  async function clearKV() {
    let cursor;
    do {
      const r = await kv.list({ cursor });
      await Promise.all(r.keys.map((k) => kv.delete(k.name)));
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
  }

  async function dispose() {
    if (COVERAGE_DIR) {
      // 在关闭 Miniflare 前导出本 isolate 的 V8 精确覆盖率（每个 harness 一份文件，由聚合脚本合并）
      let dumpTimer;
      try {
        const res = await Promise.race([
          mf.dispatchFetch(origin + COVERAGE_PATH),
          new Promise((resolve) => { dumpTimer = setTimeout(() => resolve(null), 5000); }),
        ]);
        if (res && res.ok) {
          fs.mkdirSync(COVERAGE_DIR, { recursive: true });
          const file = path.join(
            COVERAGE_DIR,
            'cov-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json',
          );
          fs.writeFileSync(file, await res.text());
        } else {
          console.warn('[harness] coverage dump failed:', res ? res.status : 'timeout');
        }
      } catch (e) {
        console.warn('[harness] coverage dump error:', String((e && e.message) || e));
      } finally {
        if (dumpTimer) clearTimeout(dumpTimer);
      }
    }
    // Miniflare 偶发在关闭阶段卡住：最多等 5 秒，超时只提示不阻塞测试进程退出
    let timer;
    try {
      await Promise.race([
        mf.dispose(),
        new Promise((resolve) => { timer = setTimeout(() => { console.warn('[harness] dispose timeout (5s)'); resolve(); }, 5000); }),
      ]);
    } catch (e) {
      console.warn('[harness] dispose failed:', String((e && e.message) || e));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { mf, kv, env, fetch, login, seedAccount, clearKV, dispose };
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 按 URL pathname 返回固定 JSON 的 outbound mock */
export function routeMock(routes, fallback) {
  return async (request) => {
    const u = new URL(request.url);
    const key = u.origin + u.pathname;
    const hit = routes[key] || routes[u.pathname];
    if (hit) {
      if (typeof hit === 'function') return hit(request, u);
      return jsonResponse(hit.body ?? hit, hit.status ?? 200);
    }
    if (fallback) return fallback(request, u);
    return jsonResponse({ error: 'no mock for ' + key }, 502);
  };
}

export function cookieHeader(cookie) {
  return { Cookie: cookie };
}

export function futureJwt(payload = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ exp: now + 3600, ...payload })).toString('base64url');
  return 'eyJhbGciOiJub25lIn0.' + body + '.sig';
}

/** 按 worker 的规则签一枚内部自请求令牌，用于直接验证 run-one 的 HMAC 鉴权 */
export async function internalToken(secret, method, path, bodyText = '', exp = Date.now() + 60000, origin = 'https://worker.test') {
  const digest = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(bodyText || ''))),
  ).toString('base64url').slice(0, 32);
  const dest = String(origin || '').replace(/\/+$/, '');
  const msg = 'v2|' + exp + '|' + String(method).toUpperCase() + '|' + path + '|' + dest + '|' + digest;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
  return 'v2.' + exp + '.' + Buffer.from(sig).toString('base64url');
}
