import { test as base, expect, devices } from '@playwright/test';

/**
 * 本机 Windows 版 Playwright WebKit 对「上下文里的第一个页面」调 page.goto 本地回环时
 * 偶发不发请求直到超时（第二个页面起正常）。这里显式丢弃第一个空白页再创建测试页，
 * 避免把 WebKit 运行时的首屏问题误判成业务回归。
 */
const test = base.extend({
  page: async ({ browser }, use) => {
    const context = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const warmup = await context.newPage();
    await warmup.close().catch(() => {});
    const page = await context.newPage();
    await use(page);
    await context.close();
  },
});

const TODAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function traeAccount() {
  return {
    id: 'safari-1',
    label: 'Safari-1',
    lastState: 'checked',
    lastMsg: '+100 积分',
    lastRun: `${TODAY}T08:10:00 +08:00`,
    lastOkDate: TODAY,
    totalSigned: 1,
    enabled: true,
    cooldownUntil: 0,
    failStreak: 0,
    today: TODAY,
    signedToday: true,
    ranToday: true,
    lastCredit: 100,
    creditVerified: true,
    plan: 'free',
    credits: 1000,
    totalCredit: 100,
    hasKeys: true,
    hasDevice: true,
  };
}

function listPayload(accounts) {
  return { count: accounts.length, today: TODAY, accounts, broken: 0, brokenIds: [] };
}

/**
 * WebKit（iPhone 13 / Mobile Safari）核心冒烟：登录 → 账号列表 → 账户信息弹窗。
 * 只覆盖最容易在 Safari/iOS 出现差异的主链，完整用例仍在 chromium / mobile-chromium 跑。
 */
test('WebKit 冒烟：登录、列表与账户信息弹窗', async ({ page }) => {
  test.setTimeout(120_000); // Windows 版 WebKit 渲染大页面较慢，单条冒烟放宽超时
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  let loggedIn = false;

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (data, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

    if (path === '/api/session') return loggedIn ? json({ ok: true }) : json({ ok: false }, 401);
    if (path === '/api/ping') {
      loggedIn = true;
      return json({ ok: true });
    }
    if (path === '/api/version') return json({ build: 'e2e-webkit', lastCron: null, metrics: { enabled: false }, warnings: [] });
    if (path === '/api/notify') return json({ telegram: {}, qq: {}, bark: {}, email: {} });
    if (path === '/api/stats') {
      return json({
        range: { days: 7, from: TODAY, to: TODAY },
        summary: { today: 100, week: 100, month: 100, lastNDays: 100, windowDays: 1, all: 100, streak: 1 },
        platforms: [],
        days: [],
        accounts: [],
        generatedAt: `${TODAY}T12:00:00 +08:00`,
      });
    }
    if (path === '/trae/api/list') return json(listPayload([traeAccount()]));
    if (path === '/wb/api/list' || path === '/qoder/api/list' || path === '/doubao/api/list' || path === '/mm/api/list') {
      return json(listPayload([]));
    }
    return json({ error: 'unmocked ' + path }, 404);
  });

  await page.goto('http://127.0.0.1:4173/');
  await expect(page.locator('#loginView')).toBeVisible();
  await page.fill('#pwd', 'webkit-pass');
  // Windows 版 WebKit 对 iPhone 视口的键盘/点击派发在重页面上偶发挂起；
  // 用 requestSubmit 触发同一个表单 onsubmit 处理器，仍走真实登录逻辑与 /api/ping mock
  await page.locator('#loginForm').evaluate((f) => f.requestSubmit());

  await expect(page.locator('#mainView')).toBeVisible();
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1);
  await expect(page.locator('#list-trae tbody tr')).toContainText('Safari-1');

  const infoBtn = page.locator('#list-trae [data-info]').first();
  await expect(infoBtn).toBeVisible();
  await infoBtn.evaluate((el) => el.click());
  await expect(page.locator('#infoModal')).toBeVisible();
  await expect(page.locator('#infoModal')).toContainText('Safari-1');
  await page.locator('#infoClose').evaluate((el) => el.click());
  await expect(page.locator('#infoModal')).toBeHidden();

  expect(errors).toEqual([]);
});