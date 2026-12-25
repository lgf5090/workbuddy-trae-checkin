// 在 workerd 内用 node:inspector 采集 V8 精确覆盖率，并合并全部集成测试 harness 的结果。
// 用法：
//   node scripts/coverage-workerd.mjs            # 跑全量集成测试 + 聚合报告
//   node scripts/coverage-workerd.mjs --raw DIR  # 只聚合已采集的 cov-*.json
// 采集模式的环境开关由 tests/integration/helpers.mjs 读取：WORKERD_COVERAGE_DIR。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const espree = require('espree');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerFile = path.join(root, 'worker.js');

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const rawArg = argValue('--raw', '');
const rawDir = path.resolve(root, rawArg || path.join('.coverage', 'workerd'));
const outDir = path.resolve(root, argValue('--out', path.join('.coverage', 'workerd-report')));

let testExit = 0;
if (!rawArg) {
  fs.rmSync(rawDir, { recursive: true, force: true });
  fs.mkdirSync(rawDir, { recursive: true });
  const testDir = path.join(root, 'tests', 'integration');
  const files = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join('tests', 'integration', f));
  console.log(`[coverage] 运行 ${files.length} 个集成测试文件（workerd 内采集 V8 精确覆盖率）...`);
  const res = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', '--test-timeout=180000', ...files],
    {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, WORKERD_COVERAGE_DIR: rawDir },
    },
  );
  testExit = res.status ?? 1;
  if (testExit !== 0) console.error(`[coverage] 集成测试退出码 ${testExit}，仍会聚合已落盘的覆盖率`);
}

const source = fs.readFileSync(workerFile, 'utf8');
const sourceLength = source.length;
const ast = espree.parse(source, {
  ecmaVersion: 'latest',
  sourceType: 'module',
  range: true,
  loc: true,
  tokens: true,
  comment: true,
});

// ---------- 静态分析：枚举全部函数、定位内嵌静态资源常量 ----------
const astFunctions = [];
(function walk(node, parent) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, parent);
    return;
  }
  if (typeof node.type !== 'string') return;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    let name = node.id && node.id.name ? node.id.name : '';
    if (!name && parent) {
      if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) name = parent.id.name;
      else if (parent.type === 'MethodDefinition' && parent.key && parent.key.name) name = parent.key.name;
      else if (parent.type === 'Property' && parent.key && parent.key.name) name = parent.key.name;
      else if (parent.type === 'AssignmentExpression' && parent.left && parent.left.name) name = parent.left.name;
    }
    astFunctions.push({
      index: astFunctions.length,
      type: node.type,
      name,
      start: node.range[0],
      end: node.range[1],
      line: node.loc.start.line,
      endLine: node.loc.end.line,
    });
  }
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
    walk(node[key], node);
  }
})(ast, null);

const staticAssets = [];
for (const st of ast.body) {
  if (st.type !== 'VariableDeclaration') continue;
  for (const decl of st.declarations) {
    if (
      decl.id &&
      ['PAGE_CSS', 'PAGE_JS', 'PAGE_HTML'].includes(decl.id.name) &&
      decl.loc.start.line < decl.loc.end.line
    ) {
      staticAssets.push({
        name: decl.id.name,
        startLine: decl.loc.start.line,
        endLine: decl.loc.end.line,
        lines: decl.loc.end.line - decl.loc.start.line + 1,
      });
    }
  }
}
const isStaticLine = (line) => staticAssets.some((a) => line >= a.startLine && line <= a.endLine);
const staticLineCount = staticAssets.reduce((n, a) => n + a.lines, 0);

// ---------- 读取原始 V8 覆盖率 dump ----------
const allFiles = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter((f) => /^cov-.*\.json$/.test(f)) : [];
const dumpFiles = [];
const zeroSets = [];
const coveredFunctions = new Set();
let skipped = 0;
const astStarts = astFunctions.map((f) => f.start);

function nearestAstFunction(v8Start) {
  let lo = 0;
  let hi = astStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (astStarts[mid] < v8Start) lo = mid + 1;
    else hi = mid;
  }
  let best = -1;
  let bestDist = Infinity;
  for (const i of [lo - 1, lo, lo + 1]) {
    if (i < 0 || i >= astStarts.length) continue;
    const dist = Math.abs(astStarts[i] - v8Start);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return bestDist <= 32 ? best : -1;
}

for (const file of allFiles) {
  let arr;
  try {
    arr = JSON.parse(fs.readFileSync(path.join(rawDir, file), 'utf8'));
  } catch {
    skipped++;
    continue;
  }
  if (!Array.isArray(arr)) {
    skipped++;
    continue;
  }
  const script = arr.find((s) => typeof s.url === 'string' && /\/worker\.js$/.test(s.url));
  if (!script) {
    skipped++;
    continue;
  }
  dumpFiles.push(file);

  const zeroRanges = [];
  const compiledAst = new Set();
  for (const fn of script.functions || []) {
    const ranges = fn.ranges || [];
    if (!ranges.length) continue;
    const outer = ranges[0];
    const isRoot = outer.startOffset === 0 && outer.endOffset >= sourceLength * 0.9;
    for (const r of ranges) {
      if (r.count === 0 && r.endOffset > r.startOffset) {
        zeroRanges.push([Math.max(0, r.startOffset), Math.min(sourceLength, r.endOffset)]);
      }
    }
    if (isRoot) continue;
    const idx = nearestAstFunction(outer.startOffset);
    if (idx !== -1) {
      compiledAst.add(idx);
      if (outer.count > 0) coveredFunctions.add(idx);
    }
  }
  // 从未被 V8 编译过的函数（惰性编译未触发）在 V8 精确覆盖率里不会出现计数 0 区间，
  // 这里用 AST 函数范围兜底标记为未覆盖，避免把未执行函数误算成已覆盖。
  for (const fn of astFunctions) {
    if (!compiledAst.has(fn.index)) zeroRanges.push([fn.start, fn.end]);
  }
  zeroRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [s, e] of zeroRanges) {
    if (!merged.length || s > merged[merged.length - 1][1]) merged.push([s, e]);
    else if (e > merged[merged.length - 1][1]) merged[merged.length - 1][1] = e;
  }
  zeroSets.push(merged);
}

if (!dumpFiles.length) {
  console.error(`[coverage] 在 ${rawDir} 没找到包含 worker.js 的覆盖率 dump`);
  process.exit(1);
}

function intersectIntervals(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i][0], b[j][0]);
    const e = Math.min(a[i][1], b[j][1]);
    if (s < e) out.push([s, e]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return out;
}

// 合并多个 isolate 的覆盖：只要任一 dump 在该偏移处有执行计数，即视为已覆盖。
let uncovered = zeroSets[0];
for (let i = 1; i < zeroSets.length; i++) uncovered = intersectIntervals(uncovered, zeroSets[i]);

function isUncoveredOffset(offset) {
  let lo = 0;
  let hi = uncovered.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offset < uncovered[mid][0]) hi = mid - 1;
    else if (offset >= uncovered[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

// ---------- 行覆盖：基于代码 token 判断（排除空行、纯注释、纯收尾标点行与静态资源行） ----------
const STRUCTURAL = new Set(['{', '}', '(', ')', '[', ']', ';', ',']);
const tokensByLine = new Map();
for (const tok of ast.tokens) {
  if (tok.type === 'Punctuator' && STRUCTURAL.has(tok.value)) continue;
  const line = tok.loc.start.line;
  if (isStaticLine(line)) continue;
  if (!tokensByLine.has(line)) tokensByLine.set(line, []);
  tokensByLine.get(line).push(tok);
}

let coveredLines = 0;
const lineCoverage = new Map();
for (const [line, toks] of tokensByLine) {
  const covered = toks.some((t) => !isUncoveredOffset(t.range[0]));
  lineCoverage.set(line, covered);
  if (covered) coveredLines++;
}

// 每个函数的已覆盖/总 token，用于列出未覆盖的大函数
const functionStats = astFunctions.map((fn) => ({ ...fn, total: 0, covered: 0, executed: coveredFunctions.has(fn.index) }));
{
  const idxByLine = new Map();
  for (const fn of functionStats) {
    // 同一行多个嵌套箭头时按范围精确归属
    if (!idxByLine.has(fn.line)) idxByLine.set(fn.line, []);
    idxByLine.get(fn.line).push(fn);
  }
  const allFnsByStart = [...functionStats].sort((a, b) => a.start - b.start);
  for (const tok of ast.tokens) {
    if (tok.type === 'Punctuator' && STRUCTURAL.has(tok.value)) continue;
    const line = tok.loc.start.line;
    if (isStaticLine(line)) continue;
    const off = tok.range[0];
    // 找到包含该 token 的最小 AST 函数
    let owner = null;
    for (const fn of allFnsByStart) {
      if (fn.start > off) break;
      if (off < fn.end && (!owner || fn.end - fn.start < owner.end - owner.start)) owner = fn;
    }
    if (!owner) continue;
    owner.total++;
    if (!isUncoveredOffset(off)) owner.covered++;
  }
}

const totalLines = tokensByLine.size;
const totalFunctions = astFunctions.length;
const coveredFnCount = coveredFunctions.size;
const pct = (c, t) => (t ? Math.round((c / t) * 10000) / 100 : 100);

const uncoveredBig = functionStats
  .filter((f) => f.total > 0 && f.covered === 0)
  .sort((a, b) => b.total - a.total)
  .slice(0, 15)
  .map((f) => ({
    name: f.name || '(匿名)',
    line: f.line,
    endLine: f.endLine,
    lines: f.endLine - f.line + 1,
    tokens: f.total,
    executed: f.executed,
  }));

const summary = {
  generatedAt: new Date().toISOString(),
  worker: 'worker.js',
  rawDir: path.relative(root, rawDir).split(path.sep).join('/'),
  dumpFiles: dumpFiles.length,
  skippedDumps: skipped,
  method: 'workerd node:inspector Profiler.startPreciseCoverage (callCount+detailed)；多个 harness 取执行并集；未编译函数用 AST 范围按未覆盖计',
  staticAssets,
  business: {
    lines: { covered: coveredLines, total: totalLines, percent: pct(coveredLines, totalLines) },
    functions: { covered: coveredFnCount, total: totalFunctions, percent: pct(coveredFnCount, totalFunctions) },
  },
  fullFile: {
    lines: {
      covered: coveredLines + staticLineCount,
      total: totalLines + staticLineCount,
      percent: pct(coveredLines + staticLineCount, totalLines + staticLineCount),
      note: '业务代码行 + 内嵌静态资源行（PAGE_CSS/PAGE_JS/PAGE_HTML 随模块加载即已内联，按已覆盖计入）',
    },
  },
  uncoveredFunctions: uncoveredBig,
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

const md = [
  '# workerd 真实覆盖率报告',
  '',
  `- 生成时间：${summary.generatedAt}`,
  `- 原始 dump：${dumpFiles.length} 份（跳过不含 worker.js 的 dump ${skipped} 份）`,
  '- 采集方式：' + summary.method,
  '',
  '## 业务代码覆盖率（排除内嵌静态资源）',
  '',
  '| 指标 | 已覆盖 | 总数 | 覆盖率 |',
  '| --- | ---: | ---: | ---: |',
  `| 可执行行 | ${coveredLines} | ${totalLines} | ${summary.business.lines.percent}% |`,
  `| 函数（AST） | ${coveredFnCount} | ${totalFunctions} | ${summary.business.functions.percent}% |`,
  '',
  `全文件口径（含静态资源行 ${staticLineCount} 行，按随模块内联计入）：行覆盖率 ${summary.fullFile.lines.percent}%（${coveredLines + staticLineCount}/${totalLines + staticLineCount}）。`,
  '',
  '## 内嵌静态资源排除范围',
  '',
  ...staticAssets.map((a) => `- ${a.name}：第 ${a.startLine}–${a.endLine} 行（${a.lines} 行）`),
  '',
  '## 未覆盖的大型函数（按代码 token 数 Top 15）',
  '',
  ...(uncoveredBig.length
    ? uncoveredBig.map((f) => `- \`${f.name}\`（第 ${f.line}–${f.endLine} 行，${f.tokens} tokens）`)
    : ['- 无']),
  '',
].join('\n');
fs.writeFileSync(path.join(outDir, 'summary.md'), md);

console.log(`[coverage] dump=${dumpFiles.length}，业务行 ${coveredLines}/${totalLines} (${summary.business.lines.percent}%)，函数 ${coveredFnCount}/${totalFunctions} (${summary.business.functions.percent}%)`);
console.log(`[coverage] 报告输出：${path.join(outDir, 'summary.md')} / summary.json`);
process.exit(testExit);