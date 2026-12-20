import { ESLint } from 'eslint';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { __test } from '../src/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, '.wrangler');
fs.mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, 'page-lint.js');
const js = __test.pageAssets().js;

// 模板字符串里的反斜杠转义很容易变成真实控制字符（例如注释中的反斜杠+r 会变成回车并截断注释）。
// TAB(0x09) 与 LF(0x0A) 是正常空白，其余 C0 控制字符以及 U+2028/U+2029 都不应出现在生成的页面 JS 里。
const BAD_CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u2028\u2029]/;
const bad = BAD_CTRL.exec(js);
if (bad) {
  const at = bad.index;
  const around = JSON.stringify(js.slice(Math.max(0, at - 40), at + 40));
  console.error('页面 JS 含非法控制字符 U+' + bad[0].charCodeAt(0).toString(16).padStart(4, '0') + '（偏移 ' + at + '）：' + around);
  process.exit(1);
}

fs.writeFileSync(target, js);

let results;
let formatter;
try {
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: path.join(root, 'eslint.page.config.mjs'),
  });
  results = await eslint.lintFiles([target]);
  formatter = await eslint.loadFormatter('stylish');
} finally {
  fs.rmSync(target, { force: true });
}
const text = formatter.format(results);
if (text.trim()) console.log(text);
const errors = results.reduce((n, r) => n + r.errorCount, 0);
if (errors) {
  console.error('页面 JS ESLint 失败：' + errors + ' error(s)');
  process.exit(1);
}
console.log('页面 JS ESLint 通过（' + js.length + ' 字符）');
