/**
 * 签到状态口径与并发合并规则
 */

const STAT_TTL = 300 * 86400;
const FAIL_STATES = new Set(['error', 'token_dead']);
const OK_STATES = new Set(['checked', 'already']);
/* 统计里算「这天签到了」的状态：和外壳 STAT_OK 保持一致 */
const STAT_OK_STATES = new Set(['checked', 'already', 'skipped']);

/**
 * 同一天多轮运行时的状态优先级：签到成功不能被后续的失败/限流盖掉，
 * 否则「已签日」会因为补跑时的一次网络错误降级成失败日。
 */
const STAT_STATE_RANK = {
  checked: 5, already: 4, skipped: 4,
  available: 3, wait: 3, pending: 3, confirming: 3, blocked: 3,
  rate: 2, cooldown: 2,
  error: 1, token_dead: 1, inactive: 0,
};
function mergeStatState(prev, next) {
  const a = String(prev || '');
  const b = String(next || '');
  if (!a) return b;
  if (!b) return a;
  const ra = STAT_STATE_RANK[a] ?? 0;
  const rb = STAT_STATE_RANK[b] ?? 0;
  return rb >= ra ? b : a;
}

/**
 * 合并失败计数与本次状态补丁。
 * 调用方可能持有旧快照，补丁必须在「重读最新记录」之后应用，否则异常分支的
 * lastState/lastMsg/lastRun 会被最新记录覆盖掉。
 */
function mergeFailStreak(target, state, patch) {
  if (patch && typeof patch === 'object') Object.assign(target, patch);
  const was = Number(target.failStreak) || 0;
  const next = FAIL_STATES.has(state) ? was + 1 : OK_STATES.has(state) ? 0 : was;
  target.failStreak = next;
  return { was, next };
}
const STATE_SUCCESS = new Set(['checked']);
const STATE_DONE = new Set(['already', 'skipped']);
const STATE_FAIL = new Set(['error', 'token_dead']);

export { FAIL_STATES, OK_STATES, STATE_DONE, STATE_FAIL, STATE_SUCCESS, STAT_OK_STATES, STAT_STATE_RANK, STAT_TTL, mergeFailStreak, mergeStatState };
