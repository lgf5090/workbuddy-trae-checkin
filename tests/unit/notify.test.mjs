import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';

test('isEmailAddress 只接受单个规范邮箱地址', () => {
  assert.equal(__test.isEmailAddress('a@example.com'), true);
  assert.equal(__test.isEmailAddress('a.b+tag@example.co.uk'), true);
  assert.equal(__test.isEmailAddress('a@example'), false);
  assert.equal(__test.isEmailAddress('a@example.com, b@example.com'), false);
  assert.equal(__test.isEmailAddress('a\r\nBcc: x@example.com'), false);
  assert.equal(__test.isEmailAddress(''), false);
});

test('clipNotifyText 按渠道上限截断并保留提示', () => {
  const text = 'x'.repeat(5000);
  const clipped = __test.clipNotifyText(text, 1500);
  assert.equal(clipped.length <= 1500, true);
  assert.match(clipped, /已截断/);
  assert.equal(__test.clipNotifyText('short', 1500), 'short');
});
