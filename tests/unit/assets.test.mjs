import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../worker.js';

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

test('页面 CSS 已清理永不命中的 .list table button[data-del] 选择器', () => {
  const a = __test.pageAssets();
  // 删除按钮只出现在 table 之外的 brokenBanner，.list table 后代选择器永远命不中
  assert.equal(a.css.includes('.list table button[data-del]'), false);
  assert.match(a.js, /class="re" type="button" data-del=/);
});

test('退出登录与踢设备确认文案注明其它边缘节点约 15 秒同步窗口', () => {
  const a = __test.pageAssets();
  const hits = a.js.match(/其它边缘节点最多约 15 秒完成同步/g) || [];
  assert.ok(hits.length >= 2, '退出登录与踢设备两处确认文案都应提示同步窗口');
});
