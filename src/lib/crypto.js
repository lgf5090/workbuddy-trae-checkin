/**
 * 哈希与账号记录加密（AES-GCM + AAD v2）
 */
import { _dec, _enc, b64decode, b64encode } from './encoding.js';

/** 稳定的短哈希：页面/静态资源 ETag 用 */
function hashHex(str) {
  let h = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}
/* MASTER_KEY 的 importKey 结果按 key 字符串缓存：每个 isolate 只导入一次，避免每条记录都重复做 */
const _masterKeyCache = new Map();
async function _importMasterKey(masterKeyB64) {
  const cached = _masterKeyCache.get(masterKeyB64);
  if (cached) return cached;
  if (!masterKeyB64) throw new Error('缺少 MASTER_KEY');
  let master;
  try {
    master = b64decode(masterKeyB64.trim());
  } catch {
    throw new Error('MASTER_KEY 不是合法 base64');
  }
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节（base64 后 44 字符）');
  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  if (_masterKeyCache.size > 8) _masterKeyCache.clear();
  _masterKeyCache.set(masterKeyB64, base);
  return base;
}

async function _deriveKey(masterKeyB64, infoStr, salt) {
  const base = await _importMasterKey(masterKeyB64);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: _enc.encode(infoStr) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function _sealRecord(masterKeyB64, infoStr, obj, aad) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await _deriveKey(masterKeyB64, infoStr, salt);
  const algo = { name: 'AES-GCM', iv };
  // v2：把记录所在的 KV key 作为 AAD 绑进密文，防止有 KV 写权限的人在账号之间互换密文
  if (aad) algo.additionalData = _enc.encode(String(aad));
  const ct = await crypto.subtle.encrypt(algo, key, _enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: aad ? 2 : 1, s: b64encode(salt), i: b64encode(iv), d: b64encode(ct) });
}

async function _openRecord(masterKeyB64, infoStr, text, aad) {
  const box = JSON.parse(text);
  if (box.v !== 1 && box.v !== 2) throw new Error('不认识的记录版本');
  if (box.v === 2 && !aad) throw new Error('这条记录需要 AAD 才能解密');
  const algo = { name: 'AES-GCM', iv: b64decode(box.i) };
  if (box.v === 2) algo.additionalData = _enc.encode(String(aad));
  const key = await _deriveKey(masterKeyB64, infoStr, b64decode(box.s));
  const pt = await crypto.subtle.decrypt(algo, key, b64decode(box.d));
  return JSON.parse(_dec.decode(pt));
}

/** 历史密钥：MASTER_KEY_OLD，可用逗号/空白/分号分隔多个；只用于解密，不再用于新写入 */
function oldMasterKeys(env) {
  const raw = String((env && (env.MASTER_KEY_OLD || env.MASTER_KEYS_OLD)) || '');
  return raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

/** 当前密钥 + 历史密钥。第一个永远是当前密钥（加密只用它） */
function masterKeyCandidates(env) {
  const current = String((env && env.MASTER_KEY) || '').trim();
  return [...new Set([current, ...oldMasterKeys(env)].filter(Boolean))];
}

/** 依次尝试候选密钥解密；返回命中的密钥，迁移工具据此判断是否需要重写 */
async function _openRecordWithKeys(keys, infoStr, text, aad) {
  let lastErr;
  for (const key of keys) {
    if (!key) continue;
    try {
      return { obj: await _openRecord(key, infoStr, text, aad), key };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('缺少可用的 MASTER_KEY');
}


const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = (() => {
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  return k;
})();

function md5Hex(input) {
  const bytes = typeof input === 'string' ? _enc.encode(input) : new Uint8Array(input);
  const len = bytes.length;
  const totalLen = (((len + 8) >> 6) + 1) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  const bits = len * 8;
  dv.setUint32(totalLen - 8, bits >>> 0, true);
  dv.setUint32(totalLen - 4, Math.floor(bits / 0x100000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const s = MD5_S[i];
      B = (B + (((F << s) | (F >>> (32 - s))) >>> 0)) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  let hex = '';
  for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, '0');
  return hex;
}

export { _deriveKey, _importMasterKey, _masterKeyCache, _openRecord, _openRecordWithKeys, _sealRecord, hashHex, masterKeyCandidates, oldMasterKeys, md5Hex };
