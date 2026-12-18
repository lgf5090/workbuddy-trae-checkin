import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { __test } from '../../src/index.js';

test('md5Hex：纯 JS MD5 与 Node crypto 一致，支持 UTF-8', () => {
  for (const text of ['', 'abc', 'hello world', '{}', '中文测试', 'a'.repeat(100)]) {
    const expected = crypto.createHash('md5').update(text).digest('hex');
    assert.equal(__test.md5Hex(text), expected, text);
  }
});
