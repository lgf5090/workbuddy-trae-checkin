import fs from 'node:fs';
import { defineConfig, devices, webkit } from '@playwright/test';

/**
 * 前端 E2E：静态服务器直接输出 worker.js 里的页面资源，
 * 所有 /api/* 请求由用例内 mock，不依赖 wrangler、KV 或外部网络。
 *
 * WebKit（Mobile Safari 模拟）只跑 webkit-smoke.spec.mjs 的核心冒烟：
 * 本机未安装 WebKit（例如 CI 只安装 chromium）时自动跳过该项目，不阻塞常规 E2E。
 */
const webkitInstalled = process.env.PW_WEBKIT !== '0' && fs.existsSync(webkit.executablePath());

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.mjs',
  timeout: 30000,
  expect: { timeout: 5000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', testIgnore: '**/webkit-smoke.spec.mjs', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile-chromium', testIgnore: '**/webkit-smoke.spec.mjs', use: { ...devices['Pixel 7'] } },
    ...(webkitInstalled
      ? [{
          name: 'webkit-smoke',
          testMatch: '**/webkit-smoke.spec.mjs',
          // Windows 版 WebKit 冷启动 newPage 偶发超过默认 30s，项目级放宽避免误报
          timeout: 90000,
          use: { ...devices['iPhone 13'] },
        }]
      : []),
  ],
  webServer: {
    command: 'node tests/e2e/server.mjs',
    url: 'http://127.0.0.1:4173/health',
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});