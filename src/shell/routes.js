/**
 * 入口路由：控制台 / 管理接口 / 模块转发
 */
import { effectiveVersions } from '../config/upstream.js';
import { PLATFORM_KEYS } from '../config/platforms.js';
import { SESSION_TTL, checkAdmin, checkLoginRate, clearLoginRate, cookieValue, edgeLoginLimit, guardAdmin, invalidateSessionDev, rateLimitIp, recordLoginFailure, requireCron, revokeSessions, safeEqual, sessionCookie, sessionFloor, signSession, trustedCtx } from '../core/auth.js';
import { QQ_OPENID_HELPER, isEmailAddress, isPublicHttpsUrl, loadNotifyConfigStrict, notifyChannels, notifyConfigForUi, notifyManualFailure, notifyRun, openidHelperSha256, saveNotifyConfig, sendLoginAlertThrottled } from '../core/notify.js';
import { SELF_ORIGIN_KEY, checkCrossSite, rememberSelfOrigin } from '../core/self-origin.js';
import { masterKeyCandidates, oldMasterKeys } from '../lib/crypto.js';
import { _dec, b64urlDecode } from '../lib/encoding.js';
import { MAX_BODY_BYTES, json, readBody } from '../lib/http.js';
import { friendlyError, logError, logEvent, recordMetric } from '../lib/log.js';
import { runBudgetMs } from '../lib/runtime.js';
import { IMPORT_BATCH, backupIterations, backupPassphraseLenOk, backupPassphraseOk, decryptBackup, encryptBackup, exportAllAccounts, importAllAccounts } from './backup.js';
import { cronPlatforms, runCronJob } from './cron.js';
import { PLATFORM_RUNTIME, setAllAccountsEnabled } from './env.js';
import { advanceRunAllJob, chainOriginFor, resolveSelfOrigin, runCronJobChain, startRunAllJob } from './jobs.js';
import { migrateMasterKey } from './rekey.js';
import { buildStats } from './stats.js';
import { BUILD, FAVICON_SVG, appleIcon, assetResponse, htmlResponse, pageAssets, pageEtag } from '../ui/page.js';


let _selfOriginCleared = false;
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    // 所有非安全方法都要过 CSRF 闸门：目前 Cookie 是 SameSite=Strict 能挡住跨站，
    // 但一旦有人为了外链跳转把 Cookie 放宽成 Lax，所有写接口会立刻暴露。
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const denied = checkCrossSite(request, url);
      if (denied) return json({ error: denied }, 403);
    }

    // 请求体上限：所有写接口共用，避免超大 body 直接进 JSON 解析。
    // Content-Length 缺失（chunked）时交给 readBody 流式限长；存在但不是合法数字时直接拒绝，
    // 否则 NaN > 上限 恒为 false，预检查会被静默绕过。
    const clHeader = request.headers.get('Content-Length');
    if (clHeader !== null) {
      const contentLength = Number(clHeader);
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        return json({ error: 'Content-Length 不合法' }, 400);
      }
      if (contentLength > MAX_BODY_BYTES) {
        return json({ error: '请求体过大（上限 1MB）' }, 413);
      }
    }

    // 只在管理员鉴权通过时记录 origin，避免未鉴权请求（/health、favicon、爬虫）污染
    // __self_origin__；配置了 WORKER_URL 时以它为准，不读也不写这个 KV 键。
    if (env.KV) {
      if (String(env.WORKER_URL || '').trim()) {
        // 配置 WORKER_URL 时清掉旧的自学习值：否则以后删掉 WORKER_URL 会复活一个过期 origin
        if (!_selfOriginCleared) {
          _selfOriginCleared = true;
          ctx.waitUntil(env.KV.delete(SELF_ORIGIN_KEY).catch(() => {}));
        }
      } else {
        const given =
          request.headers.get('X-Admin-Token') ||
          (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
        if (env.ADMIN_TOKEN && safeEqual(given, env.ADMIN_TOKEN)) {
          rememberSelfOrigin(env, ctx, url.origin);
        }
      }
    }

    try {
      // 站点图标：不需要登录，允许浏览器长缓存
      if (path === '/favicon.svg') {
        return new Response(FAVICON_SVG, {
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, max-age=604800',
          },
        });
      }
      if (path === '/favicon.ico') return Response.redirect(url.origin + '/favicon.svg', 302);
      if (path === '/apple-touch-icon.png') {
        return new Response(appleIcon(), {
          headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=604800' },
        });
      }

      // 存活检查：故意不鉴权，任何探针都能打；只回一个 ok，不含版本、配置或环境信息
      if (path === '/health') {
        return new Response('ok', {
          headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
        });
      }

      if (path === '/app.css') return assetResponse(pageAssets().css, 'text/css; charset=utf-8', request);
      if (path === '/app.js') return assetResponse(pageAssets().js, 'text/javascript; charset=utf-8', request);

      if (path === '/' || path === '/index.html') {
        const etag = '"' + pageEtag() + '"';
        if (request.headers.get('If-None-Match') === etag) {
          return new Response(null, { status: 304, headers: { ETag: etag } });
        }
        return htmlResponse(pageAssets().html);
      }

      if (path === '/cron') {
        if (method !== 'POST') return json({ error: '请使用 POST' }, 405);
        const c = requireCron(request, env);
        if (!c.ok) {
          // CRON_SECRET 与登录口令一样是共享秘密：失败必须进入同一失败桶并消耗边缘限流，
          // 否则 /cron 就是一条不计数的爆破通道（审计第 14 条）。
          // 未配置 CRON_SECRET 是部署错误（500），不做计数，避免匿名流量把它当爆破刷。
          if (String(env.CRON_SECRET || '')) {
            const ip = request.headers.get('CF-Connecting-IP') || '';
            const edge = await edgeLoginLimit(env, ip);
            if (edge.blocked) return json({ error: '尝试过多，请稍后重试' }, 429);
            const rl = await checkLoginRate(env, ip);
            if (rl.blocked) {
              return json({ error: `尝试过多，请 ${rl.retryAfter} 秒后重试` }, 429);
            }
            const rec = await recordLoginFailure(env, ip);
            await sendLoginAlertThrottled(env, ctx, ip, rec);
          }
          return c.res;
        }
        // 外部调度器（cron-job.org / GitHub Actions / curl）通常 30~60 秒就超时：
        // 同步跑完再返回，账号多时客户端会先断开。改成后台分步任务 + 立即 202：
        // 每步约 20s（waitUntil 只有 ~30s 墙钟），没跑完会用自请求继续驱动下一步，
        // 直到所有账号都拿到结果才写 system:cron:last 并发通知。
        rememberSelfOrigin(env, ctx, url.origin);
        ctx.waitUntil((async () => {
          try {
            // 没配 WORKER_URL 且还没学到 origin 时，用本次 /cron 请求自己的域名兜底：
            // 调用方已经过了 CRON_SECRET 鉴权，这个 origin 就是部署本身，能立刻自请求续跑。
            const origin = (await resolveSelfOrigin(env)) || url.origin;
            const jobId = await startRunAllJob(env, { force: false, source: 'cron', cron: 'external' });
            if (!jobId) {
              // 没绑定 KV：退回旧的一次性运行（单步）
              await runCronJob(env, 'external', ctx, { deadline: Date.now() + Math.min(runBudgetMs(env), 25000) });
              return;
            }
            await runCronJobChain(env, origin, jobId, ctx);
          } catch (e) {
            logError(env, 'cron.external_failed', e, {});
          }
        })());
        return json({ accepted: true }, 202);
      }

      // 扫码登录只保留已鉴权的 /trae/api/login/claim（粘贴回调地址）；
      // 未鉴权的 /oauth/callback 已移除，避免账号注入与 host SSRF。

      if (path === '/api/ping') {
        // 登录接口只接受 POST：避免密码出现在 GET 查询/日志/代理缓存场景（Cookie 探测走 /api/session）
        if (method !== 'POST') return json({ error: '登录接口请使用 POST' }, 405);
        // 登录接口在鉴权前只接受很小的 JSON；大包直接拒绝，避免先把内存读满再丢弃。
        // header 缺失或不可信（chunked）时由 readBody 的流式上限兜底。
        const cl = Number(request.headers.get('content-length') || 0);
        if (Number.isFinite(cl) && cl > 64 * 1024) {
          return json({ error: '登录请求体过大' }, 413);
        }
        const ip = request.headers.get('CF-Connecting-IP') || '';
        // 已持有有效会话的请求不受 IP 限流影响：避免同 NAT 下其他人的失败连坐管理员。
        const preSession = await checkAdmin(request, env);
        if (preSession.ok) {
          rememberSelfOrigin(env, ctx, url.origin);
          return json({ ok: true, via: preSession.via });
        }
        const rl = await checkLoginRate(env, ip);
        if (rl.blocked) return json({ error: `登录尝试过多，请 ${rl.retryAfter} 秒后重试` }, 429);
        const body = await readBody(request, 64 * 1024);
        if (!body) return json({ error: '登录请求体格式错误' }, 400);
        const pwd = String(body.password || '');
        // Header 里的 X-Admin-Token / Authorization 也是密码候选：
        // 之前只对 POST body 计限流，GET + Header 可以无限猜 ADMIN_TOKEN。
        const headerPwd = String(
          request.headers.get('X-Admin-Token') ||
          (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
          ''
        ).trim();
        const triedPassword = !!(pwd || headerPwd);
        // 只对真正提交密码的请求计边缘限流，避免页面刷新（纯 Cookie 探测）消耗配额
        if (triedPassword) {
          const edge = await edgeLoginLimit(env, ip);
          if (edge.blocked) return json({ error: '登录尝试过多，请稍后重试' }, 429);
        }
        const isPassword =
          (pwd && env.ADMIN_TOKEN && safeEqual(pwd, env.ADMIN_TOKEN)) ||
          (headerPwd && env.ADMIN_TOKEN && safeEqual(headerPwd, env.ADMIN_TOKEN));
        if (!isPassword) {
          const a = await checkAdmin(request, env);
          if (!a.ok) {
            // 只有确实提交了密码（body 或 Header）的失败才进入密码错误桶；
            // 未鉴权 GET / 空密码 / 纯 Cookie 探测不应能被跨站请求用来锁死管理员。
            if (triedPassword) {
              logEvent(env, 'warn', 'login.failed', { ip: rateLimitIp(ip) });
              const rec = await recordLoginFailure(env, ip);
              await sendLoginAlertThrottled(env, ctx, ip, rec);
            }
            return json({ error: triedPassword ? '登录密码不正确' : '请输入登录密码' }, 401);
          }
          await clearLoginRate(env, ip);
          rememberSelfOrigin(env, ctx, url.origin);
          return json({ ok: true, via: a.via });
        }
        logEvent(env, 'info', 'login.success', { ip: rateLimitIp(ip) });
        let s;
        try {
          s = await signSession(env, SESSION_TTL, request.headers.get('user-agent') || '');
        } catch (e) {
          logEvent(env, 'error', 'session.register_failed', {
            error: String((e && e.message) || e),
          });
          return json({ error: '登录会话登记失败，请稍后重试' }, 503);
        }
        await clearLoginRate(env, ip);
        rememberSelfOrigin(env, ctx, url.origin);
        return json({ ok: true, exp: s.exp, sid: s.sid }, 200, {
          'Set-Cookie': sessionCookie(s.token, { secure: url.protocol === 'https:' }),
        });
      }

      // 页面加载时用 Cookie 判断是否还登录着；不记录失败次数，避免刷新把用户锁死
      if (path === '/api/session' && method === 'GET') {
        const a = await checkAdmin(request, env);
        if (a.ok) rememberSelfOrigin(env, ctx, url.origin);
        return a.ok ? json({ ok: true, via: a.via }) : json({ ok: false }, 401);
      }

      // 登出：全局吊销水位，所有已签发会话立即失效
      if (path === '/api/logout' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        try {
          await revokeSessions(env);
        } catch (e) {
          logEvent(env, 'error', 'session.logout_failed', {
            error: String((e && e.message) || e).slice(0, 200),
          });
          // 吊销没有真正落盘：不返回成功、也不清 Cookie，操作者可以立即重试
          return json({ error: '注销未完成，请重试' }, 503);
        }
        return json({ ok: true }, 200, {
          'Set-Cookie': sessionCookie('', { secure: url.protocol === 'https:', clear: true }),
        });
      }

      // 会话列表：展示当前所有活跃设备，可单独踢掉某个设备（FUNC-08）
      if (path === '/api/sessions' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        if (!env.KV) return json({ sessions: [], current: '' });
        const current = cookieValue(request, url.protocol === 'https:' ? '__Host-sid' : 'sid');
        let currentSid = '';
        try {
          const d = JSON.parse(_dec.decode(b64urlDecode(String(current).split('.')[0])));
          currentSid = String(d.sid || '');
        } catch { /* 解不出就当不知道当前会话 */ }
        const sessions = [];
        const floor = await sessionFloor(env).catch(() => 0);
        const now = Date.now();
        let cursor;
        try {
          do {
            const r = await env.KV.list({ prefix: 'session:dev:', cursor });
            for (const k of r.keys) {
              const sid = String(k.name).slice('session:dev:'.length);
              // 优先用 list 返回的 metadata，避免逐个 get 的 N+1 串行读；老记录没有 metadata 再回退读值
              let d = k.metadata && typeof k.metadata === 'object' ? k.metadata : null;
              if (!d) {
                const raw = await env.KV.get(k.name).catch(() => null);
                if (!raw) continue;
                try { d = JSON.parse(raw); } catch { continue; }
              }
              // 过滤已过期或早于全局吊销水位的会话
              if (Number(d.exp || 0) <= now || Number(d.iat || 0) < floor) continue;
              sessions.push({ sid, iat: d.iat, exp: d.exp, ua: d.ua || '', current: sid === currentSid });
            }
            cursor = r.list_complete ? null : r.cursor;
          } while (cursor);
        } catch { /* 列表失败返回空 */ }
        sessions.sort((x, y) => (y.current ? 1 : 0) - (x.current ? 1 : 0) || y.iat - x.iat);
        return json({ sessions, current: currentSid });
      }

      // 踢掉指定设备的会话（不影响其它设备）
      if (path === '/api/sessions/revoke' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        const sid = String(body.sid || '').trim();
        if (!sid) return json({ error: '缺少 sid' }, 400);
        if (!/^[0-9a-f]{16}$/.test(sid)) return json({ error: 'sid 格式不正确' }, 400);
        if (env.KV) {
          try {
            await env.KV.delete('session:dev:' + sid);
            invalidateSessionDev(env, sid);
          } catch (e) {
            logEvent(env, 'error', 'session.revoke_failed', {
              sid,
              error: String((e && e.message) || e).slice(0, 200),
            });
            // 删除失败时不能假装已踢掉：返回 5xx，操作者可重试
            return json({ error: '吊销未完成，请重试' }, 503);
          }
        }
        logEvent(env, 'info', 'session.revoke', { sid });
        return json({ ok: true, revoked: sid });
      }

      // 积分统计：只读 KV 里的按日记录，不触发任何平台请求
      if (path === '/api/stats' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        try {
          return json(await buildStats(env, url.searchParams.get('days')));
        } catch (e) {
          logEvent(env, 'error', 'stats.exception', { error: String(e && e.message || e) });
          return json({ error: '服务器内部错误' }, 500);
        }
      }

      // 上游版本核对：接口突然不认请求时，先确认线上跑的是哪一版、用的是哪个客户端版本号
      if (path === '/api/version' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const weak = ['ADMIN_TOKEN', 'CRON_SECRET', 'INTERNAL_SECRET', 'SESSION_SECRET']
          .filter((k) => {
            const v = String(env[k] || '');
            // 登录口令是唯一能直接进控制台的因子，阈值提高到 20
            return v && v.length < (k === 'ADMIN_TOKEN' ? 20 : 12);
          });
        const warnings = [];
        if (weak.length) {
          warnings.push('以下密钥长度不足（ADMIN_TOKEN 建议 ≥20，其余 ≥12），建议换成更长的随机值：' + weak.join('、'));
        }
        const fallback = ['INTERNAL_SECRET', 'SESSION_SECRET'].filter((k) => !String(env[k] || '').trim());
        if (fallback.length) {
          warnings.push('未配置 ' + fallback.join('、') + '：会回退到 ADMIN_TOKEN，一个口令同时承担登录、会话签名与内部调用三种用途');
        }
        if (!(env.LOGIN_LIMITER && typeof env.LOGIN_LIMITER.limit === 'function')) {
          warnings.push('未配置 LOGIN_LIMITER 边缘限流：登录防爆破只依赖最终一致的 KV 计数，跨边缘并发可以多试几次');
        }
        const cronRaw = String(env.CRON_PLATFORMS || '').trim();
        if (!cronRaw) {
          warnings.push('未配置 CRON_PLATFORMS：Qoder 专属 Cron 仍按硬编码 "20 2 * * *" 判断，改了 Cron 表达式会导致所有平台全跑');
        }
        const hasSelfBinding = !!(env.SELF && typeof env.SELF.fetch === 'function');
        if (!hasSelfBinding) {
          warnings.push('未绑定 SELF Service Binding：如果也没在 Dashboard 的 Compatibility flags 里开启 global_fetch_strictly_public，批量签到的分片自请求会被平台拒绝（1042），只能本地处理每平台首批账号。两种设置二选一：加 SELF Service Binding（Variable name=SELF, Service=本 Worker），或添加兼容开关 global_fetch_strictly_public');
        }
        let lastCron = null;
        try {
          const raw = env.KV ? await env.KV.get('system:cron:last') : null;
          if (raw) lastCron = JSON.parse(raw);
        } catch { /* 状态读不到不影响版本接口 */ }
        return json({
          build: BUILD,
          upstream: effectiveVersions(env),
          lastCron,
          keyRotation: {
            currentKey: !!String(env.MASTER_KEY || '').trim(),
            oldKeys: oldMasterKeys(env).length,
          },
          metrics: {
            enabled: !!(env.METRICS && typeof env.METRICS.writeDataPoint === 'function'),
          },
          selfRequest: {
            binding: hasSelfBinding,
          },
          warnings,
          overrides: {
            qoder: ['QODER_CLIENT_VERSION', 'QODER_CLIENT_VERSION_CN', 'QODER_CLIENT_VERSION_INTL'],
            doubao: ['无：账号记录里的旧 clientVersion 已忽略，统一用 UPSTREAM_VERSIONS.doubao'],
            trae: ['无：客户端升级后需要改 UPSTREAM_VERSIONS.trae'],
            minimax: ['MINIMAX_DESKTOP_VERSION'],
          },
          cronPlatforms: {
            configured: !!cronRaw,
            // 回显当前映射，改 Cron 表达式时能立刻看出哪个 Cron 会跑哪些平台
            map: (() => {
              if (!cronRaw) return { '20 2 * * *': ['qoder'] };
              try { return JSON.parse(cronRaw); } catch { return null; }
            })(),
          },
        });
      }

      if (path === '/api/maintenance/rekey' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        // 必须显式确认，避免误触；默认 dryRun，只有 dryRun:false 才真正写回
        if (String(body.confirm || '') !== 'REKEY') {
          return json({ error: '请传 {"confirm":"REKEY"} 确认密钥迁移' }, 400);
        }
        if (masterKeyCandidates(env).length < 2) {
          return json({ error: '未配置 MASTER_KEY_OLD：先把旧密钥填进去，再部署新的 MASTER_KEY' }, 400);
        }
        try {
          const r = await migrateMasterKey(env, { dryRun: body.dryRun !== false });
          if (body.dryRun === false) logEvent(env, 'info', 'rekey.done', { platforms: r.platforms, notify: r.notify });
          return json(r);
        } catch (e) {
          logEvent(env, 'error', 'rekey.exception', { error: String(e && e.message || e) });
          return json({ error: '密钥迁移失败，详见日志' }, 500);
        }
      }

      if (path === '/api/accounts/export' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        if (!backupPassphraseOk(body.passphrase)) {
          return json({ error: '备份口令至少 12 个字符，且要包含两类字符（字母 / 数字 / 符号）' }, 400);
        }
        const accounts = await exportAllAccounts(env);
        const counts = {};
        for (const [k, v] of Object.entries(accounts)) counts[k] = v.length;
        const envelope = await encryptBackup({
          format: 'signin-accounts',
          createdAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
          accounts,
        }, String(body.passphrase), backupIterations(env));
        logEvent(env, 'info', 'accounts.export', { counts });
        return json({ ...envelope, counts });
      }

      if (path === '/api/accounts/import' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        if (!backupPassphraseLenOk(body.passphrase)) {
          return json({ error: '请输入备份口令（1-128 个字符）' }, 400);
        }
        let envelope = body.payload;
        if (typeof envelope === 'string') {
          try { envelope = JSON.parse(envelope); } catch { envelope = null; }
        }
        if (!envelope || typeof envelope !== 'object') {
          return json({ error: '缺少备份内容' }, 400);
        }
        let payload;
        try {
          payload = await decryptBackup(envelope, String(body.passphrase));
        } catch (e) {
          return json({ error: '备份解密失败：' + friendlyError(e) }, 400);
        }
        const result = await importAllAccounts(env, payload.accounts, {
          dryRun: body.dryRun === true,
          offset: Math.max(0, Number(body.offset) || 0),
          limit: Math.max(1, Math.min(Number(body.limit) || IMPORT_BATCH, IMPORT_BATCH)),
        });
        if (body.dryRun !== true) {
          logEvent(env, 'info', 'accounts.import', { offset: result.offset, processed: result.processed, platforms: result.platforms });
        }
        return json({ ok: true, ...result });
      }

      if (path === '/api/accounts/enable' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        if (typeof body.enabled !== 'boolean') {
          return json({ error: '缺少 enabled（true/false）' }, 400);
        }
        const en = await setAllAccountsEnabled(env, ctx, body.enabled);
        logEvent(env, 'info', body.enabled ? 'accounts.enable_all' : 'accounts.disable_all', { platforms: en });
        return json({ ok: true, enabled: body.enabled, platforms: en });
      }

      if (path === '/api/run-all' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        if (!env.KV) return json({ error: '未绑定 KV' }, 500);
        const force = url.searchParams.get('force') === '1';
        // 后台分步任务 + 立即 202：HTTP waitUntil 在 CF 上只有约 30s 墙钟，
        // 单次不可能跑完几十个账号。这里只创建/复用任务并推进第一步（约 20s），
        // 后续由前端轮询 /api/jobs/:id 时继续推进，直到所有账号都有最终结果。
        const jobId = await startRunAllJob(env, { force, source: 'ui' });
        ctx.waitUntil(
          advanceRunAllJob(env, url.origin, jobId, ctx).catch((e) => {
            logError(env, 'runall.step_failed', e, { jobId });
          })
        );
        return json({ accepted: true, jobId }, 202);
      }

      // 分步任务的续跑入口（内部自请求链用；外部 /cron 跑完一步后唤起下一次调用）
      // 每一步在 waitUntil 里跑完后，如果任务还没定稿，会再签一枚内部令牌自请求本入口，
      // 形成「一步一个 invocation」的链条：Cron 触发/外部 /cron 不需要前端轮询也能一直跑到完成。
      if (path.startsWith('/api/jobs/') && path.endsWith('/advance') && method === 'POST') {
        const jobId = String(path.slice('/api/jobs/'.length, -'/advance'.length) || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!jobId) return json({ error: '缺少 jobId' }, 400);
        const a = await guardAdmin(request, env, { allowInternal: true });
        if (!a.ok) return a.res;
        if (!env.KV) return json({ error: '未绑定 KV' }, 500);
        ctx.waitUntil(
          runCronJobChain(env, url.origin, jobId, ctx).catch((e) => {
            logError(env, 'runall.advance_failed', e, { jobId });
          })
        );
        return json({ accepted: true, jobId }, 202);
      }

      if (path.startsWith('/api/jobs/') && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const jobId = String(path.slice('/api/jobs/'.length) || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!jobId) return json({ error: '缺少 jobId' }, 400);
        if (!env.KV) return json({ error: '未绑定 KV' }, 500);
        const raw = await env.KV.get('system:job:' + jobId).catch(() => null);
        if (!raw) return json({ error: '任务不存在或已过期' }, 404);
        let job;
        try {
          job = JSON.parse(raw);
        } catch {
          return json({ error: '任务记录损坏' }, 500);
        }
        // 每次轮询都顺手推进下一小步：任务内部有 KV 租约锁，同一时刻只会有一个步骤在跑，
        // 正在跑的步骤返回前不会重复执行；跑完/出错的任务直接返回快照。
        if (job && job.status === 'running') {
          ctx.waitUntil(
            advanceRunAllJob(env, url.origin, jobId, ctx).catch((e) => {
              logError(env, 'runall.advance_failed', e, { jobId });
            })
          );
        }
        return json(job);
      }

      // 本机脚本：用 WebSocket 抓 user_openid（不需要域名/备案）。
      // 故意不鉴权：脚本里没有任何密钥，AppSecret 由用户在本机运行时输入，
      // 下载这一步跨机器/跨终端都要能直接 curl，加登录反而没法用。
      if (path === '/qq/openid-helper.mjs' && method === 'GET') {
        return new Response(QQ_OPENID_HELPER, {
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
            'X-Content-SHA256': await openidHelperSha256(),
          },
        });
      }

      // 脚本摘要：给用户一个可以自己比对的完整性依据（脚本本身不鉴权）
      if (path === '/qq/openid-helper.mjs.sha256' && method === 'GET') {
        return new Response(await openidHelperSha256(), {
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        });
      }

      // 通知配置：读（脱敏）/ 写
      if (path === '/api/notify' && method === 'GET') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        return json(await notifyConfigForUi(env));
      }

      if (path === '/api/notify' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await readBody(request);
        if (!body) return json({ error: '请求体JSON格式错误' }, 400);
        let prev;
        try {
          prev = await loadNotifyConfigStrict(env);
        } catch (e) {
          // MASTER_KEY 换过之后旧配置解不开：拒绝保存，避免把旧配置覆盖成默认值
          return json({ error: e.message || String(e) }, 409);
        }
        const pick = (next, key, fallback) => {
          const v = String(next?.[key] ?? '').trim();
          return v || String(fallback?.[key] ?? '');
        };
        const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
        const falsy = (v) => v === false || v === 0 || v === '0' || v === 'false';
        const boolIn = (next, key, fallback, def) => {
          // 以前只认 true / 'true'，传 1 会被静默当成 false
          if (next && next[key] !== undefined) return truthy(next[key]) ? true : falsy(next[key]) ? false : def;
          if (fallback && fallback[key] !== undefined) return !!fallback[key];
          return def;
        };
        const enabledIn = (next, fallback) => {
          if (next && next.enabled !== undefined) return next.enabled !== false;
          if (fallback && fallback.enabled !== undefined) return fallback.enabled !== false;
          return true;
        };

        const tIn = body.telegram || {};
        const qIn = body.qq || {};
        const bkIn = body.bark || {};
        const emIn = body.email || {};
        const limPick = (next, key, fallback, n) => pick(next, key, fallback).slice(0, n);

        const barkServer = limPick(bkIn, 'server', prev.bark, 512);
        if (barkServer && !isPublicHttpsUrl(barkServer)) {
          return json({ error: 'Bark 服务器必须是公网 https 地址（不能是 localhost / 内网 IP）' }, 400);
        }
        const emailFrom = limPick(emIn, 'from', prev.email, 256);
        const emailTo = limPick(emIn, 'to', prev.email, 256);
        if (emailFrom && !isEmailAddress(emailFrom)) return json({ error: '发件地址格式不正确' }, 400);
        if (emailTo && !isEmailAddress(emailTo)) return json({ error: '收件地址格式不正确' }, 400);

        const cfg = {
          telegram: {
            enabled: enabledIn(tIn, prev.telegram),
            token: limPick(tIn, 'token', prev.telegram, 512),
            chatId: limPick(tIn, 'chatId', prev.telegram, 128),
            onlyOnFailure: boolIn(tIn, 'onlyOnFailure', prev.telegram, true),
          },
          qq: {
            enabled: enabledIn(qIn, prev.qq),
            appId: limPick(qIn, 'appId', prev.qq, 128),
            secret: limPick(qIn, 'secret', prev.qq, 512),
            openid: limPick(qIn, 'openid', prev.qq, 256),
            // 前端旧版本不传 sandbox：undefined 时保留旧值，避免保存一次就把沙箱关掉
            sandbox: boolIn(qIn.sandbox, !!prev.qq?.sandbox),
            onlyOnFailure: boolIn(qIn, 'onlyOnFailure', prev.qq, true),
          },
          bark: {
            enabled: enabledIn(bkIn, prev.bark),
            server: barkServer,
            key: limPick(bkIn, 'key', prev.bark, 256),
            sound: limPick(bkIn, 'sound', prev.bark, 64),
            group: limPick(bkIn, 'group', prev.bark, 64),
            onlyOnFailure: boolIn(bkIn, 'onlyOnFailure', prev.bark, true),
          },
          email: {
            enabled: enabledIn(emIn, prev.email),
            accountId: limPick(emIn, 'accountId', prev.email, 128),
            apiToken: limPick(emIn, 'apiToken', prev.email, 512),
            from: emailFrom,
            fromName: limPick(emIn, 'fromName', prev.email, 64),
            to: emailTo,
            onlyOnFailure: boolIn(emIn, 'onlyOnFailure', prev.email, true),
          },
        };
        await saveNotifyConfig(env, cfg);

        const ch = await notifyChannels(env);
        return json({ ok: true, channels: Object.keys(ch) });
      }

      // 按当前环境变量发一条示例通知，用来验证配置对不对（不用等定时任务）
      if (path === '/api/notify/test' && method === 'POST') {
        const a = await guardAdmin(request, env);
        if (!a.ok) return a.res;
        const ch = await notifyChannels(env);
        const only = String(new URL(request.url).searchParams.get('channel') || '').trim();
        if (only && !ch[only]) {
          return json({ error: '指定渠道未配置：' + only }, 400);
        }
        if (!Object.keys(ch).length) {
          return json({ error: '还没有配置通知渠道：先在页面里把 Telegram、QQ 机器人、Bark 或邮箱填好' }, 400);
        }
        const demo = {
          at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
          trae: { results: [{ label: '示例账号', state: 'checked', msg: '+50 积分' }] },
          wb: { results: [{ label: '示例主号', state: 'skipped', msg: '今日已完成' }] },
          qoder: { results: [
            { label: '示例号', state: 'checked', msg: '领取成功 +100 credits' },
            { label: '示例失败号', state: 'error', msg: '签到失败 code=9074（示例，用来演示失败账户展示）' },
          ] },
          doubao: { results: [{ label: '示例豆包', state: 'checked', msg: '领取成功 +200 额度' }] },
          mm: { results: [{ label: '示例 MiniMax', state: 'checked', msg: '签到成功，+400 积分（第 1 天）' }] },
        };
        const r = await notifyRun(env, demo, only ? [only] : null);
        return json({ ...r, channels: only ? [only] : Object.keys(ch) });
      }

      // 平台命名空间：/trae/api/* → 模块内的 /api/*
      if (path === '/trae' || path === '/wb' || path === '/qoder' || path === '/doubao' || path === '/mm') {
        return Response.redirect(url.origin + '/', 302);
      }
      // /cron 和「全部签到」走 runAll() 统一通知；手动单平台/单账号签到也在这里
      // 补一条失败通知（同一账号当天只推一次），否则页面里看到「签到失败」不会发 Bark。
      const PLATFORM_FORWARD = PLATFORM_KEYS.map((key) => ['/' + key + '/', PLATFORM_RUNTIME[key][0], PLATFORM_RUNTIME[key][1]]);
      for (const [prefix, mod, envFn] of PLATFORM_FORWARD) {
        if (!path.startsWith(prefix)) continue;
        const subPath = path.slice(prefix.length - 1) || '/';
        // 内部令牌只允许命中单账号/分片批量入口，不暴露给普通管理 API。
        const allowInternal = (subPath === '/api/run-one' || subPath === '/api/run-batch') && method === 'POST';
        const a = await guardAdmin(request, env, { allowInternal });
        if (!a.ok) return a.res;
        // 不再加外层账号锁：模块 run-one 已经在 runSigninLocked 里用账号锁串行化，
        // 外层锁键名不同、互不感知，只会多出 3~4 次 KV 写。
        // 转发时用进程内 Symbol 标记内部调用，不再把 ADMIN_TOKEN 明文塞进请求头。
        const res = await mod.fetch(repath(request, subPath), envFn(env), trustedCtx(ctx));
        const platform = prefix.replace(/^\/|\/$/g, '');
        // 手动签到失败同样要推送；run-batch 是内部分片，由 run-all/cron 汇总，不重复发
        if (method === 'POST' && (subPath === '/api/run' || subPath === '/api/run-one')) {
          try {
            // 先 clone 再交给 waitUntil：返回后原响应体会被消费，晚 clone 会抛异常
            ctx.waitUntil(notifyManualFailure(env, platform, res.clone()).catch(() => {}));
          } catch {
            /* 通知是旁路，clone 失败不影响签到结果 */
          }
        }
        return res;
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      if (e && e.expose && e.status && e.status < 500) return json({ error: e.message }, e.status);
      // 未鉴权请求也能到这里：不要把内部错误原文回显出去，日志里保留完整堆栈
      logError(env, 'request.error', e, { method, path });
      return json({ error: '服务器内部错误' }, 500);
    }
  },

  /** Cloudflare Cron Trigger：按 cron 选择平台，和 /api/run-all、/cron 共用同一套分步任务（每步 ~20s + 自请求续跑） */
  async scheduled(event, env, ctx) {
    const cron = String(event?.cron || '');
    ctx.waitUntil((async () => {
      try {
        if (!env || !env.KV) {
          await runCronJob(env, cron, ctx);
          return;
        }
        // CRON_PLATFORMS 映射：null=全部平台；空数组=这条 Cron 什么都不跑（例如给外部调度预留）
        const keys = cronPlatforms(env, cron);
        if (Array.isArray(keys) && keys.length === 0) {
          logEvent(env, 'info', 'cron.skipped', { cron });
          return;
        }
        const origin = chainOriginFor(env, await resolveSelfOrigin(env));
        if (!origin) logEvent(env, 'warn', 'cron.no_self_origin', { cron });
        const jobId = await startRunAllJob(env, { force: false, source: 'cron', keys, cron });
        if (!jobId) {
          await runCronJob(env, cron, ctx);
          return;
        }
        await runCronJobChain(env, origin, jobId, ctx);
      } catch (e) {
        logError(env, 'cron.scheduled_failed', e, { cron });
        try {
          if (env && env.KV) {
            await env.KV.put('system:cron:last', JSON.stringify({
              at: Date.now(),
              cron,
              ok: false,
              error: String((e && e.message) || e).slice(0, 300),
            }), { expirationTtl: 7 * 86400 });
          }
        } catch { /* 状态写失败不影响 cron 本身 */ }
        recordMetric(env, 'cron', [cron, 'error'], [0]);
      }
    })());
  },
};

/** 子模块只认 request.url 上的 path，这里按前缀改写后转发 */
function repath(request, path) {
  const u = new URL(request.url);
  u.pathname = path || '/';
  return new Request(u.toString(), request);
}

export { repath };
