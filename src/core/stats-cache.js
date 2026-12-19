/**
 * 统计缓存：按 KV 命名空间隔离（WeakMap），避免不同环境相互影响
 */
const _statsCaches = new WeakMap();
function statsCacheOf(env) {
  const key = env && env.KV;
  if (!key) return null;
  let c = _statsCaches.get(key);
  if (!c) {
    c = new Map();
    _statsCaches.set(key, c);
  }
  return c;
}
function invalidateStatsCache(env) {
  const c = statsCacheOf(env);
  if (c) c.clear();
}

export { statsCacheOf, invalidateStatsCache };
