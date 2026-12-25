import { test, expect } from '@playwright/test';
import fs from 'node:fs';

const TODAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function dayOffset(days) {
  const base = Date.parse(TODAY + 'T00:00:00Z');
  return new Date(base - days * 86400e3).toISOString().slice(0, 10);
}

function traeAccount(i) {
  const signed = i !== 0;
  return {
    id: `a${i}`,
    label: i === 0 ? 'E2E-0' : `E2E-${i}`,
    lastState: signed ? 'checked' : 'new',
    lastMsg: signed ? '+100 积分' : '尚未运行',
    lastRun: signed ? `${TODAY}T08:10:00 +08:00` : null,
    lastOkDate: signed ? TODAY : null,
    totalSigned: signed ? 1 : 0,
    enabled: true,
    cooldownUntil: 0,
    failStreak: 0,
    today: TODAY,
    signedToday: signed,
    ranToday: signed,
    lastCredit: signed ? 100 : null,
    creditVerified: true,
    plan: 'free',
    credits: 1000 + i,
    totalCredit: signed ? 100 : 0,
    hasKeys: true,
    hasDevice: true,
  };
}

function listPayload(accounts) {
  return { count: accounts.length, today: TODAY, accounts, broken: 0, brokenIds: [] };
}

function statsPayload() {
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const total = i === 0 ? 10 : 0;
    days.push({
      d: dayOffset(i),
      total,
      ok: total ? 1 : 0,
      fail: 0,
      trae: total,
      wb: 0,
      qoder: 0,
      doubao: 0,
      mm: 0,
      trae_ok: total ? 1 : 0,
      trae_fail: 0,
      wb_ok: 0,
      wb_fail: 0,
      qoder_ok: 0,
      qoder_fail: 0,
      doubao_ok: 0,
      doubao_fail: 0,
      mm_ok: 0,
      mm_fail: 0,
    });
  }
  return {
    range: { days: 30, from: dayOffset(29), to: TODAY },
    summary: {
      today: 10,
      week: 10,
      month: 10,
      lastNDays: 10,
      windowDays: 30,
      all: 10,
      streak: 1,
      successRate: 100,
      failRate: 0,
      activeDays: 1,
      failTotal: 0,
      bestDay: TODAY,
      bestDayPoints: 10,
    },
    platforms: [
      { key: 'trae', name: 'Trae', points: 10, share: 100, ok: 1, fail: 0, rate: 100, failRate: 0 },
      { key: 'wb', name: 'WorkBuddy', points: 0, share: 0, ok: 0, fail: 0, rate: null, failRate: null },
      { key: 'qoder', name: 'Qoder', points: 0, share: 0, ok: 0, fail: 0, rate: null, failRate: null },
      { key: 'doubao', name: '豆包', points: 0, share: 0, ok: 0, fail: 0, rate: null, failRate: null },
      { key: 'mm', name: 'MiniMax Code', points: 0, share: 0, ok: 0, fail: 0, rate: null, failRate: null },
    ],
    days,
    accounts: [
      { platform: 'trae', id: 'a1', label: 'E2E-1', points: 10, okDays: 1, failDays: 0, last: TODAY, balance: 1001 },
    ],
    generatedAt: `${TODAY}T12:00:00 +08:00`,
  };
}

/**
 * 安装 /api/* mock：
 *   - 默认会话已登录；传 sessionStatus=401 可测试登录表单
 *   - 21 个 Trae 账号用于分页；其他平台为空
 *   - 启停/改名/删除会同步修改内存账号，页面随后重新拉列表能看到效果
 */
async function installMocks(page, { sessionStatus = 200, jobOutcome = null } = {}) {
  const state = {
    accounts: Array.from({ length: 21 }, (_, i) => traeAccount(i)),
    calls: [],
    lastEnable: null,
    lastRename: null,
    lastRemove: null,
    lastBulkRemove: null,
    lastRunOne: null,
    lastWbImport: null,
    wbAccounts: [],
    wbLoginPollCalls: 0,
    qoderAccounts: [],
    qoderLoginPollCalls: 0,
    mmAccounts: [],
    mmLoginPollCalls: 0,
    dbQrStartBody: null,
    dbQrPollCalls: 0,
    dbSmsSendBody: null,
    dbSmsVerifyBody: null,
    dbAddBody: null,
    dbAccounts: [],
    dbModeBody: null,
    lastDbRename: null,
    runCalls: 0,
  };

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    let body = null;
    try {
      body = req.postDataJSON();
    } catch {
      body = null;
    }
    state.calls.push({ method, path, body });

    const json = (data, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

    if (path === '/api/session') return sessionStatus === 200 ? json({ ok: true }) : json({ ok: false }, 401);
    if (path === '/api/ping') return json({ ok: true });
    if (path === '/api/version') return json({ build: 'e2e', lastCron: null, metrics: { enabled: false } });
    if (path === '/api/stats') return json(statsPayload());
    if (path === '/api/notify') {
      return json({ telegram: {}, qq: {}, bark: {}, email: {} });
    }
    if (path === '/api/notify/test') return json({ ok: true });
    if (path === '/api/run-all') return json({ accepted: true, jobId: 'job-e2e' }, 202);
    if (path === '/api/jobs/job-e2e') {
      state.jobPolls = (state.jobPolls || 0) + 1;
      if (state.jobPolls < 2) return json({ id: 'job-e2e', status: 'running' });
      if (jobOutcome) return json({ id: 'job-e2e', ...jobOutcome });
      return json({
        id: 'job-e2e',
        status: 'done',
        result: {
          trae: { results: [{ id: 'a0', label: 'E2E-0', state: 'checked', points: 100 }] },
          wb: { results: [] },
          qoder: { results: [] },
          doubao: { results: [] },
          mm: { results: [] },
        },
      });
    }
    if (path === '/api/maintenance/rekey') {
      return json({ dryRun: true, notify: { migrated: 1 }, platforms: {} });
    }

    if (path === '/trae/api/list') return json(listPayload(state.accounts));
    if (path === '/wb/api/list') return json(listPayload(state.wbAccounts));
    if (path === '/mm/api/list') return json(listPayload(state.mmAccounts || []));
    if (path === '/qoder/api/list' || path === '/doubao/api/list') {
      const extra = path.startsWith('/qoder')
        ? { machine: { cn: { configured: false, source: 'none' }, intl: { configured: false, source: 'none' } }, envKeys: [] }
        : {};
      const accounts = path === '/doubao/api/list' ? (state.dbAccounts || []) : (state.qoderAccounts || []);
      return json({ ...listPayload(accounts), ...extra });
    }

    if (path === '/qoder/api/login/start') {
      return json({ ok: true, nonce: 'qoder-nonce-e2e', region: 'cn', regionName: '国内版', authUrl: 'https://example.invalid/qoder-login' });
    }
    if (path === '/qoder/api/login/poll') {
      state.qoderLoginPollCalls++;
      const account = {
        id: 'qoder-login-1',
        label: 'Qoder 新号',
        region: 'cn',
        regionName: '国内版',
        lastState: 'new',
        lastMsg: '授权完成，尚未运行',
        lastRun: null,
        lastOkDate: null,
        totalSigned: 0,
        enabled: true,
        cooldownUntil: 0,
        failStreak: 0,
        today: TODAY,
        signedToday: false,
        ranToday: false,
        machine: { own: false, configured: false, source: 'none' },
        totalCredit: 0,
        credits: null,
        lastCredit: null,
      };
      return json({ status: 'ok', id: account.id, label: account.label, region: 'cn', account });
    }
    if (path === '/trae/api/login/claim') {
      const account = {
        id: 'trae-login-1',
        label: 'Trae 新号',
        lastState: 'new',
        lastMsg: '扫码登录，尚未运行',
        lastRun: null,
        lastOkDate: null,
        totalSigned: 0,
        enabled: true,
        cooldownUntil: 0,
        failStreak: 0,
        today: TODAY,
        signedToday: false,
        ranToday: false,
        lastCredit: null,
        creditVerified: true,
        plan: null,
        credits: null,
        totalCredit: 0,
        hasKeys: true,
        hasDevice: true,
      };
      return json({ ok: true, id: account.id, label: account.label, account });
    }

    if (path === '/wb/api/login/start') {
      return json({ ok: true, state: 'st-e2e', authUrl: 'https://example.invalid/wb-login', region: 'intl', regionName: '国际版' });
    }
    if (path === '/wb/api/login/poll') {
      state.wbLoginPollCalls++;
      return json({
        status: 'ok',
        id: 'wb-login-1',
        label: '扫码新号',
        region: 'intl',
        account: {
          id: 'wb-login-1',
          label: '扫码新号',
          region: 'intl',
          regionName: '国际版',
          lastState: 'new',
          lastMsg: '尚未运行',
          lastRun: null,
          lastOkDate: null,
          totalSigned: 0,
          enabled: true,
          cooldownUntil: 0,
          failStreak: 0,
          today: TODAY,
          signedToday: false,
          ranToday: false,
          streak: null,
          total: null,
          lastCredit: null,
          credits: null,
          creditsExpiring: null,
          creditsExpireDate: null,
        },
      });
    }

    if (path === '/mm/api/login/start') {
      return json({
        ok: true,
        nonce: 'mm-nonce-e2e',
        region: 'cn',
        regionName: '国内版',
        authUrl: 'https://example.invalid/mm-login',
        userCode: 'ABCD-EFGH',
        expiresIn: 600,
        interval: 5,
      });
    }
    if (path === '/mm/api/login/poll') {
      state.mmLoginPollCalls++;
      return json({
        status: 'ok',
        id: 'mm-login-1',
        label: 'MiniMax 新号',
        region: 'cn',
        account: {
          id: 'mm-login-1',
          label: 'MiniMax 新号',
          region: 'cn',
          regionName: '国内版',
          lastState: 'new',
          lastMsg: '授权完成，尚未运行',
          lastRun: null,
          lastOkDate: null,
          totalSigned: 0,
          enabled: true,
          cooldownUntil: 0,
          failStreak: 0,
          today: TODAY,
          signedToday: false,
          ranToday: false,
          streak: null,
          dayNo: null,
          lastCredit: null,
          totalCredit: 0,
          tokenExpiresAt: 0,
        },
      });
    }

    if (path === '/doubao/api/rename') {
      state.lastDbRename = body;
      // 故意不更新 dbAccounts，模拟 KV 列表最终一致：改名后立刻拉列表仍是旧备注
      return json({ ok: true, id: body.id, label: body.label });
    }
    if (path === '/doubao/api/mode') {
      state.dbModeBody = body;
      const acct = (state.dbAccounts || []).find((a) => a.id === body.id);
      if (acct) acct.autoClaim = body.autoClaim === true;
      return json({ ok: true, id: body.id, autoClaim: body.autoClaim === true });
    }
    if (path === '/doubao/api/add') {
      state.dbAddBody = body;
      const label = (body && body.label) || '豆包 Cookie 新号';
      const account = {
        id: 'db-cookie-1',
        label,
        kind: (body && body.kind) || 'doubao',
        kindName: '豆包工作',
        autoClaim: false,
        lastState: 'new',
        lastMsg: '已添加，尚未运行',
        lastRun: null,
        lastOkDate: null,
        totalSigned: 0,
        enabled: true,
        cooldownUntil: 0,
        failStreak: 0,
        today: TODAY,
        signedToday: false,
        ranToday: false,
        streak: null,
        total: null,
        lastCredit: null,
        totalCredit: 0,
        credits: null,
        creditsExpiring: null,
        creditsExpireDate: null,
      };
      return json({ ok: true, account });
    }
    if (path === '/doubao/api/login/sms/send') {
      state.dbSmsSendBody = body;
      return json({
        ok: true,
        nonce: 'db-sms-nonce-e2e',
        retryAfter: 60,
        mobileMasked: '186****6392',
        expiresIn: 600,
        message: '验证码已发送，请查收短信',
      });
    }
    if (path === '/doubao/api/login/sms/verify') {
      state.dbSmsVerifyBody = body;
      const label = (state.dbSmsSendBody && state.dbSmsSendBody.label) || '豆包短信新号';
      const account = {
        id: 'db-sms-1',
        label,
        kind: (state.dbSmsSendBody && state.dbSmsSendBody.kind) || 'doubao',
        kindName: '豆包工作',
        autoClaim: false,
        lastState: 'new',
        lastMsg: '已添加，尚未运行',
        lastRun: null,
        lastOkDate: null,
        totalSigned: 0,
        enabled: true,
        cooldownUntil: 0,
        failStreak: 0,
        today: TODAY,
        signedToday: false,
        ranToday: false,
        streak: null,
        total: null,
        lastCredit: null,
        totalCredit: 0,
        credits: null,
        creditsExpiring: null,
        creditsExpireDate: null,
      };
      return json({ ok: true, id: account.id, label: account.label, kind: account.kind, account });
    }

    if (path === '/doubao/api/login/qr/start') {
      state.dbQrStartBody = body;
      return json({
        ok: true,
        nonce: 'db-nonce-e2e',
        qrImage: 'data:image/png;base64,AAAA',
        interval: 1500,
        expiresIn: 240,
        message: '请用手机「豆包」App 扫码并确认登录',
      });
    }
    if (path === '/doubao/api/login/qr/poll') {
      state.dbQrPollCalls++;
      if (state.dbQrPollCalls === 1) {
        return json({ status: 'scanned', message: '已扫码，请在手机上确认登录' });
      }
      const label = (state.dbQrStartBody && state.dbQrStartBody.label) || '豆包扫码新号';
      const account = {
        id: 'db-login-1',
        label,
        kind: (state.dbQrStartBody && state.dbQrStartBody.kind) || 'doubao',
        kindName: '豆包工作',
        autoClaim: false,
        lastState: 'new',
        lastMsg: '已添加，尚未运行',
        lastRun: null,
        lastOkDate: null,
        totalSigned: 0,
        enabled: true,
        cooldownUntil: 0,
        failStreak: 0,
        today: TODAY,
        signedToday: false,
        ranToday: false,
        streak: null,
        total: null,
        lastCredit: null,
        totalCredit: 0,
        credits: null,
        creditsExpiring: null,
        creditsExpireDate: null,
      };
      return json({ status: 'ok', id: account.id, label: account.label, kind: account.kind, account });
    }

    if (path === '/wb/api/import') {
      state.lastWbImport = body;
      return json({
        ok: true,
        id: 'wb-new',
        label: body.label || '导入号',
        region: 'intl',
        regionName: '国际版',
        domain: body.domain || 'www.workbuddy.ai',
      });
    }

    if (path === '/trae/api/enable') {
      state.lastEnable = body;
      const a = state.accounts.find((x) => x.id === body.id);
      if (a) a.enabled = body.enabled !== false;
      return json({ ok: true, id: body.id, enabled: body.enabled });
    }
    if (path === '/trae/api/rename') {
      state.lastRename = body;
      const a = state.accounts.find((x) => x.id === body.id);
      if (a) a.label = body.label;
      return json({ ok: true, id: body.id, label: body.label });
    }
    if (path === '/trae/api/accounts/remove') {
      state.lastRemove = body;
      state.accounts = state.accounts.filter((x) => x.id !== body.id);
      return json({ ok: true, removed: body.id });
    }
    if (path === '/trae/api/accounts/bulk-remove') {
      state.lastBulkRemove = body;
      const ids = body && Array.isArray(body.ids) ? body.ids : [];
      const rm = ids.filter((id) => state.accounts.some((x) => x.id === id));
      state.accounts = state.accounts.filter((x) => !rm.includes(x.id));
      return json({ ok: true, removed: rm, failed: [] });
    }
    if (path === '/trae/api/run-one') {
      state.lastRunOne = body;
      return json({ id: body.id, label: 'E2E-0', state: 'checked', points: 100, failStreak: 0 });
    }
    if (path === '/trae/api/run') {
      state.runCalls++;
      return json({
        accounts: 1,
        count: 1,
        checked: 1,
        results: [{ id: 'a1', label: 'E2E-1', state: 'checked', points: 100, failStreak: 0 }],
      });
    }

    return json({ error: `not mocked: ${method} ${path}` }, 404);
  });

  return state;
}

function isMobileProject(testInfo) {
  return testInfo.project.name.startsWith('mobile');
}

/** 切换平台页签：桌面点侧栏 tab；移动端（≤900px 侧栏已平移到视口外）点底部导航 */
async function switchTab(page, testInfo, key) {
  if (isMobileProject(testInfo)) await page.click(`.bottom-item[data-tab="${key}"]`);
  else await page.click(`.tab[data-tab="${key}"]`);
}

/** 打开签到通知设置：桌面在侧栏，移动端在「更多操作」底部弹层里 */
async function openNotify(page, testInfo) {
  if (isMobileProject(testInfo)) {
    await page.click('#mobileMore');
    await expect(page.locator('#mobileMenu')).toBeVisible();
    await page.click('#mobileMenu [data-open="notify"]');
  } else {
    await page.click('#notifyOpen');
  }
}

test('登录后加载列表：搜索与分页可用，事件委托不丢', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page, { sessionStatus: 401 });

  await page.goto('/');
  await expect(page.locator('#loginView')).toBeVisible();
  await page.fill('#pwd', 'e2e-pass');
  await page.click('#loginbtn');

  await expect(page.locator('#mainView')).toBeVisible();
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await expect(page.locator('#list-trae .pager')).toContainText('第 1 / 2 页');

  await page.click('#list-trae .pager button:has-text("下一页")');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1);
  await expect(page.locator('#list-trae .pager')).toContainText('第 2 / 2 页');

  await page.click('#list-trae .pager button:has-text("上一页")');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  await page.fill('[data-search="trae"]', 'E2E-10');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1);
  await expect(page.locator('#cntFilter-trae')).toHaveText('筛选 1 / 21');

  await page.fill('[data-search="trae"]', '');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await expect(page.locator('#cntFilter-trae')).toHaveText('共 21 个');
  expect(errors).toEqual([]);
});

test('搜索支持中文状态、地区与类型文案', async ({ page }, testInfo) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  state.accounts = [
    { ...traeAccount(0), label: '失败号', lastState: 'error', lastMsg: '上游 5xx', ranToday: true },
    { ...traeAccount(1), label: '成功号', signedToday: true, lastState: 'checked' },
  ];
  state.wbAccounts = [
    {
      id: 'wb-cn', label: '国内号', region: 'cn', regionName: '国内版', lastState: 'new',
      lastMsg: '尚未运行', lastRun: null, lastOkDate: null, totalSigned: 0, enabled: true,
      cooldownUntil: 0, failStreak: 0, today: TODAY, signedToday: false, ranToday: false,
      streak: null, total: null, lastCredit: null, credits: null,
      creditsExpiring: null, creditsExpireDate: null,
    },
    {
      id: 'wb-intl', label: '国际号', region: 'intl', regionName: '国际版', lastState: 'new',
      lastMsg: '尚未运行', lastRun: null, lastOkDate: null, totalSigned: 0, enabled: true,
      cooldownUntil: 0, failStreak: 0, today: TODAY, signedToday: false, ranToday: false,
      streak: null, total: null, lastCredit: null, credits: null,
      creditsExpiring: null, creditsExpireDate: null,
    },
  ];
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(2);

  await page.fill('[data-search="trae"]', '已签');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1);
  await expect(page.locator('#list-trae')).toContainText('成功号');
  await page.fill('[data-search="trae"]', '失败');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1);
  await expect(page.locator('#list-trae')).toContainText('失败号');
  await page.fill('[data-search="trae"]', '');

  await switchTab(page, testInfo, 'wb');
  await expect(page.locator('#list-wb tbody tr')).toHaveCount(2);
  await page.fill('[data-search="wb"]', '国内版');
  await expect(page.locator('#list-wb tbody tr')).toHaveCount(1);
  await expect(page.locator('#list-wb')).toContainText('国内号');
  await page.fill('[data-search="wb"]', '国际版');
  await expect(page.locator('#list-wb tbody tr')).toHaveCount(1);
  await expect(page.locator('#list-wb')).toContainText('国际号');
  expect(errors).toEqual([]);
});

test('行内开关、右键菜单改名与删除在重渲染后仍然可用', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  // 启停 switch（change 事件委托）
  await page.locator('tr[data-id="a0"] input[data-toggle]').click();
  await expect.poll(() => state.lastEnable).toEqual({ id: 'a0', enabled: false });
  await expect(page.locator('tr[data-id="a0"]')).toHaveClass(/off/);

  // 行菜单 → 改名（click 事件委托 + 菜单不被同一次点击关掉）
  await page.click('[data-more="trae|a0"]');
  await expect(page.locator('#ctxMenu')).toBeVisible();
  await page.click('#ctxRename');
  await page.fill('.lab-edit', 'E2E 改名');
  await page.press('.lab-edit', 'Enter');
  await expect.poll(() => state.lastRename).toEqual({ id: 'a0', label: 'E2E 改名' });
  await expect(page.locator('tr[data-id="a0"] .lab')).toHaveText('E2E 改名');

  // 重新渲染后再开菜单 → 删除（验证委托监听器没有随 innerHTML 丢失）
  await page.click('[data-more="trae|a0"]');
  await expect(page.locator('#ctxMenu')).toBeVisible();
  await page.click('#ctxDelete');
  await expect(page.locator('#uiModal')).toBeVisible();
  await page.click('#uiModalOk');
  await expect.poll(() => state.lastRemove).toEqual({ id: 'a0' });
  await expect(page.locator('tr[data-id="a0"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('右键复制账号名：剪贴板 API 不可用时走降级路径，不抛异常也不残留 textarea', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => {
    try {
      Object.defineProperty(globalThis.navigator, 'clipboard', { value: undefined, configurable: true });
    } catch { /* 环境不允许覆盖时忽略：后面的断言依然有效 */ }
  });
  await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  await page.click('[data-more="trae|a0"]');
  await expect(page.locator('#ctxMenu')).toBeVisible();
  await page.click('#ctxCopy');
  // 修复前此处会抛 ReferenceError: id is not defined，toast 不出现且 textarea 残留在 body 下
  await expect(page.locator('#toast')).toContainText(/已复制：E2E-0|复制失败/);
  await expect(page.locator('#toast')).not.toHaveText('');
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => globalThis.document.querySelectorAll('body > textarea').length)).toBe(0);
});

test('批量操作：取消选择清空勾选，删除选中经确认后批量删除并刷新列表', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  // 勾选两个账号 → 批量栏出现
  await page.locator('input[data-sel="trae|a0"]').check();
  await page.locator('input[data-sel="trae|a1"]').check();
  await expect(page.locator('#bulkBar-trae')).toBeVisible();
  await expect(page.locator('#bulkCnt-trae')).toContainText('已选 2');

  // 取消选择（事件委托里的 /^bulkCancel-(\w+)$/ 曾被模板字符串吃成 (w+)，点击毫无反应）
  await page.click('#bulkCancel-trae');
  await expect(page.locator('#bulkBar-trae')).toBeHidden();
  await expect(page.locator('input[data-sel="trae|a0"]')).not.toBeChecked();
  await expect(page.locator('#bulkCnt-trae')).toContainText('已选 0');

  // 重新勾选并删除：确认弹窗 → POST bulk-remove → 列表刷新且不再包含被删账号
  await page.locator('input[data-sel="trae|a0"]').check();
  await page.locator('input[data-sel="trae|a1"]').check();
  await page.click('#bulkDel-trae');
  await expect(page.locator('#uiModal')).toBeVisible();
  await page.click('#uiModalOk');
  await expect.poll(() => state.lastBulkRemove).toEqual({ ids: ['a0', 'a1'] });
  await expect(page.locator('#toast')).toContainText('Trae：已删除 2 个账号');
  await expect(page.locator('tr[data-id="a0"]')).toHaveCount(0);
  await expect(page.locator('tr[data-id="a1"]')).toHaveCount(0);
  await expect(page.locator('#bulkBar-trae')).toBeHidden();
  expect(errors).toEqual([]);
});

test('签到按钮、通知弹窗与统计页可正常使用', async ({ page }, testInfo) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  // 单账号签到（data-one 委托）
  await page.click('[data-one="trae|a0|0"]');
  await expect.poll(() => state.lastRunOne && state.lastRunOne.id).toBe('a0');

  // 平台立即签到
  await page.click('[data-run="trae"]');
  await expect.poll(() => state.runCalls).toBe(1);
  await expect(page.locator('#toast')).toContainText('Trae：新签 1 个');
  // 执行完成后按钮仍保留图标且文字恢复
  await expect(page.locator('[data-run="trae"] svg')).toHaveCount(1);
  await expect(page.locator('[data-run="trae"]')).toContainText('立即签到');

  // 通知弹窗打开/关闭
  await openNotify(page, testInfo);
  await expect(page.locator('#nvModal')).toBeVisible();
  await page.click('#nvClose');
  await expect(page.locator('#nvModal')).toBeHidden();

  // 统计页
  await switchTab(page, testInfo, 'stats');
  await expect(page.locator('#panel-stats')).toBeVisible();
  await expect(page.locator('#statBody')).toContainText('区间合计');
  await expect(page.locator('#cntStats')).toHaveText('21/21');
  // 今日 10 分：y 轴上限应为 15 而不是多加一档变成 20
  await expect(page.locator('#statBody .chart-wrap svg')).toContainText('15');

  // 统计页 ARIA 状态：指标切换 aria-pressed、图例 aria-pressed、排行表头 aria-sort、图表文字摘要
  await expect(page.locator('#statBody [data-metric="points"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#statBody [data-metric="fail"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#statBody .legend span[data-platform="trae"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#statBody .rank th[data-sort="points"]')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.locator('#statBody .rank th[data-sort="ok"]')).toHaveAttribute('aria-sort', 'none');
  await expect(page.locator('#statBody .chart-wrap svg')).toHaveAttribute('aria-describedby', 'statChartSummary');
  await expect(page.locator('#statChartSummary')).toContainText('积分合计 10');
  // 排行表首列移动端会换行/截断：title 提供完整账号名
  await expect(page.locator('#statBody .rank tbody tr').first().locator('td').first()).toHaveAttribute('title', 'E2E-1');
  // 失败榜首列同样带 title，且账号名做 HTML 转义
  const failHtml = await page.evaluate(() => globalThis.statFailList([
    { platform: 'trae', id: 'x', label: '失败<账号>', points: 0, okDays: 0, failDays: 2, last: '2026-12-19' },
  ]));
  expect(failHtml).toContain('title="失败&lt;账号&gt;"');
  expect(failHtml).not.toContain('失败<账号>');
  // 切换指标后 aria-pressed 与 aria-sort 同步更新
  await page.click('#statBody [data-metric="fail"]');
  await expect(page.locator('#statBody [data-metric="fail"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#statBody [data-metric="points"]')).toHaveAttribute('aria-pressed', 'false');
  // 隐藏 trae 图例后 aria-pressed 变为 false（再点一次恢复，保持后续断言/状态干净）
  await page.click('#statBody .legend span[data-platform="trae"]');
  await expect(page.locator('#statBody .legend span[data-platform="trae"]')).toHaveAttribute('aria-pressed', 'false');
  await page.click('#statBody .legend span[data-platform="trae"]');
  await expect(page.locator('#statBody .legend span[data-platform="trae"]')).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});

test('统计页导出 CSV：无运行时异常、带 UTF-8 BOM 且包含明细行', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="stats"]');
  await expect(page.locator('#statBody')).toContainText('区间合计');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#statExport'),
  ]);
  expect(download.suggestedFilename()).toMatch(/^checkin-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv$/);
  const file = await download.path();
  const buf = fs.readFileSync(file);
  expect([buf[0], buf[1], buf[2]]).toEqual([0xef, 0xbb, 0xbf]);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split('\r\n');
  expect(lines[0]).toContain('日期');
  expect(lines[0]).toContain('合计');
  expect(lines[0]).toContain('成功');
  expect(lines.length).toBe(31); // 表头 + 30 天
  // 今日行：日期与数字按原样加引号，不能被「公式注入过滤」误加单引号前缀（[+-@] 范围事故的回归）
  expect(lines.some((l) => l.startsWith(`"${TODAY}","10"`))).toBe(true);
  expect(lines.some((l) => l.includes(`"'${TODAY}"`))).toBe(false);
  expect(lines.every((l) => !l.includes(`"'0"`))).toBe(true);
  expect(errors).toEqual([]);
});

test('排序作用于全量数据：降序时第 2 页的最新账号排到第 1 页首位', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  // 表头点击排序是桌面端行为：≤1100px 表头隐藏，移动端排序由「移动端可以用下拉框排序」用例单独覆盖
  await page.setViewportSize({ width: 1440, height: 900 });
  // 让 lastRun 随 i 递增：a20 最新，而它在默认顺序里位于第 2 页
  state.accounts.forEach((a, i) => {
    a.lastRun = `${TODAY}T0${Math.floor(i / 10)}:${String(i % 10).padStart(2, '0')}:00 +08:00`;
  });

  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await expect(page.locator('#list-trae tbody tr').first()).toHaveAttribute('data-id', 'a0');

  const th = page.locator('#list-trae th.sortable[data-sort="lastRun"]');
  await th.click(); // 升序
  await expect(page.locator('#list-trae tbody tr').first()).toHaveAttribute('data-id', 'a0');
  await th.click(); // 降序：全量最新的 a20 应该排到第一位
  await expect(page.locator('#list-trae tbody tr').first()).toHaveAttribute('data-id', 'a20');

  // 排序后回到第 1 页
  await expect(page.locator('#list-trae .pager')).toContainText('第 1 / 2 页');
  expect(errors).toEqual([]);
});

test('「本次」列按到账积分排序且升序/降序生效', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  // 同「排序作用于全量数据」：桌面表头点击路径；移动端由下拉框用例覆盖
  await page.setViewportSize({ width: 1440, height: 900 });
  state.accounts = [
    { ...traeAccount(0), label: '无到账', signedToday: false, lastState: 'new', lastMsg: '', lastCredit: null },
    { ...traeAccount(1), label: '一百', signedToday: true, lastState: 'checked', lastCredit: 100 },
    { ...traeAccount(2), label: '五十', signedToday: true, lastState: 'checked', lastCredit: 50 },
  ];
  await page.goto('/');
  const rows = page.locator('#list-trae tbody tr');
  await expect(rows).toHaveCount(3);

  const th = page.locator('#list-trae th.sortable[data-sort="gain"]');
  await th.click();
  await expect(rows.nth(0)).toContainText('无到账');
  await expect(rows.nth(1)).toContainText('五十');
  await expect(rows.nth(2)).toContainText('一百');

  await th.click();
  await expect(rows.nth(0)).toContainText('一百');
  await expect(rows.nth(1)).toContainText('五十');
  await expect(rows.nth(2)).toContainText('无到账');
  expect(errors).toEqual([]);
});

test('移动端可以用下拉框排序（表头在窄屏时被隐藏）', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  state.accounts.forEach((a, i) => {
    a.label = `E2E-${String(20 - i).padStart(2, '0')}`;
  });

  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr').first()).toHaveAttribute('data-id', 'a0');

  const sel = page.locator('[data-sortsel="trae"]');
  await expect(sel).toBeVisible();
  await sel.selectOption('label:1');
  await expect(page.locator('#list-trae tbody tr').first()).toHaveAttribute('data-id', 'a20');
  expect(errors).toEqual([]);
});

test('全部签到走后台任务 202 + 轮询进度，完成后恢复按钮并展示汇总', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  await page.click('#runAll');
  await expect.poll(() => state.jobPolls || 0).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#toast')).toContainText('全部签到完成：新签 1 个');
  await expect(page.locator('#runAll')).toBeEnabled();
  await expect(page.locator('#runAll .btn-label')).toHaveText('全部签到');
  expect(errors).toEqual([]);
});

test('全部签到：job.status=partial 时提示未完整完成而不是全部签到完成', async ({ page }) => {
  const state = await installMocks(page, {
    jobOutcome: {
      status: 'partial',
      warning: '本轮任务未完整完成：1 个账号本次未处理完（上游响应慢或暂时不可用）。',
      result: {
        trae: { results: [{ id: 'a0', label: 'E2E-0', state: 'checked', points: 100 }] },
        wb: { results: [] },
        qoder: { results: [] },
        doubao: { results: [] },
        mm: { results: [] },
      },
    },
  });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await page.click('#runAll');
  await expect.poll(() => state.jobPolls || 0).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#toast')).toContainText('全部签到未完整完成');
  await expect(page.locator('#toast')).toContainText('本轮任务未完整完成');
  await expect(page.locator('#runAll')).toBeEnabled();
});

test('全部签到：结果缺少 wb 平台时提示未完整完成', async ({ page }) => {
  const state = await installMocks(page, {
    jobOutcome: {
      status: 'done',
      result: {
        trae: { results: [{ id: 'a0', label: 'E2E-0', state: 'checked', points: 100 }] },
        qoder: { results: [] },
        doubao: { results: [] },
        mm: { results: [] },
      },
    },
  });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await page.click('#runAll');
  await expect.poll(() => state.jobPolls || 0).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#toast')).toContainText('全部签到未完整完成');
  await expect(page.locator('#toast')).toContainText('失败 1 个');
  await expect(page.locator('#runAll')).toBeEnabled();
});

test('全部签到：结果带 warning 时提示未完整完成并展示警告', async ({ page }) => {
  const state = await installMocks(page, {
    jobOutcome: {
      status: 'done',
      result: {
        warning: '部分平台未完成，请稍后补跑',
        trae: { results: [{ id: 'a0', label: 'E2E-0', state: 'checked', points: 100 }] },
        wb: { results: [] },
        qoder: { results: [] },
        doubao: { results: [] },
        mm: { results: [] },
      },
    },
  });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await page.click('#runAll');
  await expect.poll(() => state.jobPolls || 0).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#toast')).toContainText('全部签到未完整完成');
  await expect(page.locator('#toast')).toContainText('部分平台未完成，请稍后补跑');
  await expect(page.locator('#runAll')).toBeEnabled();
});

test('可访问性：关闭按钮、输入框与对话框都有可读名称，登录区是真正的表单', async ({ page }, testInfo) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.goto('/');

  // 跳转链接 + main 地标（登录后可见，且有 tab/tabpanel 语义与初始 aria-current）
  await expect(page.locator('a.skip')).toHaveCount(1);
  expect(await page.locator('a.skip').getAttribute('hidden')).toBeNull();
  await expect(page.locator('main#mainView')).toHaveCount(1);
  await expect(page.locator('.tab[data-tab="trae"]')).toHaveAttribute('role', 'tab');
  await expect(page.locator('.tab[data-tab="trae"]')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#panel-trae')).toHaveAttribute('role', 'tabpanel');
  await expect(page.locator('#wbQrStatus')).toHaveAttribute('role', 'status');

  // 通知弹窗里的关闭按钮与输入框
  await openNotify(page, testInfo);
  await expect(page.locator('#nvModal .nv-x')).toHaveAttribute('aria-label', '关闭');
  const labelled = await page.evaluate(() => {
    const rows = Array.from(globalThis.document.querySelectorAll('#nvModal .nv-row'));
    return rows
      .map((r) => ({ span: r.querySelector('span'), input: r.querySelector('input,select,textarea') }))
      .filter((x) => x.span && x.input && x.input.type !== 'checkbox')
      .every((x) => !!x.input.getAttribute('aria-label'));
  });
  expect(labelled).toBe(true);

  // 对话框标题关联
  const labelledBy = await page.getAttribute('#nvModal', 'aria-labelledby');
  expect(labelledBy).toBeTruthy();
  await expect(page.locator('#' + labelledBy)).toHaveCount(1);

  // 登录区是 form（密码管理器友好）
  await page.evaluate(() => { globalThis.document.getElementById('mainView').hidden = true; globalThis.document.getElementById('loginView').hidden = false; });
  await expect(page.locator('form#loginForm input#pwd')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('主题可手动切换并记住选择', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.goto('/');

  const before = await page.evaluate(() => globalThis.document.documentElement.getAttribute('data-theme'));
  expect(before).toBeNull();

  await page.click('#themeToggle');
  const after = await page.evaluate(() => globalThis.document.documentElement.getAttribute('data-theme'));
  expect(['dark', 'light']).toContain(after);
  const stored = await page.evaluate(() => globalThis.localStorage.getItem('signin-theme'));
  expect(stored).toBe(after);

  // 刷新后仍然保持
  await page.reload();
  const kept = await page.evaluate(() => globalThis.document.documentElement.getAttribute('data-theme'));
  expect(kept).toBe(after);
  expect(errors).toEqual([]);
});

test('暗色模式：主要文字与背景对比度达标（WCAG AA 4.5:1）', async ({ page }) => {
  await installMocks(page);
  await page.goto('/');
  await page.evaluate(() => { globalThis.document.documentElement.setAttribute('data-theme', 'dark'); });

  const ratio = await page.evaluate(() => {
    const srgb = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const lum = (r, g, b) => 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
    const parse = (s) => { const m = s.match(/\d+/g); return m ? m.slice(0, 3).map(Number) : [0, 0, 0]; };
    const cs = globalThis.getComputedStyle(globalThis.document.documentElement);
    const txt = parse(cs.getPropertyValue('--txt').trim() || 'rgb(0,0,0)');
    const bg = parse(cs.getPropertyValue('--surface').trim() || 'rgb(255,255,255)');
    const l1 = lum(...txt), l2 = lum(...bg);
    const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
    return (hi + 0.05) / (lo + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
});

test('移动端 375px：表格不撑破视口，批量操作栏可滚动', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/');

  // 页面不应出现横向滚动条（body 宽度不超过视口）
  const overflow = await page.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.window.innerWidth);
  expect(overflow).toBe(false);

  // 勾选第一行后批量操作栏出现
  await page.locator('input[data-sel]').first().check();
  await expect(page.locator('#bulkBar-trae')).toBeVisible();
  await expect(page.locator('#bulkCnt-trae')).toContainText('已选 1');
  // 移动端卡片标题样式落在备注单元格（而不是复选框列）
  const labStyle = await page.evaluate(() => {
    const td = globalThis.document.querySelector('#list-trae td.labcell');
    const cs = globalThis.window.getComputedStyle(td);
    const before = globalThis.window.getComputedStyle(td, '::before');
    return { border: cs.borderBottomWidth, fontSize: cs.fontSize, beforeDisplay: before.display };
  });
  expect(labStyle.border).toBe('1px');
  expect(labStyle.fontSize).toBe('14px');
  expect(labStyle.beforeDisplay).toBe('none');
  expect(errors).toEqual([]);
});

test('桌面侧边栏可收起为图标栏，并在刷新后保持选择', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  const app = page.locator('#app');
  await expect(app).toHaveAttribute('data-sidebar', 'expanded');
  await page.click('#sidebarCollapse');
  await expect(app).toHaveAttribute('data-sidebar', 'icon');
  await expect(page.locator('#sidebarCollapse')).toHaveAttribute('aria-expanded', 'false');

  await page.reload();
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);
  await expect(page.locator('#app')).toHaveAttribute('data-sidebar', 'icon');

  await page.click('#sidebarCollapse');
  await expect(page.locator('#app')).toHaveAttribute('data-sidebar', 'expanded');
  expect(errors).toEqual([]);
});

test('WorkBuddy 扫码成功后列表立即显示新账号，不受 KV 列表缓存延迟影响', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('popup', (p) => p.close().catch(() => {}));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="wb"]');
  await expect(page.locator('#list-wb .empty')).toBeVisible();

  // 模拟扫码登录成功，但 KV 列表随后仍旧返回空数组（最终一致延迟）
  await page.click('#wbQr');
  await expect(page.locator('#list-wb tbody tr')).toHaveCount(1, { timeout: 8000 });
  await expect(page.locator('#list-wb')).toContainText('扫码新号');
  await expect(page.locator('#list-wb')).toContainText('国际版');
  expect(state.wbLoginPollCalls).toBeGreaterThan(0);
  expect(state.wbAccounts.length).toBe(0, '后端列表仍为空时前端也要保持乐观显示');
  expect(errors).toEqual([]);
});

test('WorkBuddy 国际版令牌导入表单可提交并清空', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="wb"]');
  await expect(page.locator('#panel-wb')).toBeVisible();

  await page.fill('#wbImpLabel', '导入测试');
  await page.fill('#wbImpUid', 'uid-e2e');
  await page.fill('#wbImpToken', 'rt-e2e');
  await page.fill('#wbImpDomain', 'www.workbuddy.ai');
  await page.click('#wbImport');

  await expect.poll(() => state.lastWbImport).toEqual({
    label: '导入测试',
    uid: 'uid-e2e',
    refreshToken: 'rt-e2e',
    domain: 'www.workbuddy.ai',
  });
  await expect(page.locator('#wbImpUid')).toHaveValue('');
  await expect(page.locator('#wbImpToken')).toHaveValue('');
  await expect(page.locator('#wbImport')).toHaveText('导入国际版账号');
  expect(errors).toEqual([]);
});

test('Qoder 授权成功后列表立即显示新账号，不受 KV 列表缓存延迟影响', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('popup', (p) => p.close().catch(() => {}));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="qoder"]');
  await expect(page.locator('#panel-qoder')).toBeVisible();
  await expect(page.locator('#list-qoder .empty')).toBeVisible();

  await page.click('#qoderAddCn');
  await expect(page.locator('#list-qoder tbody tr')).toHaveCount(1, { timeout: 8000 });
  await expect(page.locator('#list-qoder')).toContainText('Qoder 新号');
  expect(state.qoderLoginPollCalls).toBeGreaterThan(0);
  expect(state.qoderAccounts.length).toBe(0, '后端列表仍为空时前端也要保持乐观显示');
  expect(errors).toEqual([]);
});

test('Trae 粘贴回调绑定成功后列表立即显示新账号，不受 KV 列表缓存延迟影响', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  state.accounts = [];
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('#list-trae .empty')).toBeVisible();

  await page.fill('#traeQrUrl', 'http://127.0.0.1:17388/?authCode=code-e2e&loginTraceID=trace-e2e');
  await page.click('#traeQrClaim');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1, { timeout: 8000 });
  await expect(page.locator('#list-trae')).toContainText('Trae 新号');
  expect(state.accounts.length).toBe(0, '后端列表仍为空时前端也要保持乐观显示');
  expect(errors).toEqual([]);
});

test('备份弹窗内打开的确认框显示在最上层且可点击，关闭后焦点回到触发按钮', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('#backupOpen');
  await expect(page.locator('#backupModal')).toBeVisible();

  await page.click('#rekeyBtn');
  await expect(page.locator('#uiModal')).toBeVisible();
  await expect(page.locator('#uiModalText')).toContainText('将把 1 条记录');
  // 确认框必须在最上层：其确定按钮位置命中的元素属于 #uiModal
  const onTop = await page.evaluate(() => {
    const btn = globalThis.document.getElementById('uiModalOk');
    const r = btn.getBoundingClientRect();
    const el = globalThis.document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!(el && el.closest('#uiModal'));
  });
  expect(onTop).toBe(true);
  // 焦点应位于确认框内
  const focusInUi = await page.evaluate(() => !!(globalThis.document.activeElement && globalThis.document.activeElement.closest('#uiModal')));
  expect(focusInUi).toBe(true);

  // Esc 只关闭最上层的确认框，父弹窗仍在，焦点回到触发按钮
  await page.keyboard.press('Escape');
  await expect(page.locator('#uiModal')).toBeHidden();
  await expect(page.locator('#backupModal')).toBeVisible();
  await expect(page.locator('#rekeyBtn')).toBeFocused();
  expect(errors).toEqual([]);
});

test('MiniMax Code 设备码授权成功后列表立即显示账号', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('popup', (p) => p.close().catch(() => {}));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="mm"]');
  await expect(page.locator('#panel-mm')).toBeVisible();
  await expect(page.locator('#list-mm .empty')).toBeVisible();

  await page.click('#mmAdd');
  await expect(page.locator('#mmQrStatus')).toContainText('ABCD-EFGH');
  await expect(page.locator('#list-mm tbody tr')).toHaveCount(1, { timeout: 10000 });
  await expect(page.locator('#list-mm')).toContainText('MiniMax 新号');
  await expect(page.locator('#list-mm')).toContainText('国内版');
  expect(state.mmLoginPollCalls).toBeGreaterThan(0);
  expect(state.mmAccounts.length).toBe(0, '后端列表仍为空时前端也要保持乐观显示');
  expect(errors).toEqual([]);
});

test('备注编辑期间后台刷新不丢数据：编辑结束后自动补渲染', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  state.accounts = [{ ...traeAccount(1), id: 'a1', label: '旧名' }];
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(1);

  await page.click('.pen[data-rename="trae|a1"]');
  await expect(page.locator('#list-trae .lab-edit')).toBeVisible();
  await page.fill('#list-trae .lab-edit', '新名');

  // 编辑中后台刷新带来新数据（改名 + 新增账号）：此刻不能打断输入
  state.accounts = [
    { ...traeAccount(1), id: 'a1', label: '后台更新名' },
    { ...traeAccount(2), id: 'a2', label: '新增号' },
  ];
  await page.evaluate(() => globalThis.load('trae'));
  await expect(page.locator('#list-trae .lab-edit')).toBeVisible();
  await expect(page.locator('#list-trae .lab-edit')).toHaveValue('新名');

  // 取消编辑后，把被延迟的后台刷新渲染出来，数据不丢
  await page.press('#list-trae .lab-edit', 'Escape');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(2);
  await expect(page.locator('#list-trae')).toContainText('后台更新名');
  await expect(page.locator('#list-trae')).toContainText('新增号');
  expect(errors).toEqual([]);
});

test('豆包修改备注实时生效，且编辑中后台刷新不打断输入', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  state.dbAccounts = [{
    id: 'db-rename-1',
    label: '旧备注',
    kind: 'work',
    kindName: '豆包工作',
    autoClaim: false,
    lastState: 'new',
    lastMsg: '已添加，尚未运行',
    lastRun: null,
    lastOkDate: null,
    totalSigned: 0,
    enabled: true,
    cooldownUntil: 0,
    failStreak: 0,
    today: TODAY,
    signedToday: false,
    ranToday: false,
    streak: null,
    total: null,
    lastCredit: null,
    totalCredit: 0,
    credits: null,
  }];
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="doubao"]');
  await expect(page.locator('#list-doubao')).toContainText('旧备注');

  await page.click('.pen[data-rename="doubao|db-rename-1"]');
  await expect(page.locator('#list-doubao .lab-edit')).toBeVisible();
  // 模拟后台定时刷新：编辑中的输入框不能被列表重绘冲掉
  await page.evaluate(() => globalThis.load('doubao'));
  await expect(page.locator('#list-doubao .lab-edit')).toBeVisible();

  await page.fill('#list-doubao .lab-edit', '新备注');
  await page.press('#list-doubao .lab-edit', 'Enter');
  await expect.poll(() => state.lastDbRename).toEqual({ id: 'db-rename-1', label: '新备注' });
  // 列表接口仍返回旧备注（KV 延迟），本地要立即显示新备注
  await expect(page.locator('#list-doubao')).toContainText('新备注');
  await expect(page.locator('#list-doubao')).not.toContainText('旧备注');

  // 再次手动刷新列表，服务端仍是旧值，本地覆盖仍要保住新备注
  await page.click('[data-refresh="doubao"]');
  await expect(page.locator('#list-doubao')).toContainText('新备注');
  expect(errors).toEqual([]);
});

test('豆包账号菜单可以开启自动领取', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  state.dbAccounts = [{
    id: 'db-1',
    label: '豆包自动',
    kind: 'work',
    kindName: '豆包工作',
    autoClaim: false,
    lastState: 'available',
    lastMsg: '今日可领取 +200 额度；该账号未开启自动领取',
    lastRun: `${TODAY}T08:00:00 +08:00`,
    lastOkDate: null,
    totalSigned: 0,
    enabled: true,
    cooldownUntil: 0,
    failStreak: 0,
    today: TODAY,
    signedToday: false,
    ranToday: true,
    lastCredit: 200,
    totalCredit: 0,
    credits: null,
  }];
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="doubao"]');
  await expect(page.locator('#list-doubao')).toContainText('豆包自动');
  const toggleIcon = await page.locator('[data-mode="db-1"] svg').boundingBox();
  expect(toggleIcon.width).toBeLessThanOrEqual(14);
  expect(toggleIcon.height).toBeLessThanOrEqual(14);
  await page.click('[data-more="doubao|db-1"]');
  await expect(page.locator('#ctxMenu')).toBeVisible();
  await expect(page.locator('#ctxAuto')).toBeVisible();
  await expect(page.locator('#ctxAutoText')).toHaveText('开启自动领取');
  await page.click('#ctxAuto');
  await expect(page.locator('#uiModal')).toBeVisible();
  await page.click('#uiModalOk');
  await expect.poll(() => state.dbModeBody).toEqual({ id: 'db-1', autoClaim: true });
  await expect(page.locator('[data-one="doubao|db-1|0"]')).toContainText('签到');
  expect(errors).toEqual([]);
});

test('豆包粘贴 Cookie 添加成功后列表立即显示新账号', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="doubao"]');
  await expect(page.locator('#panel-doubao')).toBeVisible();
  await page.fill('#dbLabel', 'Cookie 测试');
  await page.selectOption('#dbKind', 'work');
  await page.fill('#dbCookie', 'sessionid=sid-cookie-e2e; sessionid_ss=sid-cookie-e2e');
  await page.click('#dbAdd');
  await expect(page.locator('#list-doubao')).toContainText('Cookie 测试', { timeout: 10000 });
  expect(state.dbAddBody).toEqual({
    label: 'Cookie 测试',
    kind: 'work',
    cookie: 'sessionid=sid-cookie-e2e; sessionid_ss=sid-cookie-e2e',
    autoClaim: false,
  });
  expect(errors).toEqual([]);
});

test('豆包短信验证码登录发送验证码并立即保存账号', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="doubao"]');
  await expect(page.locator('#panel-doubao')).toBeVisible();
  await page.fill('#dbLabel', '短信测试');
  await page.selectOption('#dbKind', 'work');
  await page.fill('#dbPhone', '13800138000');
  await page.click('#dbSmsSend');
  await expect(page.locator('#dbSmsBox')).toBeVisible();
  await expect(page.locator('#dbSmsStatus')).toContainText('验证码已发送');
  await page.fill('#dbSmsCode', '123456');
  await page.click('#dbSmsVerify');
  await expect(page.locator('#list-doubao')).toContainText('短信测试', { timeout: 10000 });
  await expect(page.locator('#dbSmsStatus')).toContainText('登录成功');
  expect(state.dbSmsSendBody).toEqual({ mobile: '13800138000', kind: 'work', label: '短信测试', autoClaim: false });
  expect(state.dbSmsVerifyBody).toEqual({ nonce: 'db-sms-nonce-e2e', code: '123456' });
  expect(errors).toEqual([]);
});

test('豆包扫码登录显示二维码并立即保存账号', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.click('.tab[data-tab="doubao"]');
  await expect(page.locator('#panel-doubao')).toBeVisible();
  await page.fill('#dbLabel', '扫码测试');
  await page.selectOption('#dbKind', 'work');
  await page.click('#dbQrAdd');
  await expect(page.locator('#dbQrBox')).toBeVisible();
  await expect(page.locator('#dbQrImg')).toHaveAttribute('src', 'data:image/png;base64,AAAA');
  await expect(page.locator('#dbQrImg')).toBeVisible();
  await expect(page.locator('#dbQrStatus')).toContainText('已扫码', { timeout: 6000 });
  await expect(page.locator('#list-doubao')).toContainText('扫码测试', { timeout: 10000 });
  await expect(page.locator('#dbQrStatus')).toContainText('登录成功');
  expect(state.dbQrStartBody).toEqual({ kind: 'work', label: '扫码测试', autoClaim: false });
  expect(state.dbQrPollCalls).toBeGreaterThanOrEqual(2);
  expect(errors).toEqual([]);
});

test('移动端底部导航切换平台，更多弹层可打开通知设置', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  await expect(page.locator('#list-trae tbody tr')).toHaveCount(20);

  // 底部 tab 切换：WorkBuddy 面板显示、Trae 面板隐藏
  await page.click('.bottom-item[data-tab="wb"]');
  await expect(page.locator('#panel-wb')).toBeVisible();
  await expect(page.locator('#panel-trae')).toBeHidden();
  await expect(page.locator('#crumbCurrent')).toHaveText('WorkBuddy');
  await expect(page.locator('.bottom-item[data-tab="wb"]')).toHaveClass(/on/);

  // 更多弹层 → 通知设置
  await page.click('#mobileMore');
  await expect(page.locator('#mobileMenu')).toBeVisible();
  await expect(page.locator('#mobileMenu .sheet-item')).toHaveCount(7);
  await page.click('#mobileMenu [data-open="notify"]');
  await expect(page.locator('#mobileMenu')).toBeHidden();
  await expect(page.locator('#nvModal')).toBeVisible();

  // 弹层必须高于底部导航，否则底部 tab 会盖住弹窗
  const layers = await page.evaluate(() => ({
    modal: Number(globalThis.getComputedStyle(globalThis.document.getElementById('nvModal')).zIndex),
    nav: Number(globalThis.getComputedStyle(globalThis.document.querySelector('.bottom-nav')).zIndex),
  }));
  expect(layers.modal).toBeGreaterThan(layers.nav);

  // 移动端对话框从底部弹出：卡片底边贴住视口底部
  const box = await page.locator('#nvModal .nv-card').boundingBox();
  expect(box).toBeTruthy();
  expect(box.y + box.height).toBeGreaterThan(790);
  await page.click('#nvClose');
  await expect(page.locator('#nvModal')).toBeHidden();
  expect(errors).toEqual([]);
});
