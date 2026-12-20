import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';
import { MASTER, b64urlJson } from './helpers.mjs';

test('jwtExp 兼容秒/毫秒/TokenExpireAt/非法值', () => {
  const sec = 1700000000;
  assert.equal(__test.jwtExp('a.' + b64urlJson({ exp: sec }) + '.c'), sec);
  assert.equal(__test.jwtExp('a.' + b64urlJson({ exp: sec * 1000 }) + '.c'), sec);
  assert.equal(__test.jwtExp('a.' + b64urlJson({ TokenExpireAt: sec }) + '.c'), sec);
  assert.equal(__test.jwtExp('not-a-jwt'), 0);
});

test('AAD v2 加密：绑定 key，换 key 解不开，v1 兼容', async () => {
  const obj = { id: 'a1', label: '甲', refreshToken: 'secret' };
  const sealed = await __test._sealRecord(MASTER, 'trae-signin/v1/account', obj, 'acct:a1');
  assert.match(sealed, /"v":2/);
  const opened = await __test._openRecord(MASTER, 'trae-signin/v1/account', sealed, 'acct:a1');
  assert.deepEqual(opened, obj);
  await assert.rejects(() => __test._openRecord(MASTER, 'trae-signin/v1/account', sealed, 'acct:a2'));

  const v1 = await __test._sealRecord(MASTER, 'trae-signin/v1/account', obj);
  assert.match(v1, /"v":1/);
  assert.deepEqual(await __test._openRecord(MASTER, 'trae-signin/v1/account', v1), obj);
});

test('hashHex 稳定且能区分内容', () => {
  assert.equal(__test.hashHex('abc'), __test.hashHex('abc'));
  assert.notEqual(__test.hashHex('abc'), __test.hashHex('abd'));
});

test('b64encode 分块实现与标准 Base64 一致并可逆（含 8KB 边界与非 3 倍数长度）', () => {
  const bytes = new Uint8Array(8192 * 2 + 7);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 255;
  assert.equal(__test.b64encode(bytes), Buffer.from(bytes).toString('base64'));
  assert.deepEqual(Array.from(__test.b64decode(__test.b64encode(bytes))), Array.from(bytes));
  assert.equal(__test.b64encode(new Uint8Array(0)), '');
  assert.equal(__test.b64encode(new TextEncoder().encode('hello')), Buffer.from('hello').toString('base64'));
  // 512KB 二维码上限路径：不抛 RangeError（apply 参数过多）且结果正确
  const big = new Uint8Array(512 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i & 255;
  assert.equal(__test.b64encode(big), Buffer.from(big).toString('base64'));
});
