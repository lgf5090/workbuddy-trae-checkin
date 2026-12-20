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
