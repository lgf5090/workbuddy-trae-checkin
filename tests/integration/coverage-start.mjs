import inspector from 'node:inspector';

/**
 * 覆盖率采集只在 WORKERD_COVERAGE_DIR 存在时由 coverage-entry.mjs 调用。
 *
 * 为什么不用外部 inspectorPort + Profiler.startPreciseCoverage：
 * workerd 会自行应答 Profiler.enable 而不转发给 V8，外部 CDP 调
 * Profiler.startPreciseCoverage 会报 "Profiler is not enabled"。
 * workerd 在 nodejs_compat + enable_nodejs_inspector_local_dev +
 * enable_nodejs_inspector_module 下提供真实的 isolate 内 node:inspector，
 * 这里通过它的 CDP Session 启动/导出 V8 精确覆盖率（callCount + detailed）。
 * 注意：必须先 startCoverage() 再动态 import worker.js，否则 worker.js 模块顶层
 * （五个平台的 IIFE 初始化等）会在覆盖率启动前执行，V8 不会记录这些函数。
 */
const session = new inspector.Session();
session.connect();
const post = (method, params = {}) =>
  new Promise((resolve, reject) => {
    session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)));
  });

let started = false;
export async function startCoverage() {
  if (started) return;
  await post('Profiler.enable');
  await post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  started = true;
}

export async function dumpCoverage() {
  const res = await post('Profiler.takePreciseCoverage');
  return (res && res.result) || [];
}