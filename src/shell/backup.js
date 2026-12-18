/**
 * 账号备份导出 / 导入
 */
import { _openRecordWithKeys, masterKeyCandidates } from '../lib/crypto.js';
import { _dec, _enc, b64decode, b64encode } from '../lib/encoding.js';
import { runPool } from '../lib/runtime.js';
import { kvFor, platformModules } from './env.js';
import { REKEY_PLATFORMS } from './rekey.js';

/* ------------------------------------------------------------------ */
/* 账号备份导出 / 导入                                                  */
/*                                                                     */
/* 导出包含完整账号凭据，因此用操作者输入的备份口令加密：PBKDF2-SHA256   */
/* 派生密钥 + AES-GCM；导入到任何部署只要口令正确即可，不依赖 MASTER_KEY。*/
/* ------------------------------------------------------------------ */

const BACKUP_FORMAT = 'signin-backup-v1';
const BACKUP_KDF_ITERATIONS = 60000;
const BACKUP_KDF_MIN_ITERATIONS = 10000;
const BACKUP_KDF_MAX_ITERATIONS = 100000;

/**
 * 导出用的迭代次数。默认 6 万：免费版每次调用只有 10ms CPU，PBKDF2 再高就会直接
 * 1102，备份功能反而不可用；付费版可以用 BACKUP_KDF_ITERATIONS 调到平台上限。
 */
function backupIterations(env) {
  const n = Number(env && env.BACKUP_KDF_ITERATIONS);
  if (!Number.isFinite(n)) return BACKUP_KDF_ITERATIONS;
  return Math.min(BACKUP_KDF_MAX_ITERATIONS, Math.max(BACKUP_KDF_MIN_ITERATIONS, Math.floor(n)));
}

/** 导出时的口令强度：至少 12 位且包含两类字符 */
function backupPassphraseOk(pass) {
  if (typeof pass !== 'string' || pass.length < 12 || pass.length > 128) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(pass)).length;
  return classes >= 2;
}

/** 导入只做长度兜底：历史备份可能是 8 位口令，不能用新规则拒掉 */
function backupPassphraseLenOk(pass) {
  return typeof pass === 'string' && pass.length >= 1 && pass.length <= 128;
}

async function backupKey(passphrase, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', _enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptBackup(payload, passphrase, iterations = BACKUP_KDF_ITERATIONS) {
  const iters = Math.min(
    BACKUP_KDF_MAX_ITERATIONS,
    Math.max(BACKUP_KDF_MIN_ITERATIONS, Math.floor(Number(iterations) || BACKUP_KDF_ITERATIONS)),
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await backupKey(passphrase, salt, iters);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: _enc.encode(BACKUP_FORMAT) },
    key,
    _enc.encode(JSON.stringify(payload))
  );
  return {
    format: BACKUP_FORMAT,
    kdf: { iterations: iters, salt: b64encode(salt) },
    iv: b64encode(iv),
    data: b64encode(ct),
  };
}

async function decryptBackup(envelope, passphrase) {
  if (!envelope || envelope.format !== BACKUP_FORMAT) throw new Error('备份格式不正确');
  const iterations = Number(envelope.kdf && envelope.kdf.iterations);
  // 上限必须和导出端一致：导入请求里的 iterations 是攻击者可控的，放到 100 万次
  // 等于给已登录会话一个「一次请求打满 CPU」的开关。
  if (!Number.isFinite(iterations) || iterations < BACKUP_KDF_MIN_ITERATIONS || iterations > BACKUP_KDF_MAX_ITERATIONS) {
    throw new Error('备份 KDF 参数不正确');
  }
  const key = await backupKey(passphrase, b64decode(envelope.kdf.salt), iterations);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(envelope.iv), additionalData: _enc.encode(BACKUP_FORMAT) },
    key,
    b64decode(envelope.data)
  );
  const payload = JSON.parse(_dec.decode(pt));
  if (!payload || typeof payload !== 'object' || !payload.accounts || typeof payload.accounts !== 'object') {
    throw new Error('备份内容不正确');
  }
  return payload;
}

/** 导出四个平台的全部账号（用当前/历史 MASTER_KEY 解密，坏记录跳过） */
async function exportAllAccounts(env) {
  const keys = masterKeyCandidates(env);
  const accounts = {};
  for (const [platform, prefix, info] of REKEY_PLATFORMS) {
    const kv = kvFor(env, prefix);
    const ids = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'acct:', cursor });
      for (const k of page.keys) {
        const id = String(k.name || '').slice('acct:'.length);
        if (id) ids.push(id);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    const rows = [];
    // 并发读取+解密（账号多时明显缩短耗时）；坏记录跳过，不影响整包
    await runPool(ids, 8, async (id) => {
      const raw = await kv.get('acct:' + id).catch(() => null);
      if (!raw) return;
      try {
        const opened = await _openRecordWithKeys(keys, info, raw, 'acct:' + id);
        rows.push({ ...opened.obj, id });
      } catch {
        /* 解不开的坏记录不导出，避免整包失败 */
      }
    });
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    accounts[platform] = rows;
  }
  return accounts;
}

/** 导入账号：按 id 覆盖写入当前 MASTER_KEY，并清掉删除 tombstone；metadata 由列表渐进重建 */
/** 单次导入最多处理多少条：一次调用里解密 + 重新加密太多条会吃掉 10ms CPU 预算 */
const IMPORT_BATCH = 20;

/**
 * 导入账号。
 * - 走各平台 kit 的 putAccount：metadata 与去重索引一起写，导入后第一次打开列表
 *   就不用再全量解密；也不会复活 tombstone 标记为已删除的账号。
 * - 分批：一次调用只处理 limit 条，返回 next 游标由前端循环调用，
 *   避免单次调用超过 KV 操作数上限或触发 1102。
 * - dryRun：只读预览「将新增 / 覆盖 / 跳过」，不写任何数据。
 */
async function importAllAccounts(env, accounts, { dryRun = false, offset = 0, limit = IMPORT_BATCH } = {}) {
  if (!env.KV) throw new Error('未绑定 KV');
  if (!String(env.MASTER_KEY || '').trim()) throw new Error('缺少 MASTER_KEY');
  const mods = new Map(platformModules(env).map(([k, mod, e]) => [k, { mod, e }]));
  const flat = [];
  for (const [platform] of REKEY_PLATFORMS) {
    const rows = Array.isArray(accounts && accounts[platform]) ? accounts[platform] : [];
    for (const raw of rows) flat.push({ platform, raw });
  }
  const total = flat.length;
  const from = Math.max(0, Math.floor(Number(offset) || 0));
  const slice = flat.slice(from, from + Math.max(1, Math.floor(Number(limit) || IMPORT_BATCH)));
  const out = {
    dryRun,
    total,
    offset: from,
    processed: slice.length,
    next: from + slice.length < total ? from + slice.length : null,
    platforms: {},
  };
  const bucket = (p) => (out.platforms[p] = out.platforms[p] || {
    imported: 0, created: 0, overwritten: 0, skipped: 0, failed: 0,
  });
  for (const { platform, raw } of slice) {
    const st = bucket(platform);
    if (!raw || typeof raw !== 'object') { st.failed++; continue; }
    const id = String(raw.id || '').trim().slice(0, 80);
    if (!id) { st.failed++; continue; }
    const obj = { ...raw, id, enabled: raw.enabled !== false };
    const m = mods.get(platform);
    const prefix = (REKEY_PLATFORMS.find(([p]) => p === platform) || [])[1];
    if (!m || !prefix || typeof m.mod.importAccount !== 'function') { st.failed++; continue; }
    try {
      if (dryRun) {
        const kv = kvFor(env, prefix);
        const [exists, deleted] = await Promise.all([
          kv.get('acct:' + id).catch(() => null),
          kv.get('deleted:' + id).catch(() => null),
        ]);
        if (deleted) st.skipped++;
        else if (exists) st.overwritten++;
        else st.created++;
        continue;
      }
      const ok = await m.mod.importAccount(m.e, obj);
      if (ok) st.imported++; else st.skipped++;
    } catch {
      st.failed++;
    }
  }
  return out;
}

export { BACKUP_FORMAT, BACKUP_KDF_ITERATIONS, BACKUP_KDF_MAX_ITERATIONS, BACKUP_KDF_MIN_ITERATIONS, IMPORT_BATCH, backupIterations, backupKey, backupPassphraseLenOk, backupPassphraseOk, decryptBackup, encryptBackup, exportAllAccounts, importAllAccounts };
