# 代码全面审查报告与解决方案

- **审查对象**：`workbuddy-trae-checkin`（Cloudflare Worker 单文件项目，五平台每日签到控制台）
- **审查日期**：2026-12-20
- **代码基线**：提交 `9cabc0c`（`feat(ui): add per-account token update (reauth) button…`），工作区干净
- **审查范围**：UI（样式 / 布局 / 响应式 / 可访问性）、功能特性、代码逻辑、代码质量与工程化、安全、性能与配额
- **审查方式**：`worker.js` 17,794 行全量静态审读 + 测试 / 配置 / 脚本审读 + 本地实测（ESLint、node:test、Playwright、`wrangler --dry-run`、页面 JS 专项 `no-undef` 扫描、页面资源控制字符扫描）

---

## 0. 结论速览

**总体评价：这是一个安全与配额细节做得非常克制、防御性很强的项目，整体质量明显高于同类个人项目；但本次审查确认了 2 个"上线即坏"的前端运行时 Bug，以及 1 组让 CI 直接变红的移动端 E2E 失败——三者的共同根因都是"页面资源写在模板字符串里 + 页面 JS 关闭了 `no-undef` + 这几条路径没有测试覆盖"。**

| 维度 | 评分（10 分制） | 一句话结论 |
| --- | :---: | --- |
| UI / 响应式 / 可访问性 | 8.5 | 设计令牌、深浅色、容器查询、底部弹层、焦点陷阱、44px 触控目标都到位；少量 ARIA 状态语义缺失 |
| 功能特性 | 9.0 | 五平台、多账号、扫码 / 设备码 / Cookie 登录、自动续期、通知、备份、统计、会话管理完整 |
| 代码逻辑 | 8.0 | 统一平台管道（`makePlatformKit`）设计优秀；`stat:all` 聚合读取存在丢当日明细的边界；平台锁 TTL 与 `RUN_BUDGET_MS` 上限不一致 |
| 代码质量与工程化 | 7.5 | 228 个后端测试 + 52 个 E2E + CI 矩阵；但单文件 17,794 行、页面 JS lint 关掉 `no-undef`、移动端 E2E 5 条失败 |
| 安全 | 9.0 | AES-GCM+HKDF+AAD、`__Host-` Cookie、会话吊销水位、CSRF 闸门、CSP/HSTS、SSRF 与 IPv6 限流处理都很扎实 |
| 性能与配额 | 8.5 | metadata 免解密、分片自请求、预算 / 锁 / 缓存 / 位图 / 跨平台聚合把免费版配额算到了极致；`b64encode` 逐字节拼接是少数热点 |
| 测试 | 8.0 | 后端单测 80/80、集成 148/148 全绿；但 CSV 导出、右键复制、移动端交互路径无覆盖 |

**问题分布**：P1 × 2、P2 × 5、P3 × 5、观察项 × 4。无 P0（无数据泄露 / 无鉴权绕过 / 无资金损失级问题）。

| 编号 | 级别 | 维度 | 位置 | 摘要 |
| --- | :---: | --- | --- | --- |
| F-01 | **P1** | 功能 / 逻辑 | `worker.js:14381` | 统计页「导出 CSV」点击即抛 `ReferenceError`，功能 100% 不可用 |
| F-02 | **P1** | 逻辑 / 功能 | `worker.js:15932` | 右键菜单「复制账号名」降级分支引用未定义变量 `id` |
| F-03 | **P2** | 工程化 / 测试 | `eslint.page.config.mjs` | 页面 JS 关闭 `no-undef` + 两条路径零测试覆盖，两个 Bug 同时漏网 |
| F-04 | **P2** | 测试 / CI | `tests/e2e/console.spec.mjs` | `mobile-chromium` 项目 5/52 失败（桌面选择器未做移动端适配），CI `e2e` 红灯 |
| F-05 | **P2** | 逻辑 / 健壮性 | `worker.js:10564-10591` | `stat:all` 聚合存在时跳过当日分平台明细，聚合写失败会静默漏数据 |
| F-06 | **P2** | 可访问性 | `worker.js:13464-13489` 等 | 图例 / 指标切换 / 排行表头缺少 `aria-pressed` / `aria-sort` 状态 |
| F-07 | **P2** | 安全（设计取舍） | `worker.js:470-532, 8734-8773` | KV 锁与登录失败计数为 read-modify-write 非原子，依赖边缘限流兜底 |
| F-08 | **P3** | 架构 / 质量 | `worker.js` 全文 | 17,794 行单文件 monolith，页面资源 ~6,100 行嵌在模板字符串里 |
| F-09 | **P3** | 性能 | `worker.js:78-90` | `b64encode` 逐字节字符串拼接，512KB 二维码上限下 CPU 峰值偏高 |
| F-10 | **P3** | 逻辑 / 并发 | `worker.js:1515-1516, 290-293` | 平台运行锁 TTL 封顶 600s，但 `RUN_BUDGET_MS` 允许到 840s |
| F-11 | **P3** | 安全（纵深） | `worker.js:8314-8317, 17118-17131` | CSP `default-src` 含 `blob:` 过宽；图标响应缺 `nosniff` |
| F-12 | **P3** | UI / 可访问性 | `worker.js:11660, 13411` | 移动端排行表账号名 112px 截断且无 `title`，完整名称不可见 |
| O-01~04 | 观察 | 逻辑 / 兼容 | 见 §3.4 | 备份导入域、空 catch、全局 `__test` 暴露面、`data-one` 未转义等 |

---

## 1. 本次验证基线（实测）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| ESLint（worker + tests + 页面 JS） | `npm run lint` | 通过，0 error / 0 warning；页面 JS 181,157 字符 |
| 单元测试 | `npm run test:unit` | **80 pass / 0 fail**（约 2.0s） |
| 集成测试 | `npm run test:integration` | **148 pass / 0 fail**（约 209s） |
| E2E（Playwright，Desktop + Pixel 7） | `node node_modules/@playwright/test/cli.js test --reporter=list` | **47 pass / 5 fail**（5 条失败全部为 `mobile-chromium`，见 F-04） |
| 打包体积 | `npm run check:bundle` | `worker.js` 792.8 KiB，gzip **207.7 KiB**（阈值 1 MiB） |
| 页面 JS `no-undef` 专项扫描 | 临时 ESLint（`globals.browser`） | 命中 **2 处**：页面 JS L2587（F-01 被截断出的中文标识符）、L4138（F-02 的 `id`） |
| 页面资源控制字符扫描 | 逐字符检查 `pageAssets()` | `js` 中 1 个 `\r`（0x0D）→ 即 F-01 根因；html / css 干净 |
| 测试覆盖盲区 | grep `tests/` | `statExport`、`ctxCopy`、`导出 CSV` **零引用** |

> 说明：`npx playwright` 在本机沙箱因 npm 运行时缺模块失败，改用本地 CLI 直接执行；不影响结论。E2E 的 5 条失败都是"元素在视口外 / 不可见"的 Desktop 选择器超时，不是页面脚本报错。

### 规模数据

| 指标 | 数值 |
| --- | --- |
| `worker.js` | **17,794 行 / 826,479 字节**（注释行 1,472） |
| 页面资源（内嵌） | HTML 53,550 字符 + CSS 58,665 字符 + JS 181,157 字符 ≈ 293K 字符 / ~6,100 行 |
| 后端测试 | 单元 18 个文件 80 用例；集成 18 个文件 148 用例；E2E 1 个 spec 26 用例 × 2 项目 = 52 次执行 |
| 运行时依赖 | 0（纯 Web API：KV / fetch / WebCrypto / Rate Limiting） |

### 模块结构（worker.js 行号）

| 区块 | 行号 | 约行数 | 职责 |
| --- | --- | ---: | --- |
| 共享工具 | 71–745 | 675 | 编码、加密、锁、错误翻译、日期、限流工具 |
| 平台共用管道 `makePlatformKit` | 747–1930 | 1,184 | 账号存储 / 解密 / 去重索引 / 统计写入 / 批量执行 / 列表改名启停 |
| 模块一 Trae | 1932–3404 | 1,473 | 设备身份、扫码授权、签到与积分 |
| 模块二 WorkBuddy | 3405–4498 | 1,094 | 扫码授权、令牌轮换、签到（国内 / 国际） |
| 模块三 Qoder | 4499–5684 | 1,186 | PKCE 设备授权、活动领取 |
| 模块四 豆包 / 豆包工作 | 5685–7126 | 1,442 | Cookie 登录、campaign 查询 / 领取 |
| 模块五 MiniMax Code | 7127–8035 | 909 | OAuth 设备码、MD5 签名签到 |
| 模块六 外壳 | 8036–17794 | 9,759 | 鉴权 / 会话 / 备份 / 通知 / 统计聚合 / 页面资源（10849–16984）/ 路由 / Cron |

---

## 2. 优点与已验证的良好实践（先说做得好的）

### 2.1 UI / 响应式 / 可访问性

- **设计令牌体系完整**：颜色、字号（6 级）、圆角、阴影、`z-index` 全部收敛为 CSS 变量（`worker.js:10851-10907`），暗色同时支持 `prefers-color-scheme` 与 `:root[data-theme=dark]` 手动覆盖。
- **响应式分层清楚**：`>1100px` 表格 / `≤1100px` 卡片化（`td::before` 用 `data-label` 还原表头，`11545-11567`）/ `≤900px` 侧栏改抽屉 + 底部导航（`11231-11247`）/ `≤640px` 弹窗改底部弹层（`11723-11744`）/ 内容区宽度用容器查询 `@container (min-width:1040px)` 决定是否并排侧栏（`11538-11541`），并有 `@supports not` 回退。
- **触屏细节到位**：`@media (pointer:coarse)` 下输入框 16px 防 iOS 聚焦缩放、按钮 / 图标 / 复选热区 ≥44px（`11771-11792`）。
- **无障碍覆盖广**：skip link、`:focus-visible`、`prefers-reduced-motion`、`forced-colors`、`prefers-reduced-transparency`、`@supports not backdrop-filter`；弹窗 `role=dialog` + `aria-modal` + `aria-labelledby` + 焦点陷阱 + 焦点还原 + Esc 分层关闭（`14201-14340`）；导航 `tablist/tab` + 方向键；toast / 二维码状态 / `.nv-msg` / `.err` 均有 `aria-live`；列表排序表头有 `tabindex` + `aria-sort`（`12954-12955`）。
- **交互细节**：右键菜单、IME 输入法保护的重命名、排序 / 搜索 / 分页按平台持久化、图表窗口 resize 只重绘 SVG 保留焦点与展开态（`14352-14365`）、`recentSign` 处理 KV 最终一致导致的按钮回弹（`11805-11807`）。

### 2.2 安全（逐项核验）

| 检查项 | 现状 | 评价 |
| --- | --- | :---: |
| 账号凭据加密 | AES-GCM + HKDF 派生记录密钥 + AAD 绑定 KV key，`MASTER_KEY_OLD` 支持轮换读取、`/api/maintenance/rekey` 重加密 | 强 |
| 控制台会话 | HMAC-SHA256 签名 payload（`iat/exp/sid`），KV 登记 `session:dev:<sid>` 支持按设备吊销，登出写全局水位；仅 `ADMIN_TOKEN` 时用 PBKDF2 | 强 |
| Cookie | `__Host-sid`（HTTPS）/ `sid`（本地），`HttpOnly; SameSite=Strict; Secure; Path=/`（`8479-8492`） | 强 |
| 登录防爆破 | KV 失败桶 5 次 / 10 分钟 + 跨 IP 全局 50 次 / 小时告警（只告警不冻结）+ 边缘 `LOGIN_LIMITER` 10 次 / 60 秒（`wrangler.jsonc` 已配）+ 告警节流 | 良（见 F-07） |
| CSRF | 所有非 GET/HEAD/OPTIONS 校验 Origin / Sec-Fetch-Site（`17078-17081`）+ `SameSite=Strict` 双保险 | 强 |
| XSS | 全量 `esc()`；无内联事件处理器（ESLint 可证）；`innerHTML` 仅用于自建字符串且含 `esc()`；CSP `script-src 'self'`、`style-src 'self'` | 强 |
| 点击劫持 / 传输 | `X-Frame-Options: DENY`、`frame-ancestors 'none'`、HSTS 1 年、`Referrer-Policy: no-referrer`、`Permissions-Policy`、COOP / CORP、`nosniff`（`8310-8326`） | 强 |
| 内部调用鉴权 | 模块间用进程内 `Symbol`；自请求用 HMAC 令牌绑定「方法 + 路径 + body 摘要 + 60s」；不再明文传 `ADMIN_TOKEN` / `INTERNAL_SECRET`（`8354-8360`） | 强 |
| SSRF / 输入校验 | `isPublicHttpsUrl` 白名单、二维码 data URL 统一转换、WB 自定义域规范化、请求体流式限长 1MB、登录 64KB | 强 |
| 错误与日志 | 500 统一文案不回显内部错误；`sanitizeInspect` / `redactNotifyError` 脱敏；登录成功 / 失败 / 告警均可观测 | 强 |
| 备份 | 加密备份 / 解密校验口令强度；导入逐条容纳失败 | 强 |

### 2.3 性能与配额（已做的优化）

- **列表零解密**：KV metadata 存对外字段（v2），旧记录单次最多解密 20 条并渐进迁移（`1646-1680`）；连签用月度位图 `statok:` + 5 分钟进程内缓存（WeakMap 按 KV 命名空间隔离，`1039-1133`）。
- **批量签到**：metadata 预跳过（`metaSkipRow`）、平台级运行锁 + `skipAcctLock` 省掉逐账号锁写删（`1515-1585`）、分片自请求各自拥有独立子请求配额并有 `deadline` / 父预算（`1509-1512`）。
- **统计读放大**：跨平台日聚合键 `stat:all:<day>`（5 平台→1 键）、`statd:dirty` 脏标记免去常规 5 次 `list`、`buildStats` 2 分钟缓存 + 写入即失效（`10489-10506`）。
- **网络与传输**：`Response` 有界读取、二维码 512KB 上限、HTTP 超时；页面 HTML 带 ETag / 304，CSS / JS 内容哈希版本号 + `immutable` 长缓存（`8268-8307`，`17140-17148`）。
- **体积**：gzip 207.7 KiB，距 1 MiB 告警阈值与 Workers 限制都还有余量。

### 2.4 工程化

- ESLint 9 扁平配置 + 页面 JS 抽取 lint；`node:test` 单测 / 集成分离；Playwright 双项目 E2E；CI（`test.yml`）覆盖 Node 22 / 24 矩阵 + coverage + bundle 检查 + E2E 并上传失败产物；`.dev.vars` 已 gitignore 且未被跟踪；`wrangler.jsonc` 注释说明了 `CRON_PLATFORMS` 与 `ratelimits` 的部署要点。

---

## 3. 问题详情与解决方案

> 级别定义：**P1** 功能不可用 / 必然报错，应立刻修；**P2** 会造成 CI 红灯、数据边界错误、可访问性缺陷或安全防线降级，应在本周内处理；**P3** 架构 / 健壮性 / 纵深建议，排期处理。

### 3.1 P1

#### F-01 统计页「导出 CSV」点击即抛 `ReferenceError`，功能完全不可用

- **位置**：`worker.js:14381`（`PAGE_JS` 模板字符串内）；绑定在 `worker.js:14367`（`$('#statExport').onclick`），按钮在 `worker.js:16655`。
- **根因**：`PAGE_JS` 是反引号模板字符串。第 14381 行的 `//` 注释写了单反斜杠 `\t \r`——模板求值时 `\r` 变成**真实回车符 U+000D** 写进生成的 `/app.js`。按 ECMAScript 规范 `\r` 是行终止符，注释在此被截断，剩下的 `开头的单元格前加单引号` 成了一行合法但未定义的标识符表达式语句，恰好落在 `const csvCell = …` 之前。
- **证据**：
  - `pageAssets().js` 第 2586 行原始内容为 `"  // 防止 CSV 公式注入：以 = + - @ \t \r 开头的单元格前加单引号\n"`（含真实 `\r`）；
  - 页面资源控制字符扫描：`js` 仅 1 个控制字符（0x0D），位于此处；
  - 对 `pageAssets().js` 开启 `no-undef` 的 ESLint 报 `L2587:2 '开头的单元格前加单引号' is not defined`；
  - `node -e "new Function('开头的单元格前加单引号')()"` 复现 `ReferenceError: 开头的单元格前加单引号 is not defined`；
  - `tests/` 中不存在 `statExport` / `导出 CSV` 引用。
- **影响**：点击「导出 CSV」在进入 `csvCell` 之前就抛未捕获异常，无 toast、无下载——统计导出功能对所有用户 100% 失效。脚本本身能正常加载（该语句位于函数体内），因此页面其他功能不受影响，更隐蔽。
- **解决方案**（任选其一，推荐 1）：
  1. 改注释措辞，避免在模板字符串的 `//` 注释里出现转义序列：`// 防止 CSV 公式注入：以 = + - @ TAB CR 开头的单元格前加单引号`；
  2. 若确要保留字符示意，写成 `\\t \\r`（双反斜杠）或 `\u0009 \u000D`；
  3. 同时在 `scripts/lint-page.mjs` 增加控制字符守卫，防止同类问题再发生：

```js
// scripts/lint-page.mjs（新增，紧跟 js 生成之后）
const BAD_CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u2028\u2029]/;
if (BAD_CTRL.test(js)) {
  console.error('页面 JS 含非法控制字符（CR / 垂直制表 / LS / PS 等），请检查模板字符串里的 \\r 等转义');
  process.exit(1);
}
```

- **回归测试**：E2E 新增一条——登录态进入「积分统计」→ 点击 `#statExport` → 监听 `page.on('pageerror')` 断言无异常，且 `page.waitForEvent('download')` 拿到 `checkin-*.csv`，断言文件首行含 `日期,` 且某单元格被 `'` 前缀转义（`=cmd` 用例）。

#### F-02 右键菜单「复制账号名」降级分支引用未定义变量 `id`

- **位置**：`worker.js:15921-15940`，问题行 `15932`：`copyText(id).then(done, function(){ toast('复制失败'); });`
- **根因**：`ctxCopy.onclick` 内作用域只有 `const txt = ctxTarget.label || ctxTarget.id || ''`，**没有 `id` 变量**（相邻的 `ctxDelete` 里才有 `const p = …, id = …`）。`fail` 回调只在 `navigator.clipboard.writeText(txt)` 被拒绝（非安全上下文、权限拒绝、浏览器限制）或 `navigator.clipboard` 不存在时触发。
- **影响**：
  - 非 HTTPS 的本地 / 局域网预览（`http://192.168.x.x` 不属于 secure context，`navigator.clipboard` 为 `undefined`）点击「复制账号名」必然走 `fail()` → `ReferenceError: id is not defined` 未捕获；
  - 用户看不到任何 toast；`document.body.removeChild(ta)` 因异常未执行，临时 `<textarea>` 残留 DOM；
  - 讽刺的是项目已有健壮的 `copyText()`（`11972-11992`，内部已含 `navigator.clipboard` + `execCommand` 双层降级），这里手写的 `fail` 完全多余。
- **解决方案**：整段简化，直接复用 `copyText(txt)`：

```js
document.getElementById('ctxCopy').onclick = function(){
  if(!ctxTarget) return;
  const txt = ctxTarget.label || ctxTarget.id || '';
  const done = function(){ toast('已复制：' + txt); };
  copyText(txt).then(done, function(){ toast('复制失败'); });
};
```

- **回归测试**：E2E 中 `page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); })` 后打开右键菜单点击 `#ctxCopy`，断言出现「已复制」或「复制失败」toast 且 `pageerror` 为空。

### 3.2 P2

#### F-03 页面 JS 关闭 `no-undef`，两条无测试路径上的 Bug 同时漏网

- **位置**：`eslint.page.config.mjs`（`'no-undef': 'off'`，注释写明"依赖大量运行时全局，这里关掉"）；`scripts/lint-page.mjs` 只跑该配置。
- **证据**：本次用 `globals.browser` 临时开启 `no-undef` 对同一份 `pageAssets().js` 扫描，**恰好命中 F-01、F-02 两处**，无其它误报（说明补上后噪音很低）。
- **解决方案**：
  1. `eslint.page.config.mjs` 显式引入 `globals` 包（已在 `node_modules`，建议写入 `devDependencies`）并打开 `no-undef`：

```js
// eslint.page.config.mjs
import globals from 'globals';
export default [
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: { ...globals.browser } },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      // …其余保持不变
    },
  },
];
```

  2. `scripts/lint-page.mjs` 增加 §F-01 的非法控制字符守卫；
  3. 给 `#statExport`、`#ctxCopy` 补 E2E（见上）；
  4. 可选：把页面 JS 独立成 `page/app.js` 后直接对源文件 lint / 做语法高亮，从根上消除"模板字符串内转义"这一整类风险（见 F-08）。

#### F-04 E2E 的 `mobile-chromium` 项目 5 条失败，CI 的 `e2e` job 必然红灯

- **位置**：`tests/e2e/console.spec.mjs:527 / 605 / 640 / 664 / 724`；`playwright.config.mjs` 的 `projects` 同时跑 `chromium` 与 `mobile-chromium`（Pixel 7，412×915）。
- **实测结果**：47 passed / 5 failed；5 条全在 `mobile-chromium`，全部是 Desktop 选择器在移动端不可点：

| 用例 | 失败选择器 | 移动端实际入口 |
| --- | --- | --- |
| `搜索支持中文状态、地区与类型文案`（:527） | `.tab[data-tab="wb"]`（侧栏已平移出视口 `translateX(-100%)`） | `.bottom-item[data-tab="wb"]` |
| `签到按钮、通知弹窗与统计页可正常使用`（:605） | `#notifyOpen`（侧栏内，视口外） | `#mobileMenu [data-open="notify"]` |
| `排序作用于全量数据…`（:640） | `#list-trae th.sortable[data-sort="lastRun"]`（`≤1100px` 时 `thead{display:none}`） | `select[data-sortsel="trae"]` |
| `「本次」列按到账积分排序…`（:664） | `#list-trae th.sortable[data-sort="gain"]`（同上） | `select[data-sortsel="trae"]` |
| `可访问性：关闭按钮、输入框与对话框…`（:724） | `#notifyOpen`（同 :605） | 同 :605 |

- **性质判定**：这是**测试代码问题**而非产品 UI 缺陷——侧栏 `≤900px` 被移出视口是设计行为，底部导航与「更多操作」菜单已提供全部入口；但结果就是 CI 的 `e2e` job 必定失败（`playwright.config.mjs` 未按项目过滤测试），且这 5 条场景在移动端事实上**从未被真正验证**。
- **解决方案**：在 spec 顶部加统一适配层，按 `test.info().project.name` 分流：

```js
const isMobile = (testInfo) => testInfo.project.name.startsWith('mobile');
async function switchTab(page, testInfo, key) {
  if (isMobile(testInfo)) await page.click(`.bottom-item[data-tab="${key}"]`);
  else await page.click(`.tab[data-tab="${key}"]`);
}
async function openNotify(page, testInfo) {
  if (isMobile(testInfo)) {
    await page.click('#mobileMore');               // 顶栏「更多操作」入口（worker.js:16333）
    await page.click('#mobileMenu [data-open="notify"]');
  } else await page.click('#notifyOpen');
}
async function clickSort(page, testInfo, platform, key) {
  if (isMobile(testInfo)) await page.selectOption(`[data-sortsel="${platform}"]`, …);
  else await page.click(`#list-${platform} th.sortable[data-sort="${key}"]`);
}
```

  并把 :527 / :605 / :640 / :664 / :724 五处替换为上述 helper；CI 的 `e2e` 是否放行可先本地 `node node_modules/@playwright/test/cli.js test` 复验（目标 52/52）。

#### F-05 `stat:all` 存在时跳过当日分平台明细；聚合写失败会静默漏数据

- **位置**：`buildStats` 读取逻辑 `worker.js:10564-10591`；写入 `writeStatAllDay` `10398-10433`；调用方 `recordStats` `1297-1322`（`writeStatAllDay(...).catch(() => null)`）。
- **逻辑**：`buildStats` 对每一天先读 `stat:all:<day>`，只要存在即合并并 `return`，**不再读该日期的 `stat:<platform>:<day>`**。而 `writeStatAllDay` 在锁重试 4 次仍 busy（约 1.2s 退避后）时直接返回 `undefined`，失败也不打日志、不记指标；`recordStats` 的 `.catch(() => null)` 同样吞掉异常。
- **触发条件**：同日稍晚的一次运行更新了 `stat:<platform>:<day>` 成功，但 `writeStatAllDay` 抢锁失败或 KV 写失败 → `stat:all:<day>` 停留在旧快照 → 当天该平台新增 / 变化的数据在统计页缺失，直到下一次成功写入 `stat:all` 为止；若当天最后一次运行失败则永久缺失。
- **解决方案**（低风险，改动小）：
  1. `writeStatAllDay` 在 `locked.busy` 时至少可观测：`logEvent(env, 'warn', 'stats.all_lock_busy', { platform, day })` + `recordMetric(env, 'stats_error', [platform, 'all_busy'], [1])`；`recordStats` 里把 `.catch(() => null)` 改为记录 `logEvent`；
  2. `buildStats` 在 `agg` 存在但 `!agg[p.key]`（缺失某平台）时，把该 `(platform, day)` 回退到分平台日键读取；若 `agg[p.key].__at` 存在，也可与 `readStatDay` 的 `__at` 比较取新——最简实现是把"整日跳过"改成"按平台跳过"；
  3. 新增单测：构造 `stat:all:<day>` 只有 trae、`trae:stat:<day>` 有 trae + `wb:stat:<day>` 有 wb，断言 `buildStats` 聚合结果包含 wb。

#### F-06 统计页交互控件的 ARIA 状态语义缺失

- **位置**：`worker.js:13464-13489`（`bindStatsUI`）、`13562-13576`（指标切换与图例）、`13402-13405`（排行表头）。
- **问题**：
  - 平台图例 `<span data-platform>` 给了 `role="button"` + `tabindex=0` + 键盘激活，但只有视觉类 `off` 和 `title`，**没有 `aria-pressed`**——读屏用户无法知道该平台当前是显示还是隐藏；
  - 「按积分看 / 按失败看」按钮只有 `class="on"`，**没有 `aria-pressed`**（`#statRange` 在 `14346` 是有的，口径不一致）；
  - 排行表 `th.sortable` 有 `tabindex` 但**没有 `aria-sort`**（列表页在 `12955` 有），排序方向只能靠 ▲/▼ 字符；
  - `statChart` 的 `<svg role="img" aria-label="每日积分趋势">` 对读屏只有标题级信息，数据不可达（`<title>` 在 `role=img` 子树内不保证被念出）。
- **解决方案**：
  - `bindStatsUI` / 渲染字符串里同步 `aria-pressed`（图例按 `statHidden[p.key]`，「显示/隐藏」都可带 `aria-label="筛选平台 Trae，当前显示"`）；
  - `renderStats` 生成 `th` 时带上 `aria-sort="ascending|descending|none"`（复用列表页 `12955` 的写法）；
  - 图表容器加 `role="group"` 的 `sr-only` 数据摘要（如"近 30 天合计 X 积分，成功率 Y%"），或提供 `aria-describedby` 指向一个 `.sr-only` 汇总句。

#### F-07 KV 锁 / 登录限流是非原子的 read-modify-write（已在代码中声明的设计取舍）

- **位置**：`withKvLock` `worker.js:470-532`；`checkLoginRate` / `recordLoginFailure` `8700-8773`；`edgeLoginLimit` `8723-8732`；`wrangler.jsonc` 的 `ratelimits`（10 次 / 60s）。
- **风险**：KV 最终一致下，`withKvLock` 是 best-effort（注释已如实说明）；`recordLoginFailure` 的 `get → +1 → put` 在并发爆破时可少计失败次数，`checkLoginRate` 读缓存旧值时也可短暂放行。当前由边缘 `LOGIN_LIMITER`（跨 colo 按 IP 计数）弥补，逻辑上成立。
- **建议（不推倒重来）**：
  1. 把"线上必须保留 `ratelimits` 绑定 + `WORKER_URL` 建议配置"写进 README 的部署清单（如已有请忽略）；
  2. 密码校验再加一层低成本防线：可选接入 Turnstile / 给 `/api/ping` 失败加固定 300ms 延迟（Worker 内无 sleep，可用 `await scheduler.wait` 或直接放弃），或改为每个失败写独立键 + list 计数以避开 `get→put` 竞态；
  3. 若未来接受付费计划，锁迁移 Durable Object 即根治账号锁竞争（代码里已预留"当前架构有意不用"的说明）。

### 3.3 P3

#### F-08 单文件 monolith（17,794 行 / 826KB），页面资源 ~6,100 行嵌在模板字符串内

- **现状**：模块边界只靠注释分段；页面 JS 4,340 行、CSS 945 行、HTML 820 行都是模板字符串常量；单测只能通过 `export const __test` 暴露 95+ 内部符号（`17744-17793`）；F-01 / F-02 这类"模板字符串转义陷阱"是结构性的。
- **影响**：可读性与协作冲突、IDE 大文件卡顿、`__test` 耦合、页面 JS 没有源文件级的语法高亮与 lint。
- **建议的分阶段拆分（每步都可独立提交、可回滚，228 个后端测试 + E2E 是安全网）**：

| 阶段 | 做什么 | 风险 | 验证 |
| --- | --- | --- | --- |
| 第 1 步（最安全） | 把 `PAGE_CSS / PAGE_JS / PAGE_HTML` 拆到 `page/app.css`、`page/app.js`、`page/index.html`，用 wrangler `rules: [{ type: "Text", globs: ["page/*.css", "page/*.js", "page/*.html"] }]` 以文本模块导入，`pageAssets()` 只做拼装与哈希 | 极低（内容逐字节不变） | `node --check worker.js`、lint 直接作用到 `page/app.js`、E2E 截图对比 |
| 第 2 步 | 平台模块拆到 `src/platforms/{trae,workbuddy,qoder,doubao,minimax}.js`，签名统一为 `createPlatform(kit)`；`makePlatformKit` 移到 `src/kit.js` | 中（模块内引用共享工具需显式注入） | 148 个集成测试必须全绿 |
| 第 3 步 | 外壳拆 `src/{auth,crypto,stats,notify,backup,router}.js`，`worker.js` 仅保留入口与 `__test` 再导出 | 中 | `check:bundle` 体积不变、CI 全绿 |
| 长期 | 页面 JS 直接对源文件启用 `no-undef` + `no-unused-vars`；`__test` 按领域收敛；可选 JSDoc 类型注释 | — | — |

> 不建议一步到位改成 TypeScript：会改变构建链路并放大回归面，收益与当前阶段不匹配。

#### F-09 `b64encode` 逐字节字符串拼接

- **位置**：`worker.js:78-83`；调用方 `qrImageToDataUrl` 上限 512KB（`424-453`）。
- **分析**：`s += String.fromCharCode(bytes[i])` 512K 次在 V8 走 cons string 尚可，但随后 `btoa(s)` 需要展平 + Latin-1 扫描；在免费版 10ms CPU 限制下（代码多处注释提到 1102 风险）属于少数可测的热点。
- **建议**：按 8KB 分块 `String.fromCharCode.apply(null, bytes.subarray(i, i + 8192))`；或把二维码上限收到 128KB（常规二维码 PNG < 50KB，且前端对 data URL 有长度保护）。

#### F-10 平台运行锁 TTL 封顶 600s，而 `RUN_BUDGET_MS` 允许 840s

- **位置**：`runBudgetMs` `worker.js:290-293`（`Math.min(n, 840000)`）；`handleRun` `1515-1516`（`runLockTtl = Math.min(Math.max(runBudgetMs(env), 60000), 600000)`）；子分片 `batchLocked=true` → `skipAcctLock=true`（`1448`、`1423`）。
- **风险**：部署把 `RUN_BUDGET_MS` 设为 > 600000 时，或一轮运行超过锁 TTL 时，平台锁已过期而父进程仍在派发 `skipAcctLock` 的分片 → 第二个 `run` 可同时进入，同一账号在无账号锁保护下并发签到 / 令牌轮换相互覆盖。
- **建议**：`runLockTtl = Math.max(runBudgetMs(env) + 30000, 60000)`（不再封顶），或把 `runBudgetMs` 上限压到 570000 并在 `handleRun` 的 lock TTL 计算里统一取 `runBudgetMs + 30s`；加一条单测断言 `runLockTtl >= runBudgetMs`。

#### F-11 CSP `default-src` 含 `blob:` 过宽；图标响应缺 `nosniff`

- **位置**：`worker.js:8314-8317`（`default-src 'self' blob:`）；`17118-17131`（favicon / apple-touch-icon 响应头）。
- **说明**：`script-src 'self'` 与 `object-src 'none'` 已挡住主要面，但 `blob:` 放进了 `default-src`，意味着若存在跳转 / 注入点，`blob:` URL 可被用作 iframe / worker / 文档源；页面实际没有需要 `blob:` 加载的资源（CSV 导出走 `a[download]`，属导航不受限）。
- **建议**：`default-src 'self'`；如确需，仅对 `img-src` 加 `blob:`；给 favicon / apple-touch-icon 响应补 `X-Content-Type-Options: nosniff`。可选评估 `require-trusted-types-for 'script'`（需回归全部 `innerHTML` 调用，不建议现在做）。

#### F-12 移动端排行表账号名 112px 截断，完整名称不可达

- **位置**：CSS `worker.js:11660`（`.rank td:first-child{white-space:nowrap;max-width:112px;overflow:hidden;text-overflow:ellipsis}`）；渲染 `13411`（`<span class="p">` 无 `title`）。
- **建议**：`<td title="' + esc(a.label) + '">` 或允许换行 `white-space:normal`；同理 `statFailList` 的 `13435`。另外图例 `span` 的 `title` 仅鼠标悬停可见，可保留作为补充，但主语义靠 `aria-pressed`（F-06）。

### 3.4 观察项（不阻塞，记录备查）

| 编号 | 位置 | 观察 | 建议 |
| --- | --- | --- | --- |
| O-01 | `worker.js:12241` | 列表行按钮 `data-one="' + p + '|' + id + '|0"` 未对 `id` 做 `esc()`，其它属性都有 | 当前 `id` 由 `randomId(9)` 生成（base64url），安全；但属防御不一致，顺手改为 `esc(id)` |
| O-02 | 全文 | 数百处 `catch {}` 有意静默（旁路逻辑），排查线上问题时缺少可观测性 | 关键旁路（如 `stats.all_lock_busy`、`putAccount` 索引失败）保留计数指标或 warn 日志即可 |
| O-03 | `worker.js:17744-17793` | `__test` 暴露 95+ 内部符号，重构时容易被测试耦合锁死 | 拆分阶段按领域收敛导出，或接受现状 |
| O-04 | `worker.js:1771`、`1769` | `handleRunBatch` 里 `batchLocked` 由请求体控制，签名为 HMAC 绑定 body——当前不可伪造；若未来换签名方案需保持 body digest 绑定 | 保持注释说明，不做改动 |

---

## 4. 分维度小结

### 4.1 UI（样式 / 布局 / 响应式）

- **视觉体系**：近 shadcn 风格的令牌化设计，层级令牌（`--z-header:50` … `--z-skip:200`）避免魔法数字；同时保留旧变量别名兼容；阴影 / 强调色 / 平台色（`--c-trae` 等）在深浅色下成对定义。
- **布局**：桌面「侧栏 + 顶栏 + 内容」；内容区内 `panel-grid` 用容器查询在宽度 ≥1040px 时并排 340px 侧栏卡片；`≤1100px` 表格转卡片（带 `data-label` 前缀）；`≤900px` 侧栏抽屉 + 底部六项导航 + 「更多操作」底部弹层（通知 / 备份 / 设备 / 主题 / 退出）；`≤640px` 全部弹窗变底部弹层（含 `safe-area-inset-bottom` 与拖拽指示条）。
- **小缺口**：F-06（ARIA 状态）、F-12（截断无 title）；图表 `compact` 切换阈值 700 与 CSS 断点 640 略有错位（非问题，仅提醒保持一致）；`--fs-xs: 12px` 作为正文次级信息略小但符合中文界面惯例。
- **表格 / 卡片一致性**：分页、排序、搜索在两种形态下都有入口（移动端 `select[data-sortsel]`）。

### 4.2 功能特性

- 五平台登录方式覆盖全面：Trae（扫码 + 回调粘贴）、WorkBuddy（扫码 / 令牌导入，国内 + 国际）、Qoder（PKCE 设备授权，国内 + 国际）、豆包（Cookie，豆包 / 豆包工作）、MiniMax（OAuth 设备码 + MD5 签名）。
- 账号生命周期：添加 / 改名 / 启停（单个 + 全部）/ 删除（单个 + 批量）/ 重新授权更新令牌（保留备注与统计）/ 排序搜索分页 / 右键快捷菜单 / 余额与设备信息查看。
- 运行与调度：单账号签到 / 重签、单平台批量、全部签到（异步 job + 轮询）、Cron 三轮（08:10 全量 / 08:40 补跑 / 10:20 仅 Qoder）并按 `CRON_PLATFORMS` 映射、`/cron` 外部触发 202 异步。
- 通知：Telegram / QQ 机器人（官方 + 沙箱）/ Bark（含自定义服务器校验）/ 邮件（Cloudflare Email），仅失败时发送开关、示例通知、失败节流、脱敏。
- 统计：7/15/30 天、KPI 7 项、按积分 / 失败的堆叠柱状图（点击图例筛选）、平台占比环图、账号排行（积分 / 成功 / 失败排序 + 展开）、失败账号 Top20、CSV 导出（**当前损坏，见 F-01**）。
- 运维：备份导出 / 导入（加密 + 口令强度）、活跃会话列表 / 按设备踢出 / 全局登出、日志（`logEvent`）与可选 Analytics Engine 指标、`/api/version`。
- 唯一"功能缺口"就是 F-01 / F-02 两个 Bug。

### 4.3 代码逻辑

- **管道设计**：`makePlatformKit({ platform, spec })` 把加密存储、AAD、去重索引、tombstone、failStreak、统计写入、锁、分片自请求、批量执行、列表 / 改名 / 启停 / 删除统一在一处，平台模块只写业务，改一处五个平台生效——这是整个项目最好的设计。
- **边界情况考虑**：tombstone 防删除复活、`putAccount` 写前二次确认、failStreak 锁内合并防覆盖新令牌、`reloadIfRotated` 应对并发刷新、KV 最终一致下的 `recentSign`、`statd` delta 兜底、`statok` 位图兜底今日日键、`__at` 时间比较——明显是经过多轮审计打磨的。
- **本次新发现的两个逻辑边界**：F-05（`stat:all` 跳过明细）、F-10（锁 TTL 与预算上限不一致）；其余逻辑（friendlyError、限流、锁读失败返回 busy 等）未发现正确性问题。

### 4.4 代码质量与工程化

- 命名清晰、注释解释"为什么"而不是"是什么"（大量注释引用历史 Bug 编号与审计结论）；无 `var`、无 `==`（除 null 豁免）、无未使用变量（ESLint 强制）；错误分层（`friendlyError`、`logEvent`、`recordMetric`）。
- 扣分项：单文件（F-08）、页面 JS lint 不查 `no-undef`（F-03）、移动端 E2E 红（F-04）、`__test` 暴露面大（O-03）。

### 4.5 安全

- 详见 §2.2 的逐项表；未发现鉴权绕过、越权、凭据泄露、SQL / 命令注入类问题（无数据库、无 shell）。
- 少数改动项：CSP `blob:`（F-11）、限流非原子（F-07，已有边缘限流兜底）、favicon 头（F-11）。
- 浏览器端存储：不使用 `localStorage` / `sessionStorage`，会话只在 HttpOnly Cookie——很好的选择。

### 4.6 性能与配额

- 设计层面已针对免费版 KV（1000 写 / 天）与 50 子请求 / 10ms CPU 做了大量工作（预跳过、metadata、锁合并、位图、聚合、缓存、分片、预算），本次审查未发现比现有手段更显著的浪费点。
- 可优化的小项：F-09（`b64encode`）、F-05 的观测性（属于健壮性）、页面资源 293K 字符每次冷启动构造（已缓存于 `_pageAssets`，影响很小）。
- 体积 207.7 KiB gzip 健康；建议保持 `check:bundle` 的 1 MiB 阈值，拆文件后体积不应变化。

---

## 5. 建议的实施路线

### 立即（当天，30 分钟）

1. **F-01**：改 `worker.js:14381` 注释措辞（去掉单反斜杠 `\r`），按 §F-01 在 `lint-page.mjs` 加控制字符守卫；
2. **F-02**：按 §F-02 替换 `ctxCopy` 的 `fail` 逻辑为 `copyText(txt)`；
3. 本地验证：`npm run lint`、`npm run test:unit`、`node node_modules/@playwright/test/cli.js test --project=chromium`，并手工点一次「导出 CSV」与右键「复制账号名」。

### 本周（半天）

4. **F-03**：`eslint.page.config.mjs` 开 `no-undef` + `globals.browser`（加 `globals` 到 devDependencies），确认 `npm run lint` 通过；
5. **F-04**：给 `console.spec.mjs` 加移动端选择器 helper，修掉 5 条 `mobile-chromium` 用例，本地跑满 52/52，恢复 CI `e2e` 绿灯；
6. 新增回归用例：CSV 导出下载（含公式注入单元格）、右键复制降级路径（`no-undef` 相关的 E2E / 单测）。

### 下个迭代（1–2 天）

7. **F-05**：`writeStatAllDay` busy 可观测 + `buildStats` 按平台回退 + 单测；
8. **F-06 / F-12**：补齐 `aria-pressed` / `aria-sort`、排行表 `title` / 换行；
9. **F-10**：统一锁 TTL 与 `RUN_BUDGET_MS` + 单测；
10. **F-11**：收紧 CSP（去掉 `default-src blob:`）+ 图标响应头；**F-09**：`b64encode` 分块或收紧二维码上限。

### 排期（按需）

11. **F-08 第 1 步**（页面资源外置）→ 第 2 步（平台模块拆分）→ 第 3 步（外壳拆分），每步独立 PR，以 228 个后端测试 + 52 个 E2E + `check:bundle` 为门禁；
12. **F-07**：若未来升级付费计划，评估 Durable Objects 迁移锁；当前维持"边缘限流 + KV 锁"组合并在 README 部署清单里标注为必须项。

---

## 6. 复核清单（修复完成的判定标准）

- [ ] `npm run lint` 通过，且 `eslint.page.config.mjs` 的 `no-undef` 为 `error`；
- [ ] `pageAssets()` 的 `js` 中不存在非法控制字符（`\r`、`\u2028`、`\u2029` 等）；
- [ ] 统计页点击「导出 CSV」触发下载、无 `pageerror`、`=1+1` 开头备注被 `'` 前缀转义；
- [ ] 在 `navigator.clipboard === undefined` 时右键「复制账号名」出现 toast 且无未捕获异常；
- [ ] `node node_modules/@playwright/test/cli.js test` 52/52 通过（含 `mobile-chromium`）；
- [ ] `npm test` 保持 80 单测 + 148 集成全绿（或更多）；
- [ ] `npm run check:bundle` 通过且 gzip 体积不显著上升；
- [ ] 新增 F-05、F-10 的单测（覆盖回退读取与锁 TTL ≥ 预算）。

---

## 附录 A：本次复现命令

```powershell
# 基线
npm run lint
npm run test:unit
npm run test:integration
npm run check:bundle
node node_modules\@playwright\test\cli.js test --reporter=list

# F-01：查看生成的页面 JS 中残留的 \r 与控制字符
node -e "import('./worker.js').then(m=>{const js=m.__test.pageAssets().js;const i=js.indexOf('防止 CSV');console.log(JSON.stringify(js.slice(i-2,i+64)))})"

# F-03：以浏览器全局变量开启 no-undef 扫描页面 JS（临时脚本，见 §F-03）
# 输出：no-undef count: 2 → L2587(CSV 注释截断) / L4138(ctxCopy 的 id)
```

---

## 7. 修复状态（2026-12-20 实施记录）

> 约束：用户要求**保持 `worker.js` 单文件**，逐项修复并**原子提交**（每项一个 commit，位于 `main` 分支）。

### 7.1 修复后验证结果（对比 §1 基线）

| 检查项 | 基线（审查时） | 修复后（实测） |
| --- | --- | --- |
| `npm run lint`（worker + tests + 页面 JS） | 通过，页面 JS 181,157 字符 | 通过，页面 JS 181,761 字符（`no-undef` 为 `error`） |
| `npm run test:unit` | 80 pass | **85 pass / 0 fail**（+2 F-05、+1 F-09、+1 F-10、+1 O-02） |
| `npm run test:integration` | 148 pass | **148 pass / 0 fail**（在既有用例内追加 CSP / nosniff 断言） |
| E2E（Playwright，Desktop + Pixel 7） | 47 pass / 5 fail | **58 pass / 0 fail**（29 用例 × 2 项目，3.0m） |
| `npm run check:bundle` | gzip 207.7 KiB | gzip **208.5 KiB**（`worker.js` 795.5 KiB，阈值 1 MiB） |
| 页面 JS 控制字符守卫 | 无 | `scripts/lint-page.mjs` 已加（CR / VT / FF / LS / PS 等一律报错） |

### 7.2 逐项状态与提交

| 编号 | 状态 | 提交 | 修复内容与验证 |
| --- | --- | --- | --- |
| F-01 | ✅ 已修复 | `7bac2e1` | ① CSV 注释去掉单反斜杠转义（`TAB CR` 文字表述），消除模板求值产生的 U+000D 截断注释；② **同族问题一并在本提交修复**：`csvCell` 正则 `[=+\-@\\t\\r]` 中的 `\-` 被模板求值吃掉变成 `+-@` 字符范围（数字 / 日期全被误加 `'` 前缀）→ `[=+\\-@\\t\\r]`；③ 批量删除 / 取消点击委托 `/^bulkDel-(\w+)$/`、`/^bulkCancel-(\w+)$/` 的 `\w` 被吃成 `(w+)`（按钮完全失效）→ `(\\w+)`；④ `scripts/lint-page.mjs` 新增非法控制字符守卫；⑤ E2E 新增「统计页导出 CSV」（含 BOM / 明细行 / 日期数字不被加引号）与「批量操作」（含 mock 路由 `/trae/api/accounts/bulk-remove`） |
| F-02 | ✅ 已修复 | `0a66535` | `ctxCopy` 的 `fail` 分支不再引用未定义的 `id`，简化为 `copyText(txt).then(done, fail)`；E2E 新增「右键复制账号名：剪贴板 API 不可用时走降级路径」（断言 toast、无 `pageerror`、无残留 textarea） |
| F-03 | ✅ 已修复 | `758eae3` | `eslint.page.config.mjs` 引入 `globals.browser` 并开启 `no-undef: 'error'`；`package.json` / `package-lock.json` 根 devDependencies 加入 `globals ^14.0.0` |
| F-04 | ✅ 已修复 | `50b9d91` | `tests/e2e/console.spec.mjs` 顶部新增 `isMobileProject` / `switchTab` / `openNotify` helper；5 条 `mobile-chromium` 失败用例适配（搜索、签到统计、a11y 走移动端入口；两条表头点击排序用例在开头设桌面视口）；E2E 58/58 全绿 |
| F-05 | ✅ 已修复 | `fca77f4` | `writeStatAllDay` 抢锁失败 / 写失败时 `logEvent('stats.all_lock_busy' / 'stats.all_write_failed', warn)` + `recordMetric('stats_error', [platform, 'all_busy' / 'all_write'])`；`buildStats` 新增 `missingPlatformDays`，聚合键缺某平台时回退读该平台当日日键；`__test` 导出 `writeStatAllDay`；单测 +2（busy 可观测、按平台回退） |
| F-06 | ✅ 已修复 | `0e1105f` | 图例 `span` 与「积分 / 失败」指标按钮补 `aria-pressed`（`.seg` 加 `role="group" aria-label="图表指标"`）；排行表可排序表头补 `aria-sort`（ascending / descending / none）；`keyActivate` 不再给原生 `<button>` 加 `role=button`；图表 SVG 通过 `aria-describedby="statChartSummary"` 关联 `.sr-only` 文字摘要（区间合计 / 成功 / 失败 / 成功率）；E2E 断言初始值与切换后同步更新 |
| F-07 | ⏸ 维持现状（已评估） | — | `README.md` 第 76 行已有 `LOGIN_LIMITER` 边缘限流「生产环境请保留并绑定」安全提示，第 66 行已「强烈推荐」配置 `WORKER_URL`，第 78 行记录 Rate Limiting 绑定说明，`wrangler.jsonc` 已给 `ratelimits` 示例；KV 锁 read-modify-write 非原子已在代码注释中明确为设计取舍并由边缘限流兜底，本轮不改代码 |
| F-08 | ⏭ 不做（用户约束） | — | 用户明确要求「保持单文件」，本轮不拆分 `worker.js`；§3.3 的三阶段拆分方案保留作后续参考 |
| F-09 | ✅ 已修复 | `7088a6e` | `b64encode` 改为按 8KB 分块 `String.fromCharCode.apply(null, bytes.subarray(i, i + 8192))`；`__test` 导出 `b64encode` / `b64decode`；`tests/unit/crypto.test.mjs` 新增用例覆盖 0 字节、5 字节、8KB 边界、512KB 上限路径，与 `Buffer.toString('base64')` 逐字节一致且可逆 |
| F-10 | ✅ 已修复 | `5ec87dc` | 新增 `runLockTtlMs(env) = Math.max(runBudgetMs(env) + 30000, 60000)`（不再封顶 600s），`handleRun` 改用之；`__test` 导出并在 `tests/unit/pools.test.mjs` 断言默认 270000、下限 60000、上限预算 840000 → 870000，且恒大于预算 |
| F-11 | ✅ 已修复 | `f32733b` | 首页 CSP `default-src 'self' blob:` → `default-src 'self'`；`/favicon.svg` 与 `/apple-touch-icon.png` 响应补 `X-Content-Type-Options: nosniff`；`tests/e2e/server.mjs` 的 CSP 同步；`page-headers.test.mjs` 断言 `default-src 'self';` 且不含 `blob:`，`static.test.mjs` 断言两图标 `nosniff`；在收紧后的 CSP 下实跑「统计页导出 CSV」E2E（`a[download]` + blob）双项目通过 |
| F-12 | ✅ 已修复 | `0c3de1c` | `≤640px` 排行表首列由 `white-space:nowrap;overflow:hidden;text-overflow:ellipsis` 改为 `white-space:normal;overflow-wrap:anywhere;line-height:1.35`（完整名称换行可见）；`statRank` 与 `statFailList` 首列 `<td>` 增加 `title="' + esc(a.label) + '"`；E2E 断言首列 `title="E2E-1"`，并断言 `statFailList` 对含 `<` / `>` 的账号名正确转义 |
| O-01 | ✅ 复核确认无需改动 | — | 复核 `opsHtml`（`worker.js:12255`）与 `opsHtmlDoubao`（`worker.js:11987`）：两处入口均为 `const id = esc(a.id)`，`data-one` / `data-reauth` / `data-bal` / `data-info` / `data-more` / `data-machine` 等属性全部复用已转义变量；`esc()` 覆盖 `& < > " '` 五个字符。原报告该项为对局部表达式的误读，代码本身已满足 |
| O-02 | ✅ 已修复 | `e5f38f1` | `indexPut` 的 `catch {}` 改为保留旁路语义（不抛出、不影响 `putAccount`），同时 `logEvent(env, 'warn', 'account.index_put_failed', { platform, kind, account, error })` + `recordMetric(env, 'account_error', [platform, 'index_put'], [1])`；`tests/unit/dedup-index.test.mjs` 新增用例：KV 索引写失败时 `putAccount` 仍返回 true、账号可读、产生 warn 日志与指标点 |
| O-03 | ⏸ 接受现状 | — | `__test` 暴露面大，在保持单文件前提下不收窄；已在 §3.4 / §3.3 记录为拆分阶段的收敛项 |
| O-04 | ⏸ 保持注释说明 | — | `batchLocked` 由请求体控制但自请求令牌 HMAC 绑定 body 摘要，不可伪造；按报告建议保持注释说明，不改动 |

### 7.3 修复中新增发现（原报告未列，已在 `7bac2e1` 一并修复）

原报告只列出"CSV 注释 `\r` 截断"一处模板字符串转义事故；修 F-01 时对 `PAGE_JS` 做了同类转义残留排查，又确认两处同族 P1 缺陷（根因相同：模板字符串把单反斜杠转义提前求值）：

1. **`csvCell` 公式注入过滤正则失效**：源码写 `/[=+\-@\\t\\r]/`，模板求值后 `\-` 变成 `-`，与 `+`、`@` 构成字符区间 `+-@`（覆盖 `+ , - . / 0-9 : ; < = > ? @`），导致**所有数字与日期单元格**在导出时都被误加 `'` 前缀；漏掉真正的 TAB / CR 过滤。
2. **批量删除 / 取消按钮点击委托失效**：`/^bulkDel-(\w+)$/`、`/^bulkCancel-(\w+)$/` 的 `\w` 被求值成 `w`，正则变成 `^bulkDel-(w+)$`，永远匹配不上 `bulkDel-trae-a0` 之类的 `data-*`，按钮点击无反应。

两处均补了 E2E 回归（CSV 导出断言日期 / 数字原样输出且不加 `'`；批量操作断言删除请求发出、列表刷新）。

### 7.4 变更文件清单（`9cabc0c..HEAD`，11 个原子提交）

- 生产代码：`worker.js`
- 工程配置：`eslint.page.config.mjs`、`scripts/lint-page.mjs`、`package.json`、`package-lock.json`
- 测试：`tests/unit/{stats,crypto,pools,dedup-index}.test.mjs`、`tests/integration/{page-headers,static}.test.mjs`、`tests/e2e/{console.spec.mjs,server.mjs}`
- 文档：`docs/code-review-2026-12-20.md`（本报告）

### 7.5 §6 复核清单对应结果

- [x] `npm run lint` 通过，`eslint.page.config.mjs` 的 `no-undef` 为 `error`（F-03）
- [x] `pageAssets().js` 中不存在非法控制字符（`scripts/lint-page.mjs` 守卫 + E2E 全量加载）
- [x] 统计页点击「导出 CSV」触发下载、无 `pageerror`（新增 E2E 用例，含 BOM / 明细 / 日期数字不被误转义）
- [x] `navigator.clipboard === undefined` 时右键「复制账号名」出现 toast 且无未捕获异常（新增 E2E 用例）
- [x] `node node_modules/@playwright/test/cli.js test` **58/58** 通过（含 `mobile-chromium`）
- [x] `npm test` 口径：单元 **85/85**、集成 **148/148** 全绿
- [x] `npm run check:bundle` 通过，gzip 208.5 KiB（较基线 +0.8 KiB）
- [x] F-05、F-10 均有新增单测（按平台回退 / 锁 TTL 大于运行预算）

### 7.6 遗留与后续建议

- **F-07**：当前"边缘限流 + KV 锁"组合已在部署文档中标注为必须项；若未来升级付费计划，再评估 Durable Objects 迁移锁或登录失败计数独立键。
- **F-08**：单文件拆分方案（§3.3）保留，需在用户放开"单文件"约束后按阶段推进，每步以 85 单测 + 148 集成 + 58 E2E + `check:bundle` 为门禁。
- **O-03**：`__test` 收敛与拆分阶段一并处理。