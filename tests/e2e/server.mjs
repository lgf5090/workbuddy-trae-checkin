import http from 'node:http';
import { __test } from '../../src/index.js';

/**
 * 纯前端 E2E 用的静态服务器：
 * 直接把 src/ui/page.js 里的 PAGE_HTML / PAGE_CSS / PAGE_JS 端出来，
 * 不启动 wrangler、不碰 KV；/api/* 全部由 Playwright 拦截并 mock。
 */
const { html, css, js } = __test.pageAssets();
const port = Number(process.env.E2E_PORT || 4173);

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const path = url.pathname;
  const send = (status, type, body, extraHeaders = {}) => {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      ...extraHeaders,
    });
    res.end(body);
  };

  if (path === '/') {
    return send(200, 'text/html; charset=utf-8', html, {
      'content-security-policy':
        "default-src 'self' blob:; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'cross-origin-opener-policy': 'same-origin-allow-popups',
      'cross-origin-resource-policy': 'same-origin',
    });
  }
  if (path === '/app.css') return send(200, 'text/css; charset=utf-8', css);
  if (path === '/app.js') return send(200, 'text/javascript; charset=utf-8', js);
  if (path === '/health') return send(200, 'text/plain; charset=utf-8', 'ok');
  if (path === '/favicon.svg') {
    return send(200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>');
  }
  send(404, 'text/plain; charset=utf-8', 'not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[e2e] static server ready: http://127.0.0.1:${port}`);
});
