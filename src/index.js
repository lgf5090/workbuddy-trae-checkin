/**
 * Worker 入口
 */
import { rateLimitIp, revokeSessions, safeEqual, signSession, verifySession } from './core/auth.js';
import { clipNotifyText, isEmailAddress, isPublicHttpsUrl, nvOpen, nvOpenDetailed, nvSeal, summarizeResult, tally } from './core/notify.js';
import { makePlatformKit, writeStatAllDay } from './core/platform-kit.js';
import { normalizeSelfOrigin, readSelfOriginValue } from './core/self-origin.js';
import { mergeFailStreak, mergeStatState } from './core/state.js';
import { _openRecord, _openRecordWithKeys, _sealRecord, hashHex, masterKeyCandidates, md5Hex, oldMasterKeys } from './lib/crypto.js';
import { b64decode, b64encode } from './lib/encoding.js';
import { readRawBounded } from './lib/http.js';
import { isRuntimeLimitError, logEvent, recordMetric, redactNotifyError, sanitizeInspect } from './lib/log.js';
import { jwtExp, runBatchSize, runBatchTimeoutMs, runBudgetMs, runLockTtlMs, runPool, withKvLock } from './lib/runtime.js';
import { Qoder } from './platforms/qoder.js';
import { normalizeQrImage } from './platforms/doubao.js';
import { Trae } from './platforms/trae.js';
import { backupPassphraseOk, decryptBackup, encryptBackup, exportAllAccounts, importAllAccounts } from './shell/backup.js';
import { cronPlatforms } from './shell/cron.js';
import { mergeJobRow, normalizeJobKeys, runJobStepBudgetMs } from './shell/jobs.js';
import { buildStats } from './shell/stats.js';
import { pageAssets } from './ui/page.js';

import handler from './shell/routes.js';

export default handler;

/* 仅给 node:test 用的内部函数出口；Cloudflare 运行时不会用到，不含任何密钥 */
export const __test = {
  b64encode,
  b64decode,
  jwtExp,
  safeEqual,
  isPublicHttpsUrl,
  isEmailAddress,
  clipNotifyText,
  tally,
  summarizeResult,
  buildStats,
  md5Hex,
  _sealRecord,
  _openRecord,
  signSession,
  verifySession,
  revokeSessions,
  hashHex,
  sanitizeInspect,
  isRuntimeLimitError,
  logEvent,
  recordMetric,
  runBudgetMs,
  runLockTtlMs,
  runBatchSize,
  runBatchTimeoutMs,
  runJobStepBudgetMs,
  normalizeJobKeys,
  mergeJobRow,
  mergeFailStreak,
  mergeStatState,
  redactNotifyError,
  rateLimitIp,
  readRawBounded,
  normalizeSelfOrigin,
  readSelfOriginValue,
  nvSeal,
  nvOpen,
  nvOpenDetailed,
  masterKeyCandidates,
  oldMasterKeys,
  _openRecordWithKeys,
  encryptBackup,
  decryptBackup,
  exportAllAccounts,
  importAllAccounts,
  backupPassphraseOk,
  pageAssets,
  runPool,
  withKvLock,
  cronPlatforms,
  makePlatformKit,
  writeStatAllDay,
  normalizeQrImage,
  // 性能缓存测试钩子（只暴露无密钥的内部函数）
  traeImportPrivateKey: Trae.__test.importPrivateKey,
  qoderMachineIdentityFor: Qoder.__test.machineIdentityFor,
};
