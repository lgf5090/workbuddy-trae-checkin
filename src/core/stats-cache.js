/**
 * 统计结果缓存
 */

/** 统计结果缓存 2 分钟：签到后统计页会被反复打开，不必每次都重读几百个 KV 键。 */
let cache = { at: 0, key: '', value: null };

/** recordStats 写入时清掉缓存，保证签到后第一次请求拿到最新数据。 */
export function invalidateStatsCache() {
  cache = { at: 0, key: '', value: null };
}

export function getStatsCache() {
  return cache;
}

export function setStatsCache(next) {
  cache = next;
}
