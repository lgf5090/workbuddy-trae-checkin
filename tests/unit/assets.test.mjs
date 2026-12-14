import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';

test('pageAssets 把 style/script 拆成 /app.css 和 /app.js', () => {
  const a = __test.pageAssets();
  assert.equal(a.html.includes('<style>'), false);
  assert.equal(a.html.includes('<script>'), false);
  assert.match(a.html, /\/app\.css\?v=/);
  assert.match(a.html, /\/app\.js\?v=/);
  assert.equal(a.css.length > 100, true);
  assert.equal(a.js.length > 100, true);
  assert.match(a.html, /签到控制台/);
});

test('pageAssets 的页面 JS 语法有效', () => {
  const a = __test.pageAssets();
  assert.doesNotThrow(() => new Function(a.js));
});

test('pageAssets 的 HTML id 唯一且没有内联事件属性', () => {
  const a = __test.pageAssets();
  const ids = [...a.html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(/\son[a-z]+\s*=/i.test(a.html), false);
});
