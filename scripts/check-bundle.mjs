import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist');
const LIMIT_GZIP = 1024 * 1024; // 1 MiB gzip 上限，防止单文件无限膨胀

fs.rmSync(outDir, { recursive: true, force: true });
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
execFileSync(npx, ['wrangler', 'deploy', '--dry-run', '--outdir', outDir], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.js'));
if (!files.length) {
  console.error('wrangler dry-run 没有产出 JS bundle');
  process.exit(1);
}
let failed = false;
for (const f of files) {
  const buf = fs.readFileSync(path.join(outDir, f));
  const gz = zlib.gzipSync(buf);
  console.log(`${f}: ${(buf.length / 1024).toFixed(1)} KiB, gzip ${(gz.length / 1024).toFixed(1)} KiB`);
  if (gz.length > LIMIT_GZIP) {
    console.error(`${f} gzip 体积超过 ${(LIMIT_GZIP / 1024).toFixed(0)} KiB 阈值`);
    failed = true;
  }
}
fs.rmSync(outDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
