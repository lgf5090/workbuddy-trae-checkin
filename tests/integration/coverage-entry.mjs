import { startCoverage, dumpCoverage } from './coverage-start.mjs';

/**
 * 仅在 WORKERD_COVERAGE_DIR 设置时由 helpers.mjs 使用的入口：
 * - 先启动 V8 精确覆盖率，再动态 import worker.js，确保模块顶层初始化也被记录
 * - HTTP 请求原样交给 worker.fetch；/__workerd_coverage__ 只由测试夹具读取覆盖率
 * - scheduled 入口同样透传，保证 Cron 相关集成用例在覆盖率模式下行为一致
 */
await startCoverage();
const worker = (await import('../../worker.js')).default;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__workerd_coverage__' && url.hostname === 'worker.test') {
      const result = await dumpCoverage();
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return worker.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    if (typeof worker.scheduled === 'function') return worker.scheduled(controller, env, ctx);
    return undefined;
  },
};