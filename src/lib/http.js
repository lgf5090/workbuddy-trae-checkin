/**
 * 通用响应与请求体读取
 */
import { _dec } from './encoding.js';

function json(data, status = 200, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      ...(extraHeaders || {}),
    },
  });
}

const MAX_BODY_BYTES = 1024 * 1024;

async function readBody(request, limit = MAX_BODY_BYTES) {
  const detail = await _readRawBounded(request, limit);
  if (detail.tooLarge) {
    const err = new Error('请求体过大（上限 ' + Math.max(1, Math.ceil(limit / 1024)) + 'KB）');
    err.status = 413;
    err.expose = true;
    throw err;
  }
  if (!detail.ok) return null;
  const raw = detail.text;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

/** 流式读取原始请求体：超过 limit 立刻中止并返回 null（验签前先算摘要也走这里） */
async function readRawBounded(request, limit = MAX_BODY_BYTES) {
  const r = await _readRawBounded(request, limit);
  return r.ok ? r.text : null;
}


async function _readRawBounded(request, limit = MAX_BODY_BYTES) {
  try {
    const stream = request.body;
    if (!stream || typeof stream.getReader !== 'function') {
      const raw = await request.text();
      if (raw.length > limit) return { ok: false, tooLarge: true };
      return { ok: true, text: raw };
    }
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
    return { ok: true, text: _dec.decode(buf) };
  } catch {
    return { ok: false };
  }
}

export { MAX_BODY_BYTES, json, readBody, readRawBounded };
