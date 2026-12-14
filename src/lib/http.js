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
  const raw = await readRawBounded(request, limit);
  if (raw === null) return null;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

/** 流式读取原始请求体：超过 limit 立刻中止并返回 null（验签前先算摘要也走这里） */
async function readRawBounded(request, limit = MAX_BODY_BYTES) {
  try {
    const stream = request.body;
    if (!stream || typeof stream.getReader !== 'function') {
      const raw = await request.text();
      return raw.length > limit ? null : raw;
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
        return null;
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
    return _dec.decode(buf);
  } catch {
    return null;
  }
}

export { MAX_BODY_BYTES, json, readBody, readRawBounded };
