import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = fs
  .readdirSync(path.join(ROOT, 'src'), { recursive: true })
  .filter((f) => f.endsWith('.js'))
  .sort()
  .map((f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8'))
  .join('\n');

function readLabelMap(name) {
  const m = SRC.match(new RegExp('const ' + name + ' = \\{([\\s\\S]*?)\\n\\};'));
  assert.ok(m, 'src/ 里应能找到 ' + name);
  const map = {};
  for (const kv of m[1].matchAll(/([a-z_]+)\s*:\s*'([^']*)'/g)) map[kv[1]] = kv[2];
  return map;
}

test('后端可能产生的每个状态都有中文文案与说明', () => {
  const STATE_ZH = readLabelMap('STATE_ZH');
  const STATE_HINT = readLabelMap('STATE_HINT');

  const produced = new Set();
  for (const m of SRC.matchAll(/(?:state|lastState)\s*[:=]\s*'([a-z_]+)'/g)) produced.add(m[1]);

  assert.ok(produced.size >= 15, '应至少扫描到 15 个状态，实际 ' + produced.size);
  const missingZh = [...produced].filter((s) => !STATE_ZH[s]);
  const missingHint = [...produced].filter((s) => !STATE_HINT[s]);
  assert.deepEqual(missingZh, [], 'STATE_ZH 缺少：' + missingZh.join(', '));
  assert.deepEqual(missingHint, [], 'STATE_HINT 缺少：' + missingHint.join(', '));
});
