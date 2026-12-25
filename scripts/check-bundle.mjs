import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist');
const LIMIT_GZIP = 1024 * 1024; // 1 MiB gzip 上限，防止单文件无限膨胀

fs.rmSync(outDir, { recursive: true, force: true });
let failed = false;
try {
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'deploy', '--dry-run', '--outdir', outDir], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  });

  const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.js'));
  if (!files.length) {
    console.error('wrangler dry-run 没有产出 JS bundle');
    process.exitCode = 1;
    failed = true;
  } else {
    let totalGz = 0;
    for (const f of files) {
      const buf = fs.readFileSync(path.join(outDir, f));
      const gz = zlib.gzipSync(buf);
      totalGz += gz.length;
      const pct = (gz.length / LIMIT_GZIP) * 100;
      const headroom = LIMIT_GZIP - gz.length;
      console.log(
        `${f}: ${(buf.length / 1024).toFixed(1)} KiB, gzip ${(gz.length / 1024).toFixed(1)} KiB` +
        `（上限的 ${pct.toFixed(1)}%，剩余余量 ${(headroom / 1024).toFixed(1)} KiB）`
      );
      if (gz.length > LIMIT_GZIP) {
        console.error(`${f} gzip 体积超过 ${(LIMIT_GZIP / 1024).toFixed(0)} KiB 阈值`);
        failed = true;
      }
    }
    const totalPct = (totalGz / LIMIT_GZIP) * 100;
    const totalHeadroom = LIMIT_GZIP - totalGz;
    console.log(
      `gzip 合计：${(totalGz / 1024).toFixed(1)} KiB / 上限 ${(LIMIT_GZIP / 1024).toFixed(0)} KiB` +
      `（${totalPct.toFixed(1)}%，剩余余量 ${(totalHeadroom / 1024).toFixed(1)} KiB）`
    );
    if (totalGz > LIMIT_GZIP) {
      console.error(`总 gzip 体积 ${(totalGz / 1024).toFixed(1)} KiB 超过 ${(LIMIT_GZIP / 1024).toFixed(0)} KiB 阈值`);
      failed = true;
    }
  }
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
