# 全量代码审查报告（整合版）· Trae / WorkBuddy / Qoder / 豆包签到 Worker

- **审查对象**：`main` 分支当前 HEAD `3614c36`（fix(trae): 用余额差额计算实际到账，免费号不再显示成 200 会员额度）
- **审查范围**：`worker.js`（全量约 10,145 行）、`tests/`、`README.md`、`wrangler.jsonc`、ESLint/CI 配置、部署与依赖
- **审查维度**：安全、逻辑正确性、UI/UX、功能完整性、性能与 Cloudflare 限制、文档一致性、测试覆盖、可维护性
- **审查方式**：
  - 逐段通读 `worker.js` 全部代码
  - 运行 `npm run lint`、`npm test`、`npx wrangler deploy --dry-run`
  - 用严格 `no-undef` 规则单独扫描页面 JS
  - 用 Miniflare + 真实 KV 定向复现关键问题（见第 2 节）
  - **核实并整合用户上传的两份审查报告**：逐条对照当前仓库代码，确认新增问题、修正与当前仓库不符的结论（差异见 0.1、0.2 与 8.4）
- **说明**：本报告不修改任何业务代码；所有结论均给出代码位置或可复现证据。标注「估算」的条目未在真实免费/付费配额下压测。上传报告的行号基于其粘贴文本，本报告已尽量映射到当前 `worker.js` 的实际行号。

---

## 0. 结论先行

**总体评价：这是一个完成度明显高于普通个人脚本的项目**，安全基线（HttpOnly 会话、AES-GCM + AAD、CSP、SSRF 防护、HMAC 内部令牌、限流）和失败隔离（allSettled、账号锁、令牌轮换兜底、统计旁路）做得比较扎实，67 项测试全部通过，lint 与打包均正常。

但当前版本存在 **3 个 P0 级问题 + 5 个 P1 级问题**，其中 6 个已用真实运行环境复现，2 个由严格静态检查确认：

| 编号 | 等级 | 问题 | 影响 | 证据 |
| --- | --- | --- | --- | --- |
| LOGIC-01 | **P0 高** | `INTERNAL_SECRET` 未配置但配置了 `SESSION_SECRET` 时，模块内自请求签名密钥与外壳验签密钥不一致 | 超过 6 个账号的平台，分片自请求全部 401，只有第一片被本地执行，其余账号每轮都返回 `busy` | 已运行复现（7 账号仅 6 个执行） |
| SEC-01 | **P0 高** | `/api/ping` 的登录限流只覆盖 `POST + body.password`；用 `GET + X-Admin-Token/Authorization` 猜密码完全不限流 | 可绕过边缘限流 + KV 限流，对 `ADMIN_TOKEN` 进行无限次在线猜测 | 已运行复现（8 次错误 GET 无 429） |
| UI-01 | **P0 高** | 通知弹窗「发测试」引用未定义的 `prefix` | 点击即 `ReferenceError`，通知测试功能不可用 | 严格 ESLint `no-undef` 唯一报错 |
| LOGIC-02 | **P1 中高** | WorkBuddy 的 `cooldownUntil` 只写不读，签到入口没有冷却判断 | 429 后 30 分钟冷却形同虚设，下一轮仍会打上游，可能持续触发限流 | 已运行复现（冷却中仍提交 daily-checkin） |
| DATA-01 | **P1 高** | 豆包更新 Cookie 校验失败时仍覆盖旧 Cookie | 一次误粘贴就会丢失原本有效的登录态，账号直接变成 `token_dead` | 已运行复现（KV 中旧 Cookie 被替换） |
| LOGIC-15 | **P1 中** | Qoder 活动列表/领取 429 被记为 `error` 而不是 `rate` | 统计、通知、`failStreak` 都把限流当失败 | 已运行复现（`state:"error"`） |
| LOGIC-16 | **P1 中** | `trackFailStreak` 只合并 `failStreak`，丢掉 `handleRunOne` 异常分支的 `lastState/lastMsg/lastRun` | 错误提示刷新后消失，用户误以为已恢复正常 | 静态确认代码路径 |
| LOGIC-30 | **P1 中高** | WorkBuddy 在 accessToken 非 JWT 时永不主动刷新；上游返回 401/403 也不会刷新重试 | 令牌被服务端提前吊销或为不透明令牌时，每天重复失败，账号无法自愈 | 已运行复现（401 时 refreshCalls=0） |

另有若干 P1/P2 问题：`RUN_BUDGET_MS` 环境变量实际被忽略、6 账号分片在重试/令牌刷新场景下逼近免费版 50 子请求上限、自请求 90 秒超时与串行 6 账号不匹配、Qoder「今日已领」判定存在边缘误判、豆包重复添加忽略 `kind/autoClaim`、豆包 `clientVersion` 冻结导致版本升级无效、损坏账号在 UI 中完全不可见、`README` 与代码在 `/cron?key=` 上互相矛盾等。详见后文。

**建议**：在对外宣称「功能完整」之前，先修复 P0/P1；P2 可按迭代处理。修复后应补一次真实浏览器回归（本报告未做完整浏览器 E2E，见第 9 节说明）。

### 0.1 对第一份上传报告的核实结论

上传报告的审查对象是一份**粘贴文本**，它没有看到当前仓库里的 `tests/`、ESLint、CI 和 `wrangler.jsonc`，因此其「无测试 / 无 CI / 无 lint / 无部署配置」等结论与当前仓库事实不符。下面只保留经代码或运行验证的部分，并标注差异。

#### 确认并已整合（新增）

| 上传编号 | 本报告编号 | 结论 | 证据 |
| --- | --- | --- | --- |
| F-02 / L-05 | **DATA-01（P1 高）** | 豆包更新 Cookie 校验失败时仍会覆盖旧 Cookie，旧的有效登录态丢失 | **已运行复现**：`/doubao/api/cookie` 返回 422，KV 中已是失效的新 Cookie；`handleAdd` 重复添加失败路径同样覆盖 |
| L-01 | **LOGIC-16（P1 中）** | `handleRunOne` 异常分支设置的 `lastState/lastMsg/lastRun` 被 `trackFailStreak` 的重读覆盖，错误状态可能不落盘 | 静态确认：`trackFailStreak` 只合并 `failStreak` 到 latest，不合并 catch 的 patch |
| L-02 / L-12 | **LOGIC-15（P1 中）** | Qoder 活动列表 429 被记为 `error` 而不是 `rate`，统计/通知/failStreak 会当失败处理 | **已运行复现**：`/qoder/api/run-one` 返回 `state:"error"`，同时写入 cooldownUntil |
| L-04 | **LOGIC-17（P2 中）** | 豆包重复添加同一账号时忽略本次提交的 `kind` / `autoClaim`（label 也保留旧值） | **已运行复现**：提交 `kind=work, autoClaim=true` 后，返回与 KV 仍是 `doubao/false` |
| R-04 / R-09 | **PERF-12（P2 中）** | 账号锁 TTL 120 秒可能短于单账号最坏签到耗时，锁过期后仍可能并发轮换令牌 | 静态估算：多次 20s 超时 + 重试 + 组合刷新可超过 120s |
| L-03 / L-11 | **LOGIC-20（P3，待确认）** | 豆包 `liveCredits` 把 `total_credits` 也当余额候选；若该字段是累计值，会把累计显示成余额 | 静态确认字段列表；上游语义需真实抓包确认 |
| L-06 | **LOGIC-18（P3）** | Trae 扫码兑换得到的 `accessToken` 未存入新账号，首次签到会立刻再刷新一次 | 静态确认：`saveScannedAccount` 只接收 refreshToken |
| L-07 / L-08 | **LOGIC-19（P3）** | Trae/Qoder 查重依赖 JWT uid / userId；令牌不是 JWT 或缺少 uid 时重复扫码会建重复账号 | 静态确认 |
| L-09 | **LOGIC-21（P3，待确认）** | Qoder `claimCampaign` 的 `Origin` 用 `region.api` 而不是官网 `region.web` | 静态确认；需真实客户端抓包确认服务端是否校验 |
| L-10 | **LOGIC-22（P3）** | 豆包 `collectTasks` 只识别 `tasks/campaigns/milestones`，上游结构变化会退化为「无每日签到任务」 | 静态确认；已有 digest 但无告警 |
| L-26 / F-11 | **LOGIC-23（P3）** | `api()` 把 HTTP 200 但非 JSON 的响应当成成功对象 `{error}` 继续渲染，可能触发 undefined | 静态确认 |
| F-08 | **UI-09（P3）** | 右键菜单隐藏有 130ms 延迟，快速重开时旧定时器可能把新菜单隐藏 | 静态确认：`hideCtx` 未清理旧 timer |
| F-12 | **UI-10（P3）** | 退出登录未清理 `recentSign` / `traeBackfilled`，换账号登录可能短暂沿用旧乐观状态 | 静态确认 |
| F-10 / L-25 / L-24 / S-11 | **UI-11（P3）** | 豆包「本次」列直接拼接 `lastCredit`；`esc()` 不转义单引号 | 当前值是数字/属性用双引号，风险低；建议统一 `fmt/esc` |
| F-05 / F-06 / F-13 | **UI-12（P3）** | 排序 `th` 加 `role=button` 会覆盖 `columnheader` 语义；Tab 缺 `aria-controls/labelledby`/方向键；缺 `<main>`/跳转链接 | 静态确认 |
| S-04 | **SEC-10（P2 低）** | `guardAdmin` 对所有管理 API 先查登录失败桶，共享 NAT 下密码攻击者锁 IP 会连带持有有效会话的管理员 | 静态确认 |
| S-16 / S-17 / S-18 | **SEC-11（P3 低）** | `/cron` 未配置口令时回显配置状态；顶层 catch 返回 `e.message`；页面无 `noindex` | 静态确认；均为低敏信息泄露 |
| S-13 / S-14 / S-19 | **SEC-12（P3 低）** | 邮件 fromName 只去换行；CSV 未防公式注入；通知正文含账号备注/错误 | 当前风险低，属加固项 |
| S-05 | **SEC-13（P2 低）** | 不支持 `MASTER_KEY` 轮换/多版本密钥，换钥即全部记录不可解 | 静态确认；README 仅警告「丢了只能重扫」 |
| R-10 / R-11 / R-15 / R-16 | **REL-04~07（P3）** | `scheduled` 无 try/catch；`markFreshFailures` 抛错会跳过通知；通知无重试；上游无熔断 | 静态确认；R-11 实际仍会记录 `notifyError` |
| P-01 / P-02 / P-03 / P-08 / P-11 | **PERF-05 / PERF-13~16（P2/P3）** | O(n) 解密、旧 metadata 重复解密、Qoder 每账号读机器身份、整月统计读改写、前端每次渲染重绑事件 | 静态确认 |
| M-01 / M-02 / M-12 | **MAINT-01~05（P3）** | 单文件、四套 fetch 重复、死代码（`selfRunOne`、`bjHour`、模块 `scheduled`、`scheduledRun`/`SELF_ORIGIN`、`perAccountOverride` 无实际入口） | 已用 grep 确认 |

#### 部分成立 / 需要修正

| 上传结论 | 核实结果 |
| --- | --- |
| L-19：`buildStats` 平台汇总包含已删除账号，口径不一致 | **代码行为属实，但有注释说明是有意为之**：「已删除账号不参与排行（历史日汇总仍保留）」。排行榜排除了删除账号，平台/日汇总保留历史；这是产品口径选择，不应算 Bug。若希望平台汇总也排除，需要改统计规则。 |
| S-09：`MASTER_KEY` 无强度校验 | **部分不成立**：代码强制 32 字节 base64；「随机性」本身无法在运行时校验。真正缺的是 `ADMIN_TOKEN` / `CRON_SECRET` / `INTERNAL_SECRET` 的最小长度校验。 |
| P-05：统计页最多 24 次月读 | **估算偏小**：180 天最多跨 7 个月 × 4 平台 = 28 次月键读，再加 4 次 delta list + 4 次账号 list。 |
| S-21：`requireAdmin` 错误文案区分「未配置」和「密码不正确」 | **代码属实，但外部不可达**：外部请求先经过外壳 `guardAdmin`，模块 `requireAdmin` 只在内存转发时使用；不会向未鉴权用户暴露。 |
| R-11：`markFreshFailures` 失败时「既不通知也不记录」 | **部分不成立**：`runAll` 的 catch 会把错误写进 `result.notifyError`；只是不会发通知。 |
| 文件 481 KB / 10,146 行 | 当前仓库约 470 KB / 10,145 行；上传报告基于粘贴文本，略有差异。 |

#### 不成立 / 已过期

| 上传结论 | 核实结果 |
| --- | --- |
| 「无测试」 | **不成立**：仓库有 `tests/unit`（30 项）与 `tests/integration`（37 项），共 67 项，全部通过。 |
| 「无 CI」 | **不成立**：`.github/workflows/test.yml` 在 Node 22/24 上跑 `node --check`、lint、test。 |
| 「无 lint/format 配置」 | **部分不成立**：有 `eslint.config.mjs`、`eslint.page.config.mjs`、`scripts/lint-page.mjs`；没有 Prettier。 |
| 「没有 wrangler 配置示例」 | **不成立**：仓库有 `wrangler.jsonc`，包含 KV、3 条 Cron 和可选 `LOGIN_LIMITER`。 |
| F-07：全局 Esc 隐藏弹窗绕过 `uiModal` cleanup，可能残留监听 | **不成立**：`uiModal` 自己在打开时注册了 `keydown` 监听；全局监听先隐藏，随后 `uiModal` 的 `onKey` 仍会执行 `close()`/`cleanup()`。除非事件传播被阻止，否则不会残留。 |
| S-15：`note.innerHTML` 使用 `location.origin` | **不成立**：`location.origin` 写在 `el.textContent`；`note.innerHTML` 是固定文案。 |
| L-23：`lastRunOf` 跨年会按 `12-31` > `01-01` 排序 | **部分不成立**：`lastRunOf` 使用完整 ISO 字符串（含年份），跨年排序正确；只有表格「上次运行」列显示为 `MM-DD HH:mm` 后再按文本排序，跨年时才会错序。 |

> 结论：上传报告的**新发现质量较高**，尤其是豆包 Cookie 覆盖、Qoder 429 分类、异常状态丢失三项，已补进本报告；但其对仓库工程化现状的判断基于缺少上下文，不能直接采信。

### 0.2 对第二份上传报告（《签到控制台 Worker 审查报告》）的核实结论

第二份报告与当前代码的整体判断一致，新增了两个已运行复现的 P1/P2 问题：**WorkBuddy 令牌不会在 401 时刷新**、**豆包 `clientVersion` 被冻结在账号记录里**。

#### 确认并已整合

| 上传章节 | 本报告编号 | 结论 | 证据 |
| --- | --- | --- | --- |
| §1.3 | **LOGIC-30（P1 中高）** | WB accessToken 非 JWT 时 `jwtExp=0` 被当成永久可用；上游 401/403 没有「刷新→重试」 | **已运行复现**：不透明令牌和 JWT 令牌在 401 时 `refreshCalls=0`，最终 `state:"error"` |
| §1.5 | **LOGIC-31（P2 中）** | 豆包把 `clientVersion` 写进账号记录，升级 `UPSTREAM_VERSIONS` 后老账号仍发旧版本号 | **已运行复现**：账号里存 `1.0.0-old`，请求参数 `pc_version` 仍是 `1.0.0-old` |
| §1.6 | LOGIC-16 | `handleRunOne` 异常状态被 `trackFailStreak` 覆盖 | 见 4.12 |
| §1.7 | DOC-01 / MAINT-02 | `/cron?key=` 注释漂移；模块 `scheduled`/`scheduledRun`/`/cron` 是死代码 | 见 DOC-01 与 7.8 |
| §2.3 | **SEC-14（P3）** | IPv6 /64 轮换可绕过按 IP 限流；`nvSeal` 没有 AAD；Trae 登录 trace 缺失时回落到 latest | 静态确认 |
| §3.1 | **LOGIC-32 / LOGIC-37（P2）** | `trackFailStreak` 在账号锁外执行「读最新→写回」；KV 锁是 best-effort，边缘缓存 + 非原子 get/put 可能让并发调用同时进入临界区 | 静态确认；建议把 `failStreak` 挪进 `runSigninLocked` 锁内；严格一致性用 Durable Object |
| §3.2 | **LOGIC-33（P3）** | Qoder `ACTION_PRIORITY` 包含 `VIEW_DETAILS`，但 `isClaimableRow` 已排除营销行，优先级项是死逻辑 | 静态确认 |
| §3.2 | **LOGIC-34（P3）** | 豆包 `already` 分支把活动奖励额度写进 `lastCredit`，信息弹窗显示为「本次到账」 | 静态确认；该值不一定是实际到账余额 |
| §3.2 | **LOGIC-35（P3）** | WB `refreshTokens` 只在 HTTP 401/403 标记 `fatal`；HTTP 200 + 业务错误码不会判 `token_dead` | 静态确认；是否常见取决于上游返回形态 |
| §3.3 | **LOGIC-36（P3）** | 统计把 `skipped` 算成功，可能抬高成功率；`summary.month` 实际是 `min(days,30)` 天，7 天范围时只有 7 天 | 静态确认；`STAT_OK` 含 `skipped`，`last30 = dayRows.slice(-30)` |
| §4.2 | **PERF-18（P2）** | 自请求调用自身公网 URL，依赖 `WORKER_URL`/KV origin；workers.dev 同 zone 自请求存在 1042/绕过风险 | 建议评估指向自身的 Service Binding (`env.SELF.fetch`) |
| §4.3 | **PERF-19（P2）** | KV 写入放大：双层锁 + 多次 `putAccount` + 统计锁；免费版 1000 写/日 | 单账号约 7~10 次写；四平台合计约 100 个活跃账号的一轮就可能接近上限 |
| §4.5 | **PERF-20（P2 低）** | 三轮 Cron 都发通知；未开 `onlyOnFailure` 的 QQ/Telegram 每天 3 条，QQ 主动消息默认上限也是 3 条 | 成功消息可能把 QQ 额度用光，失败通知反而发不出 |
| §5 | **UI-13~UI-16（P2/P3）** | 通知配置加载前保存会关渠道；操作列 7 个按钮过挤；删除与签到同排；缺 Cron 运行状态；hover-only 说明；登录文案与 Cookie 不一致；内联样式 | 静态确认 |
| §6 | **MAINT-06~08（P3）** | 接口命名不一致（`accounts/remove` vs `remove`、`inspect` vs `info`）；`requireAdmin`/`checkAdmin`、`nvB64`/`b64encode`、`nvKey`/`_deriveKey` 重复；`__test` 具名导出需部署验证 | 静态确认 |

#### 需要修正/不成立

| 上传结论 | 核实结果 |
| --- | --- |
| 「单文件约 6000 行」 | 当前约 10,145 行；报告可能基于较早版本或只统计了业务代码。 |
| 「无类型、无 lint」 | **部分不成立**：仓库有 ESLint（`eslint.config.mjs`、页面 ESLint），没有 TypeScript/JSDoc 与 Prettier。 |
| 「前端完全没有测试」 | **部分成立**：前端确实没有 E2E/组件测试；但后端已有 67 项测试，包含 `tally`、`summarizeResult`、`buildStats`、会话、加密、锁等纯函数/集成覆盖。报告建议的「至少补纯函数单测」已经部分完成。 |
| 「二三十个账号就可能触顶 1000 写/日」 | **估算偏保守**：单账号约 7~10 次写，主要是每轮首签；四平台合计约 100 个活跃账号的一轮可能接近上限。多轮跳过分支、失败计数、通知去重会继续消耗。 |
| 「self-fetch 会 1042 / 绕过 Worker 打到源站」 | **未在当前部署复现**：这是 Cloudflare 同 zone/workers.dev 自请求的历史风险，取决于路由与部署方式；作为可靠性风险成立，建议用 Service Binding 消除不确定性。 |
| 「`__test` 具名导出可能让部分运行时部署报错」 | **未验证**：Workers 支持具名导出；`__test` 是普通对象，是否会当成入口点取决于运行时版本/校验规则。部署前用真实 `wrangler deploy` + 访问验证一次。 |
| 「QQ 每天 3 条」 | **属实**：`QQ_DAILY_LIMIT` 默认 3；若三条都被成功汇总占用，后续失败通知会被跳过。 |

---

## 1. 项目概览

### 1.1 架构

单文件 Cloudflare Worker，五个逻辑层：

```
worker.js
├─ 0. 共享工具          编码 / HKDF+AES-GCM / KV 锁 / 并发池 / 会话 / 限流
├─ 1. 平台共用管道       makePlatformKit：账号存储、列表、改名删除、
│                       单账号/分片批量、统计、Cron、模块路由鉴权
├─ 2. Trae 模块          P-256 设备签名、抖音扫码授权、积分签到/余额
├─ 3. WorkBuddy 模块     扫码授权、令牌轮换、daily-checkin（国内/国际）
├─ 4. Qoder 模块         设备授权 PKCE、活动领取、设备身份
├─ 5. 豆包模块           Cookie 登录、活动查询、可选 claim
└─ 6. 外壳               绑定适配、路由分发、控制台页面、统计、通知
```

关键设计：

- 一个 KV 命名空间，按 `trae:` / `wb:` / `qoder:` / `doubao:` 前缀隔离。
- 账号记录 AES-GCM 加密，HKDF 按平台派生密钥；v2 记录把 KV key 作为 AAD。
- 批量签到采用「父调用分片 → 自请求子调用」模式，每片最多 6 个账号，父调用 2 片并发。
- 单账号 / 批量 / Cron 共用账号级 KV 锁，令牌轮换后 `reloadIfRotated` 兜底。
- 每次签到结果写 `stat:YYYY-MM`，统计页只读 KV，不再请求平台。

### 1.2 规模与部署

| 项目 | 数值 |
| --- | --- |
| `worker.js` | 约 10,145 行 / 约 470 KB |
| 页面资源 | CSS + JS 约 100,130 字符（源码常量，运行时拆成 `/app.css`、`/app.js`） |
| 打包体积（dry-run） | 446.72 KiB / gzip 123.84 KiB |
| 运行时依赖 | 0（全部使用 Web 标准 API） |
| 开发依赖 | eslint、miniflare、wrangler |
| 测试 | 67 项（30 单元 + 37 集成），全部通过 |
| Cron | 北京 08:10 全量 / 08:40 补跑 / 10:20 只跑 Qoder |

---

## 2. 验证记录（真实执行结果）

### 2.1 静态检查与测试

```
$ npm run lint
> eslint worker.js tests && node scripts/lint-page.mjs
页面 JS ESLint 通过（100130 字符）

$ npm test
ℹ tests 67
ℹ pass 67
ℹ fail 0
ℹ duration_ms 90942.684

$ npx wrangler deploy --dry-run
Total Upload: 446.72 KiB / gzip: 123.84 KiB
env.KV (0000...)          KV Namespace
env.LOGIN_LIMITER (10 requests/60s)  Rate Limit
```

### 2.2 严格 `no-undef` 扫描页面 JS

项目现有的 `eslint.page.config.mjs` 为了兼容模板字符串，关闭了 `no-undef`。我用一份临时严格配置（补充浏览器全局）重扫 `.wrangler/page-lint.js`：

```
2165:85  error  'prefix' is not defined  no-undef
✖ 1 problem (1 error, 0 warnings)
```

对应源码：[worker.js](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9073-L9088)。这是页面脚本里**唯一**的真实未定义引用。

### 2.3 定向运行时复现

用项目自带 Miniflare harness（真实 KV + 真实 Worker 路由）执行：

| 场景 | 结果 |
| --- | --- |
| WB 账号 `cooldownUntil = now + 30min`，调用 `/wb/api/run-one` | 返回 `state: "checked"`，`daily-checkin` 被调用 1 次；冷却未生效 |
| 边缘限流 `2/60s`，连续 8 次 `GET /api/ping` 携带错误 `X-Admin-Token` | 无一次 429；随后正确密码登录仍返回 200 |
| 7 个 Trae 账号，`INTERNAL_SECRET=""`、`SESSION_SECRET` 已配置，调用 `/trae/api/run` | `checked 1 + already 5 + busy 1`，第 7 个账号未执行 |
| 同上，但配置 `INTERNAL_SECRET` | `checked 2 + already 5`，7 个账号全部执行 |
| 豆包已有账号，`POST /doubao/api/cookie` 提交一个失效 Cookie | HTTP 422；KV 中已变成 `sessionid=NEW_BAD`，旧 `OLD_GOOD` 丢失，`lastState=token_dead` |
| 豆包已有账号（同 sessionid），`POST /doubao/api/add` 提交失效 Cookie | HTTP 422；旧 Cookie 被覆盖；`kind/autoClaim` 仍是旧值 |
| 豆包重复添加（有效 Cookie），提交 `kind=work, autoClaim=true` | HTTP 200；返回与 KV 仍是 `kind=doubao, autoClaim=false` |
| Qoder 活动列表返回 HTTP 429，调用 `/qoder/api/run-one` | HTTP 200；`state:"error"`（不是 `rate`），同时写入 `cooldownUntil` |
| WB 账号使用不透明 accessToken，上游 status/checkin 返回 401 | `state:"error"`，`refreshCalls=0`；没有刷新令牌再试 |
| WB 账号使用未过期 JWT，上游 status/checkin 返回 401 | 同上：`state:"error"`，`refreshCalls=0` |
| 豆包账号记录里 `clientVersion=1.0.0-old` | 请求参数 `pc_version` 实际发送 `1.0.0-old`，升级 `UPSTREAM_VERSIONS` 对它无效 |

复现脚本为临时文件，未写入仓库。两份上传报告中的关键新发现均经过代码或运行核实；其余差异见 0.1、0.2 与 8.4。

---

## 3. 安全审查

### 3.1 已有防护（值得保留）

| 项目 | 实现 | 评价 |
| --- | --- | --- |
| 会话 | `__Host-sid`、HttpOnly、Secure、SameSite=Strict、Path=/、12h Max-Age | 良好 |
| 会话签名 | HMAC-SHA-256，payload 含 `iat/exp`，拒绝非规范 base64url | 良好 |
| 全局吊销 | `/api/logout` 写 `session:floor`，旧会话 `iat < floor` 失效 | 良好（见 SEC-06） |
| 密码入口收敛 | 只有 `/api/ping` 接受 `ADMIN_TOKEN` 本身；其它接口只认会话或内部令牌 | 良好（见 SEC-01 绕过） |
| 内部令牌 | HMAC 绑定 `method + path + exp`，60 秒，不再传 `INTERNAL_SECRET` 明文 | 良好 |
| 账号加密 | HKDF + AES-GCM，v2 用 KV key 作 AAD，防止账号间挪用密文 | 良好 |
| 敏感字段 | 列表只下发白名单字段；`hasKeys` 只报布尔；Cookie/令牌/私钥不出站 | 良好 |
| 诊断裁剪 | `sanitizeInspect` 去 `authorization/cookie/token/secret/password/credential/privatekey` | 良好（见 SEC-02） |
| 输入限制 | 请求体 1MB、Cookie 8KB、标签 40 字、region 白名单、Bark 公网 https 校验 | 良好（见 SEC-04） |
| SSRF | Trae 回调 host/port 白名单；Bark 私网/回环/常见绕过域名拦截；通知不跟随重定向 | 良好（见 SEC-07） |
| 安全头 | CSP、HSTS、XFO、COOP/CORP、Referrer-Policy、Permissions-Policy、nosniff | 良好 |
| XSS | 页面无内联脚本/事件属性；动态文本经 `esc()`/`textContent`；CSV 不导出账号名 | 良好 |
| 暴力破解 | KV 失败计数 + 可选边缘限流；Cron 独立 `CRON_SECRET` | 良好（见 SEC-01/10） |
| 依赖 | 无运行时第三方依赖；CI 跑 Node 22/24 | 良好 |

### 3.2 问题清单

#### SEC-01（P0 高）登录限流可被 `GET + 请求头` 绕过

**位置**：[worker.js#L9831-L9864](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9831-L9864)，限流实现 [worker.js#L5170-L5228](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5170-L5228)。

**现象**：`/api/ping` 只在 `method === 'POST' && pwd` 时调用边缘限流和 `recordLoginFailure`；但 `isPassword` 同时接受 `X-Admin-Token` / `Authorization` 请求头。攻击者用：

```
GET /api/ping
X-Admin-Token: <猜测值>
```

即可逐次验证密码，不触发边缘限流、不写入 KV 失败桶。正确密码还会直接签发会话 Cookie。

**复现**：边缘限流配置 `2 requests/60s`，8 次错误 GET 请求头均返回 401，无 429；随后正确 POST 登录返回 200。

**影响**：`ADMIN_TOKEN` 可被在线暴力猜测，边缘限流与 KV 锁定均失效。若密码强度不足，存在后台完全失守风险。

**建议**：
1. 把「本次请求是否提交了密码候选」与「是否只是 Cookie 会话探测」分开：
   - 纯 Cookie 探测（无 body.password、无 `X-Admin-Token`/`Authorization`）不计失败；
   - 任何 body 密码或请求头密码候选，无论 GET/POST，都先走边缘限流 + KV 限流；
   - 失败后 `recordLoginFailure`。
2. 补测试：`GET + 错误 X-Admin-Token` 连续 N 次应 429；`GET + 空 Cookie` 不应污染失败桶。
3. 建议同时强制 `ADMIN_TOKEN` 最小长度（如 16/24 字符）并在启动/登录时提示。

#### SEC-02（P1 中）诊断回显的黑名单不完整

**位置**：[worker.js#L266-L285](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L266-L285)。

`sanitizeInspect` 只过滤 `authorization|cookie|token|secret|password|credential|privatekey`。以下字段名不在黑名单：

- `sessionId` / `session_id` / `session`
- `csrf` / `csrfToken`
- `openid` / `open_id`（属于用户标识，不是密钥，但属于 PII）
- `email` / `uid`

目前 Inspect 返回的是活动/账户结构，出现这些字段的概率不高，且接口仅管理员可用；但一旦上游新增 `sessionId` 字段，诊断页会把它回显到浏览器。

**建议**：黑名单补充 `session|csrf|openid|email|uid|phone`，或改为「只保留白名单字段 + 数值/布尔」；补充单测覆盖这些键名。

#### SEC-03（P2 低）v1 密文没有 AAD，历史记录存在互换风险

**位置**：[worker.js#L317-L337](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L317-L337)。

新写入均为 v2（AAD 绑定 KV key），但旧 v1 记录仍可读取且不带 AAD。拥有 KV 写权限的人可以把 v1 账号密文从 A 键挪到 B 键，从而让 B 账号使用 A 的登录态。

**影响**：需要 KV 写权限，威胁模型较低；但属于「加密完整性」缺口。

**建议**：在列表/读取时对 v1 记录做一次「读后重写为 v2」的渐进迁移；或在下一个大版本停止支持 v1。

#### SEC-04（P2 低）未鉴权 `/api/ping` 会先读完整个 chunked 请求体

**位置**：[worker.js#L4911-L4920](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4911-L4920)；外壳只检查 `Content-Length`：[worker.js#L9760-L9764](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9760-L9764)。

`readBody` 先 `await request.text()` 再按 UTF-8 字节数判断是否超过 1MB。带 `Transfer-Encoding: chunked` 的请求可以绕过 `Content-Length` 预检，让 Worker 先把大请求体读进内存再丢弃。`/api/ping` 在鉴权前就会调用 `readBody`。

**影响**：低烈度的资源消耗/DoS；Cloudflare 本身有 100MB 请求体上限与边缘防护。

**建议**：登录等公开接口先按 `Content-Length` + `Content-Type` 做快速拒绝；或使用流式读取并在累计超过 1MB 时立即中止；`/api/ping` 可只接受小 JSON。

#### SEC-05（P2 低）通知错误可能回显 Telegram Bot Token

**位置**：[worker.js#L5760-L5769](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5760-L5769)。

Telegram 的 Bot Token 在 URL path 中。若 `fetch` 发生网络错误，Node/Workers 的错误消息可能包含完整 URL；这些错误会进入 `notifyRun` 的 `errors`，再出现在 `/api/run-all` 响应、页面 toast 或 `/cron` 响应里。

**影响**：仅管理员可见，但 Token 会进入浏览器 DOM/日志，属于不必要的暴露。

**建议**：发送前对错误信息做脱敏（把 `/bot<token>/` 替换为 `/bot***/`）；或捕获后只返回状态码/简短原因。

#### SEC-06（P2 低）登出是全局吊销，且跨 isolate 最多延迟 60 秒

**位置**：[worker.js#L5105-L5130](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5105-L5130)。

任一端点 `/api/logout` 会写全局 `session:floor`，所有设备/浏览器会话立即失效（文档已注明「全局吊销」）。`sessionFloor` 每 isolate 缓存 60 秒，叠加 KV 传播延迟，其他 isolate 上的旧会话最多还能用约 2 分钟。如果 `revokeSessions` 的 KV put 失败，只有当前 isolate 的内存水位生效，其他 isolate 的旧会话仍可用，直到 KV 恢复或会话自然过期。

**建议**：如果希望「退出当前设备」而不是全局，增加会话 ID/设备维度；否则把退出确认文案改为「退出后所有设备/浏览器的登录会话都会失效」，并在 README 的会话章节写明全局吊销、KV 写失败兜底与约 2 分钟传播窗口。缓存 60 秒可接受，但建议在文档中写明。

#### SEC-07（P2 低）Bark SSRF 校验不解析 DNS

**位置**：[worker.js#L5836-L5883](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5836-L5883)。

已拦截字面量私网 IP、IPv6 内网、`localhost`、`nip.io` 等；但一个公网域名可以在 DNS 层解析到内网地址（DNS rebinding）。Workers 一般无法访问 Cloudflare 内网，风险较低，且 Bark 服务器仅管理员可配。

**建议**：如需更强保证，解析 A/AAAA 后再校验一次（Workers 可用 DNS over HTTPS），或在文档中说明该限制。

#### SEC-08（P2 低）敏感配置的明文元数据

**位置**：[worker.js#L441-L459](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L441-L459)、[worker.js#L511-L524](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L511-L524)。

账号密文是加密的，但 KV metadata 里保存了 `label`、`lastMsg`、余额/积分等公开字段。`lastMsg` 可能包含上游错误原文；`stat:` 里也保存了账号备注。它们不是密钥，但属于隐私数据，且不享受 AES-GCM 保护。WB 登录状态 `wb:login:<state>` 也是明文（只含 region/时间，敏感度低），应在数据存储说明中一并列出。

**建议**：接受该设计（列表免解密是性能关键），但在 README 的「数据存储」一节明确说明；不要把 token 类文本写进 `lastMsg`。

#### SEC-09（P3 低）密钥长度/强度未校验

`ADMIN_TOKEN`、`CRON_SECRET`、`INTERNAL_SECRET` 未做最小长度校验；用户可以配置 `CRON_SECRET=a`。`MASTER_KEY` 有严格 32 字节校验，`SESSION_SECRET` 没有。

**建议**：在启动或首次请求时校验最小长度（如 16/24 字符），不合格时在 `/api/version` 或日志中给出警告；README 明确生成命令。

#### SEC-10（P2 低）登录失败锁会连带影响持有有效会话的同一 IP

**位置**：[worker.js#L5251-L5263](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5251-L5263)、[worker.js#L5173-L5189](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5173-L5189)。

`guardAdmin` 对**所有**管理 API 先执行 `checkLoginRate`。如果某个 IP 因密码错误被锁 10 分钟，该 IP 上持有有效会话的管理员也会收到 429。共享 NAT / 公司出口 / 代理 IP 下，攻击者可以用错误密码把管理员一起锁死。

**建议**：登录失败锁只作用于 `/api/ping` 等「提交密码」的入口；会话接口只校验会话，不读密码失败桶。或至少把「有有效会话」作为放行条件。

#### SEC-11（P3 低）少量配置/错误信息可被未鉴权方观察

| 位置 | 现象 | 建议 |
| --- | --- | --- |
| [worker.js#L5230-L5238](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5230-L5238) | `/cron` 未配置 `CRON_SECRET` 时返回「未配置 CRON_SECRET」 | 统一返回 401/500 通用文案，配置状态只写日志 |
| [worker.js#L10098-L10100](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L10098-L10100) | 顶层 catch 把 `e.message` 返回给调用方，可能包含 KV/加密错误细节 | 管理接口返回通用文案；细节写 `console.error` |
| [worker.js#L9303-L9315](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9303-L9315) | 页面没有 `robots noindex` / `X-Robots-Tag` | 加 `<meta name="robots" content="noindex">` 和响应头 |
| [worker.js#L5699-L5735](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5699-L5735) | `/api/notify` 回显 `chatId`、`appId`、`openid`、收发邮箱 | 密钥已脱敏，标识符仅管理员可见；可接受，若要更严格改为布尔/掩码 |

#### SEC-12（P3 低）跨边界文本与邮件头加固

- 邮件 `fromName` 只去掉了换行（[L5914-L5916](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5914-L5916)），仍可包含 `"`、`<`、`,`；虽然走 Cloudflare JSON API 而非原始 SMTP，仍建议限制为安全字符集。
- CSV 导出（[L8465-L8486](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8465-L8486)）当前只导出日期/数字/平台名，没有公式注入风险；若以后加入备注，需要对 `= + - @` 开头的单元格做转义。
- 通知正文包含账号备注与上游错误（[L5975-L6053](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5975-L6053)），会发往第三方渠道；可考虑「隐藏备注」开关。

#### SEC-13（P2 中，运维风险高）`MASTER_KEY` 轮换会锁死全部记录，且没有迁移工具

**位置**：
- 主密钥导入/派生：[worker.js#L289-L337](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L289-L337)
- 通知配置/QQ token 的独立加解密：[worker.js#L5594-L5622](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5594-L5622)、[L5773-L5806](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5773-L5806)
- 会话密钥回退：[worker.js#L5082-L5093](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5082-L5093)
- 通知配置严格读取：[worker.js#L5635-L5643](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5635-L5643)
- 损坏记录处理：[worker.js#L799-L851](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L799-L851)

**当前只有一把 `MASTER_KEY`，没有双密钥回退、没有重新加密接口、没有密钥版本字段**。直接更换后：

| 数据 | 后果 |
| --- | --- |
| `trae/wb/qoder/doubao:acct:*` | 全部无法解密；`getAccount` 抛异常，列表标成 `broken`（UI 不展示），签到/信息/改名全部失败 |
| `trae:login:*` / `qoder:login:*` / `qoder:machine:*` | 登录会话与设备身份无法解密，需重新扫码/重新配置 |
| `notify:config` | `loadNotifyConfigStrict` 返回 409，无法保存新配置；UI 回落到环境变量默认值 |
| `notify:qq_token` | 缓存失效，需要重新换 token（可自动恢复） |
| `stat:*` / `statd:*` / `deleted:*` / `lock:*` / `ratelimit:*` / `__self_origin__` | 明文，不受影响；历史统计和备注标签仍保留 |
| 会话 Cookie | 若配置了 `SESSION_SECRET`，不受影响；若只靠 `MASTER_KEY` 回退，换钥会让所有会话失效 |

**用户实际体验**：账号从列表「消失」（因 LOGIC-08 不展示 broken），Cron 每轮报 decrypt error；只能逐个删除（需要知道 id）再重新扫码。账号多时这是小时级的人工恢复，且会丢失所有令牌。

**建议的迁移方案（需要新增代码，当前没有）**：

1. **备份**：先导出 KV（至少 `trae:/wb:/qoder:/doubao:/notify:` 前缀）并保存旧 `MASTER_KEY`；暂停 Cron/手动签到。
2. **双密钥**：新增 `MASTER_KEY_NEW`（或 `MASTER_KEY_V2`），保留旧 `MASTER_KEY`；给密文加 `k` 版本字段（例如 `{v:2,k:2,...}`），`_openRecord` 先试当前密钥、失败再试旧密钥。
3. **重新加密**：提供管理员专用 `/api/rekey` 或本地 Node 脚本（用 KV REST API），支持 dry-run、计数、可重入：
   - `trae:/wb:/qoder:/doubao:acct:*`：用旧钥解密，用新钥重新 seal，AAD 仍用原 KV key；保留 metadata。
   - `trae:login:*`、`qoder:login:*`、`qoder:machine:*`：同样按原 key 作 AAD 重加密。
   - `notify:config`：用 `nvSeal` 重新加密；`notify:qq_token` 用 `notify/v1/qq-token` info 重加密。
   - 不触碰 `stat:*`、`statd:*`、`deleted:*`、`lock:*`、`ratelimit:*`、`__self_origin__`。
4. **切换**：全部成功后移除旧钥；`/api/version` 返回 `masterKeyVersion`（不含密钥）。
5. **测试**：旧钥回退、新写入、重复执行幂等、损坏记录跳过、通知配置 409 行为。
6. **文档**：写一份「换钥 Runbook」：备份 → 维护窗口 → rekey → 验证列表/通知 → 移除旧钥 → 回滚方法（恢复 KV + 旧钥）。

**如果暂不实现**：至少在 README 用醒目段落写明「不要直接更换 `MASTER_KEY`；更换会导致所有账号需重新扫码，当前无迁移工具」，并把密钥存入密码管理器。不要只写「丢了只能重扫」——用户可能理解为「可以随时换」，实际是**不可逆的批量失效**。

#### SEC-14（P3 低）限流粒度、通知密文 AAD 与登录会话回落

| 问题 | 位置 | 说明/建议 |
| --- | --- | --- |
| KV 登录限流是「读 → 改 → 写」非原子 | [L5207-L5221](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5207-L5221) | 并发请求可能同时读到旧计数，少计失败次数；建议依赖边缘限流，或改为 Durable Object/队列。**强烈建议在 README 部署章节把 `LOGIN_LIMITER` 写成默认/推荐配置**（`wrangler.jsonc` 已给出 `ratelimits` 示例，部署时需替换 `namespace_id`） |
| IPv6 用户可轮换 /64 内地址绕过按 IP 限流 | [L5173-L5189](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5173-L5189) | `ratelimit:login:<ip>` 用完整 IP；建议对 IPv6 归一化到 /64 再计数，或依赖边缘限流 |
| 通知配置 `nvSeal` 没有 AAD，和账号 v2 不统一 | [L5594-L5622](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5594-L5622) | 只有 `notify:config` 一个键，互换价值低；如追求一致性可改成 `_sealRecord(..., 'notify:config')` |
| Trae 登录 trace 缺失时回落到 `login:latest` | [L2311-L2315](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2311-L2315) | 单管理员场景风险低；同一浏览器同时发起两次扫码可能串会话。建议回调必须带 trace，找不到就报错 |
| `export const __test` 作为具名导出 | [L10126-L10146](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L10126-L10146) | 当前 `wrangler deploy --dry-run` 通过；部分运行时版本可能把具名导出当作入口点。建议真实部署后访问 `/health` 验证，或把测试导出放到独立入口 |

---

## 4. 逻辑正确性

### 4.1 LOGIC-01（P0 高）自请求签名回退链断裂：`INTERNAL_SECRET` 为空 + `SESSION_SECRET` 已配置

**位置**：
- 平台 env 构造：[worker.js#L4833-L4893](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4833-L4893)
- 自请求签名密钥：[worker.js#L5001-L5018](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5001-L5018)
- 自请求验签：[worker.js#L5020-L5033](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5020-L5033)
- 分片执行：[worker.js#L644-L667](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L644-L667)
- 批量降级：[worker.js#L706-L763](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L706-L763)

**根因**：

```
internalSecret(env) = INTERNAL_SECRET || SESSION_SECRET || ADMIN_TOKEN
```

- 模块内 `kit.selfRunBatch()` 用的是**平台 env**（`traeEnv`/`wbEnv`/`qoderEnv`/`doubaoEnv`），这些对象只透传了 `INTERNAL_SECRET`、`ADMIN_TOKEN`、`CRON_SECRET`，**没有透传 `SESSION_SECRET`**。
- 外壳 `verifySelfToken(env, request)` 用的是**完整 env**，当 `INTERNAL_SECRET` 为空、`SESSION_SECRET` 有值时，验签密钥是 `SESSION_SECRET`。
- 模块用 `ADMIN_TOKEN` 签名，外壳用 `SESSION_SECRET` 验签 → 401。
- `handleRun` 收到 401 后只允许**一个分片**本地兜底，其余分片全部标记 `busy`。

**复现结果**（7 个 Trae 账号）：

```
INTERNAL_SECRET="" + SESSION_SECRET set:
  checked 1 / already 5 / busy 1   ← 第 7 个账号未执行
INTERNAL_SECRET set:
  checked 2 / already 5            ← 7 个账号全部执行
```

**影响**：README 将 `INTERNAL_SECRET` 描述为「建议配置」、`SESSION_SECRET` 为「可选」，并声称「不配 `INTERNAL_SECRET` 时自动改用 `SESSION_SECRET` / `ADMIN_TOKEN` 签名」。实际只要用户按推荐配置了 `SESSION_SECRET` 而没配 `INTERNAL_SECRET`，**每平台超过 6 个账号的部分永远轮不到执行**，且 UI 只显示「待处理」而不是明显错误。

**现有测试为什么没发现**：`tests/integration/platform-trae.test.mjs` 的「未配置 INTERNAL_SECRET」用例只放了 1 个账号，本地兜底足以让它通过；没有断言自请求确实成功。

**建议**（任选其一，推荐 1+2）：
1. 在四个 env 构造器里补 `SESSION_SECRET: env.SESSION_SECRET`，同时补 `RUN_BUDGET_MS`（见 LOGIC-03），保证模块与外壳使用同一密钥来源。
2. 或者把 `internalSecret` 改成只使用 `INTERNAL_SECRET || ADMIN_TOKEN`，并同步修改 README，不再宣称 `SESSION_SECRET` 回退。
3. 增加集成测试：`INTERNAL_SECRET=''`、`SESSION_SECRET` 有值、7 个以上账号，断言无 `busy` 且所有账号都有结果。
4. 建议在 `/api/version` 或首页显示「当前自请求密钥来源」，便于排查。

### 4.2 LOGIC-02（P1 中高）WorkBuddy 冷却只写不读

**位置**：[worker.js#L2684-L2700](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2684-L2700)，429 写入冷却在 [worker.js#L2790-L2794](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2790-L2794)。

`signinOne` 开头只判断「今天已签」和令牌，没有判断 `acct.cooldownUntil`。对比其他平台：

- Trae：[worker.js#L1476-L1479](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L1476-L1479)
- Qoder：[worker.js#L3618-L3620](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3618-L3620)
- 豆包：[worker.js#L4375-L4377](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4375-L4377)

**复现**：账号 `cooldownUntil = now + 30min`，调用 `/wb/api/run-one`，仍返回 `checked`，并真实调用了 `daily-checkin`。

**影响**：
- 429 后的 30 分钟冷却无效，下一轮（含 08:40 补跑、用户手动点击）会继续打上游，可能延长限流或触发更严格的风控。
- UI 的 `tagWb` 也不显示冷却，用户看不到「限流中」。

**建议**：
1. `signinOne` 开头补：
   ```js
   if (!force && Number(acct.cooldownUntil || 0) > now) {
     return { id: acct.id, label: acct.label, state: 'cooldown',
              msg: `限流冷却中，约 ${Math.ceil((acct.cooldownUntil - now) / 60000)} 分钟` };
   }
   ```
2. `tagWb(a, now)` 增加 `cooldownUntil > now` 分支（参考 `tagTrae`）。
3. 补集成测试：预置冷却后断言上游 0 次调用。

### 4.3 LOGIC-03（P1 中）`RUN_BUDGET_MS` 实际被忽略

**位置**：读取在 [worker.js#L185-L189](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L185-L189)，但只被 `kit.handleRun` / `kit.scheduledRun` 调用；这两个函数收到的是**平台 env**，而四个 env 构造器没有透传 `RUN_BUDGET_MS`：[worker.js#L4833-L4893](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4833-L4893)。

**影响**：README 与 `.dev.vars.example` 宣传的 `RUN_BUDGET_MS` 无论怎么配，运行时始终是默认 240000ms。用户以为调大了预算，实际没有效果。

**建议**：四个 env 构造器补 `RUN_BUDGET_MS: env.RUN_BUDGET_MS`；补集成测试（设置很小的预算，断言 `busy` 结果出现）。

### 4.4 LOGIC-04（P1 中）Qoder「今日已领」在营销卡已领 + 权益卡不可领时会误判

**位置**：
- 签到判定：[worker.js#L3676-L3714](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3676-L3714)
- Inspect 判定：[worker.js#L3998-L4012](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3998-L4012)

当前逻辑：

```js
const claimed = rows.some((row) => isClaimedStatus(row.claimStatus));
const hasBenefitRow = rows.some((row) => /^(CLAIM_BENEFIT|DAILY_CHECKIN|SIGN_IN)$/i.test(row.actionType));
if (claimed) {
  if (hasBenefitRow) { lastState = 'already'; lastOkDate = today; }
}
```

`claimed` 只要**任意一行**是 CLAIMED（包括营销卡 VIEW_DETAILS），`hasBenefitRow` 只要**存在**权益行（哪怕该行是 EXPIRED/BLOCKED），就会判定「今日已签」。

**触发条件**：营销卡已领 + 权益卡已过期/被拦截 + 没有其他可领行。此时实际没有拿到任何 credits，但 UI/统计显示已签。

**建议**：把 `claimed` 改为「**权益行自身**已领」：

```js
const isBenefitRow = (row) => /^(CLAIM_BENEFIT|DAILY_CHECKIN|SIGN_IN)$/i.test(row.actionType);
const claimedBenefit = rows.some((row) => isBenefitRow(row) && isClaimedStatus(row.claimStatus));
```

Inspect 的 `checkedToday` 用同一个 `claimedBenefit`；补营销卡 + 过期权益卡的测试。

### 4.5 LOGIC-05（P2 中）统计状态会被后续轮次覆盖，可能把「已签日」降级为「其它」

**位置**：[worker.js#L534-L593](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L534-L593)，尤其 [L554-L561](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L554-L561)。

`recordStats` 对同一天同一账号的 `state` 采用「后写覆盖」，只有 `points` 取最大值。一次成功的 `checked` 之后，如果同一账号在强制重签/后续轮次返回 `wait`、`blocked`、`cooldown`、`available` 等中间状态，当天的统计状态会从「成功」变成「其它」，导致：

- 成功率下降；
- 积分仍保留（取 max），但「成功天数」减少；
- 与列表页的 `signedToday` 不一致。

注释说这是为了「暴露问题」，但代价是历史日成功率会随强制操作回退。

**建议**：状态优先级排序（`checked/already/skipped` > 中间态 > `error/token_dead`），或保留「当天是否曾成功」的独立标记；至少在 README 中说明强制重签会影响统计。

### 4.6 LOGIC-06（P2 低）统计口径混合单位

**位置**：[worker.js#L6246-L6427](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6246-L6427)；页面提示 [worker.js#L9517](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9517)。

Trae 是积分、WB 是 credits、Qoder 是 credits、豆包是「额度」。统计页把它们直接相加为「区间总积分 / 平台占比」。数值上可行，但业务含义不同，容易让用户误以为四种货币等值。

**建议**：在统计页明确「各平台单位不同，合计仅作数量参考」；或按平台分开展示，不提供跨平台总和；或在数据结构中带 `unit` 字段。

### 4.7 LOGIC-07（P2 低）连签最多只能显示约 90 天

**位置**：[worker.js#L466-L509](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L466-L509)。

`statStreaks` 只读当前月 + 前两个月（3 个 `stat:` 键），循环上限 400 天，但数据本身最多覆盖约 90 天。超过 90 天的连签会被截断。

**建议**：如需支持长连签，读 6~12 个月，或维护一个 `streak:<id>` 增量键；否则在 UI 上说明「最多统计 90 天」。

### 4.8 LOGIC-08（P3 低）损坏账号在列表中完全不可见

**位置**：列表返回 `broken/brokenIds`：[worker.js#L843-L851](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L843-L851)；页面渲染没有使用这两个字段。

当 MASTER_KEY 更换或记录损坏时：

- 账号从列表消失（不显示、无法删除、无法改名）；
- Cron 仍会读到该 key，返回 decrypt error；
- 统计排行仍可能以 id 形式出现（`currentIds` 包含该 key）。

**建议**：列表显示一条「N 个损坏记录」的提示，提供「删除损坏记录」操作（按 brokenIds）。这是 MASTER_KEY 事故后的唯一自助恢复入口。

### 4.9 其它逻辑观察

| 编号 | 等级 | 观察 | 位置 |
| --- | --- | --- | --- |
| LOGIC-09 | P3 | `trackFailStreak` 在 `getAccount` 抛异常（非 null）时会用旧快照写回，理论上可能覆盖并发写入的新令牌 | [L596-L616](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L596-L616) |
| LOGIC-10 | P3 | 删除 tombstone 的「先读后写」不是原子操作，极端并发下仍可能复活账号；现有测试覆盖了常见顺序 | [L511-L524](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L511-L524) |
| LOGIC-11 | P3 | 首次部署、从未有人登录且未配置 `WORKER_URL` 时，Cron 自请求地址为 `http://internal`，只能本地跑第一个分片 | [L5273-L5286](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5273-L5286)、[L10103-L10122](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L10103-L10122) |
| LOGIC-12 | P3 | `recordStats` 对损坏的 `stat:` JSON 没有局部 try，异常会被外层吞掉，该平台当月统计可能停止更新 | [L540-L564](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L540-L564) |
| LOGIC-13 | P3 | 跨午夜运行时长任务可能把结果记到新的一天（`today` 在签到开始时计算，`recordStats` 在结束时取 `bjDay()`） | [L1471-L1473](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L1471-L1473)、[L534](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L534) |
| LOGIC-14 | P3 | 改名不会更新历史 `stat:` 里的 label，统计排行在下次签到前仍显示旧备注 | [L534-L593](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L534-L593) |

### 4.10 DATA-01（P1 高）豆包更新 Cookie 失败会覆盖旧 Cookie

**位置**：
- `handleAdd` 命中已有账号：[worker.js#L4522-L4560](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4522-L4560)
- `handleCookie`：[worker.js#L4606-L4653](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4606-L4653)

**现象**：两条更新路径都是「先把新 Cookie 写进记录，再探测」：

```js
same.cookie = cookie;                 // 或 acct.cookie = cookie
const p = await probeAccount(same);
// probe 抛 token_dead 时：
same.lastState = 'token_dead';
await putAccount(env, same);          // ← 把失效的新 Cookie 持久化了
return json({ error: e.message, code: 'COOKIE_DEAD' }, 422);
```

**复现**：

| 操作 | 结果 |
| --- | --- |
| 已有账号 + `POST /doubao/api/cookie` 提交失效 Cookie | HTTP 422；KV 中 `cookie` 已是 `sessionid=NEW_BAD`，旧 `OLD_GOOD` 丢失 |
| 已有账号（同 sessionid）+ `POST /doubao/api/add` 提交失效 Cookie | HTTP 422；旧 Cookie 被覆盖；`kind/autoClaim` 仍是旧值 |

**影响**：用户误粘贴一个过期/错误的 Cookie，会把原本可用的登录态覆盖掉，账号直接变成 `token_dead`，只能重新登录豆包再抓一次。这是**可复现的凭据丢失**，比普通状态错误更严重。

**建议**：
1. 先在临时对象上探测：
   ```js
   const candidate = { ...same, cookie, deviceId: ..., webId: ..., fingerprint: ... };
   const p = await probeAccount(candidate);
   // 只有 probe 成功（或非 token_dead 的临时错误）才提交 cookie
   ```
2. `token_dead` 时保留旧 `cookie`/`deviceId`/`webId`/`fingerprint`，只更新 `lastState/lastMsg/lastRun`；或明确提示「新 Cookie 无效，未覆盖旧 Cookie」。
3. `handleAdd` 重复添加分支同样处理；补两个集成测试（`cookie` 与 `add` 的失效路径）。

### 4.11 LOGIC-15（P1 中）Qoder 429 被记为 `error` 而不是 `rate`

**位置**：活动列表 429 [worker.js#L3655-L3674](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3655-L3674)；领取 429 [worker.js#L3783-L3786](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3783-L3786)。

```js
if (list.status === 429) {
  acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
  failed = 'error';              // ← 应该是 'rate'
  acct.lastMsg = '请求过于频繁（HTTP 429），...';
}
```

**复现**：`/qoder/api/run-one` 在活动列表 429 时返回 `state:"error"`，同时写入 `cooldownUntil`。

**影响**：
- `FAIL_STATES` 包含 `error`，`failStreak` 会 +1；
- 统计页把限流记为失败，成功率下降；
- 通知（`STATE_FAIL`）会把限流账号列进失败列表；
- UI 的 `tagQoder` 因为先判断 `cooldownUntil`，仍显示「限流 N 分钟」，但持久化状态和统计口径是错的。

**建议**：列表与领取两个 429 分支都改为 `rate`；补测试断言 `state==='rate'`、`failStreak` 不增加、通知不计失败。

### 4.12 LOGIC-16（P1 中）`trackFailStreak` 会丢掉 `handleRunOne` 异常分支的状态

**位置**：[worker.js#L783-L796](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L783-L796)、[worker.js#L596-L616](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L596-L616)。

`handleRunOne` 的 catch 先修改内存中的 `acct`：

```js
acct.lastState = 'error';
acct.lastMsg = friendlyError(e) || String(e);
acct.lastRun = Date.now();
await trackFailStreak(env, acct, 'error', true);
```

但 `trackFailStreak` 会重新读取 `latest`，只把 `failStreak` 合并进去：

```js
const target = latest || acct;
target.failStreak = next;
if (forcePersist || next !== was) await putAccount(env, target);
```

当 `latest` 存在（正常情况下都存在）时，`target` 是 **KV 里的旧记录**，不包含 catch 刚设置的 `lastState/lastMsg/lastRun`。结果是：

- 接口当次返回 `error`，前端 `applyRunResultLocal` 先显示错误；
- 随后 `load(p)` 重新拉列表，metadata 仍是旧状态，错误提示「闪一下就消失」；
- 只有 `failStreak` 被加 1。

**建议**：让 `trackFailStreak` 接受一个 `patch` 并合并到 `latest`，或把「异常状态 + failStreak」合并成一次 `putAccount`；注意不要因此增加同键写入次数（与 PERF-04 一起解决）。

### 4.13 LOGIC-17（P2 中）豆包重复添加忽略 `kind` / `autoClaim`

**位置**：[worker.js#L4522-L4560](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4522-L4560)。

`handleAdd` 命中已有账号时只更新 Cookie/设备字段，没有赋值 `same.kind` 和 `same.autoClaim`。

**复现**：已有 `kind=doubao, autoClaim=false` 的账号，再次用同一 sessionid 添加并提交 `kind=work, autoClaim=true`，HTTP 200，但返回与 KV 仍是 `doubao/false`。

**影响**：用户以为把个人号改成工作号或开启了自动领取，实际没有生效；下次运行仍按旧配置执行。

**建议**：确认同一账号后按本次提交更新 `kind/autoClaim`（label 可保留旧值，避免覆盖用户改名）；或在响应里明确提示「账号已存在，类型/开关未修改」。

### 4.14 其它已核实/部分成立的逻辑问题

| 编号 | 等级 | 问题 | 结论/建议 | 位置 |
| --- | --- | --- | --- | --- |
| LOGIC-18 | P3 | Trae 扫码兑换返回的 `accessToken` 没有存入新账号 | 下次签到会先用 refreshToken 再刷新一次，多一次轮换；建议保存 accessToken | [L2080-L2133](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2080-L2133) |
| LOGIC-19 | P3 | Trae/Qoder 查重依赖 JWT uid / userId | refreshToken 不是 JWT 或缺少 uid 时，重复扫码会建重复账号；建议 fallback 到 refreshToken 哈希/设备指纹 | [L2084-L2092](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2084-L2092)、[L3423-L3447](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3423-L3447) |
| LOGIC-20 | P3（待确认） | 豆包 `liveCredits` 把 `total_credits` 当余额候选 | 若该字段是累计值（WB 明确如此），余额会显示错误；需抓包确认后决定是否移除 | [L4676-L4684](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4676-L4684) |
| LOGIC-21 | P3（待确认） | Qoder `claimCampaign` 的 `Origin` 用 `region.api` | 真实客户端可能用 `region.web`；若服务端校验 Origin，领取会失败；建议抓包核对 | [L3516-L3527](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3516-L3527) |
| LOGIC-22 | P3 | 豆包 `collectTasks` 只识别 `tasks/campaigns/milestones` 三种容器 | 上游结构变化会退化成「无每日签到任务」；已有 digest，可增加「结构未识别」告警 | [L4269-L4313](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4269-L4313) |
| LOGIC-23 | P3 | `api()` 把 200 非 JSON 当成功对象 | `res.json()` 失败时返回 `{error:'响应无法解析'}`，但 `res.ok` 为 true 不会抛错；调用方可能访问 undefined | [L7032-L7051](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7032-L7051) |
| LOGIC-24 | P3 | `totalSigned` 只在 `checked` 时 +1 | 服务端已签（`already`）的天数不计入，和统计页「成功天数」口径不同；建议在 UI 区分「新签次数」与「签到天数」 | [L1706](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L1706)、[L2802](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2802) |
| LOGIC-25 | P3 | Trae `plan` 按到账金额推断会员/免费 | 促销/补发会误判；建议只作展示，不作权益判断 | [L1704](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L1704) |
| LOGIC-26 | P3 | 统计 `summary.month` 是 `min(days, 30)` 天，不是自然月；选 7 天时它只有 7 天 | API 字段名建议改 `last30Days`/`lastNDays`，或在 UI 标注「近 N 天」 | [L6381](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6381)、[L6407-L6421](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6407-L6421) |
| LOGIC-27 | P3 | 表格「上次运行」显示 `MM-DD HH:mm` 后按文本排序 | `lastRunOf` 使用完整 ISO，跨年正确；表格排序在跨年时可能错序，建议用原始时间戳排序 | [L7134-L7137](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7134-L7137)、[L7479-L7489](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7479-L7489) |
| LOGIC-28 | P3 | `readStatDeltas` 按 delta 时间顺序合并到主键之后 | 极端并发下，较旧的 delta 可能覆盖较新的主状态；建议按「时间戳更大者胜」合并 | [L6267-L6292](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6267-L6292) |
| LOGIC-29 | P3 | 旧 metadata 每次列表都解密，且不回写 | 不活跃账号永远走慢路径；建议解密成功后回写 metadata | [L807-L816](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L807-L816) |
| LOGIC-32 | P2 | `trackFailStreak` 在账号锁外做「读最新→写回」 | 与并发签到之间存在覆盖窗口；建议挪进 `runSigninLocked` 的锁内，或做乐观锁校验 | [L596-L616](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L596-L616) |
| LOGIC-33 | P3 | Qoder `ACTION_PRIORITY` 含 `VIEW_DETAILS`，但 `isClaimableRow` 已排除营销行 | 该优先级项是死逻辑；建议删除或明确保留原因 | [L3565-L3570](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3565-L3570) |
| LOGIC-34 | P3 | 豆包 `already` 分支把活动奖励额度写进 `lastCredit` | 信息弹窗把它显示为「本次到账」，但该值不一定是实际到账余额；建议区分「活动额度」与「确认到账」 | [L4394-L4400](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4394-L4400)、[L7600-L7606](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7600-L7606) |
| LOGIC-35 | P3 | WB `refreshTokens` 只在 HTTP 401/403 标记 `fatal` | HTTP 200 + 业务错误码不会判 `token_dead`，可能每天重复失败；建议按业务码识别失效 | [L2483-L2508](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2483-L2508) |
| LOGIC-36 | P3 | 统计把 `skipped` 算成功；`summary.month` 是 `min(days,30)` 天 | `skipped` 代表今天早已签过，算成功有合理性，但会抬高成功率；`month` 在 7 天范围时只有 7 天，字段名有误导 | [L6189](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6189)、[L6381](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6381) |
| LOGIC-38 | P3 | `/api/run-batch` 静默截断超过 6 个 ids | 内部父调用只发 6 个，但会话直接调用时多余 id 会被丢弃且无提示；建议返回 400 或 `ignoredIds` | [L693-L704](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L693-L704) |

### 4.15 LOGIC-30（P1 中高）WorkBuddy 令牌失效后不会刷新重试

**位置**：[worker.js#L2694-L2725](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2694-L2725)、[worker.js#L2729-L2789](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2729-L2789)。

**现象**：

```js
const exp = jwtExp(accessToken);
const usable = accessToken && (!exp || exp * 1000 - now > 120000);
```

- 如果 accessToken 不是 JWT（不透明令牌），`jwtExp` 返回 0，`!exp` 为真 → 被当成「永久可用」，**永远不会主动刷新**。
- 即使是 JWT 且未过期，服务端提前吊销后 `checkinStatus` / `doCheckin` 返回 401/403，代码没有「刷新 → 重试」分支（Trae 和 Qoder 都有），只记一次 `error`。

**复现**：

| 场景 | 结果 |
| --- | --- |
| WB 账号 accessToken 为不透明字符串，上游返回 401 | `state:"error"`，`refreshCalls=0` |
| WB 账号 accessToken 为未过期 JWT，上游返回 401 | 同上，`refreshCalls=0` |

**影响**：令牌被服务端提前吊销、或上游签发不透明 accessToken 时，账号每天都会失败，且不会自愈；只能删号重扫。这是目前最明显的平台健壮性缺口之一。

**建议**：
1. 把「可刷新」判断改为「有 refreshToken 且（无 accessToken 或已过期或上次 401）」，不要用 `!exp` 推断永久有效。
2. 在 `checkinStatus` / `doCheckin` 返回 401/403 时，调用 `refreshTokens` 并重试一次；参考 Trae 的 `AUTH_FAIL_CODES` 分支。
3. `refreshTokens` 的业务错误码（HTTP 200 + code≠0）识别为 `token_dead`（见 LOGIC-35）。
4. 补集成测试：不透明令牌、JWT 被提前吊销、刷新后成功三种路径。

### 4.16 LOGIC-31（P2 中）豆包 `clientVersion` 被永久冻结在账号记录里

**位置**：`handleAdd` 写入 [worker.js#L4563-L4582](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4563-L4582)；`queryParams` 读取 [worker.js#L4150-L4178](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4150-L4178)。

**现象**：新账号会写入 `clientVersion: CLIENT_VERSION`；之后请求参数用 `acct.clientVersion || CLIENT_VERSION`。这意味着：

- 升级 `UPSTREAM_VERSIONS.doubao.client` 后，**已有账号仍然发送旧版本号**；
- 重复添加同一账号也不会更新 `clientVersion`；
- UI 没有修改入口（`perAccountOverride: false`）；
- 顶部注释「改一处就够」对豆包不成立。

**复现**：账号记录里 `clientVersion=1.0.0-old`，请求参数实际发送 `pc_version=1.0.0-old`。

**影响**：豆包上游按 `pc_version` 门控活动/接口时，老账号可能一直拿不到新活动，且改代码版本号无法修复，只能删号重加。

**建议**：
1. 新账号不再写 `clientVersion`；读取时忽略旧值，统一用 `UPSTREAM_VERSIONS.doubao.client`（或提供显式 per-account 覆盖开关）。
2. 如果要保留 per-account 覆盖，提供 UI/API 修改入口，并在 `/api/version` 展示每个账号实际发送的版本。
3. 加迁移：读取旧记录时删除/更新 `clientVersion`。

### 4.17 LOGIC-37（P2 中）KV 锁是 best-effort：边缘缓存 + 非原子 get/put

**位置**：[worker.js#L209-L235](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L209-L235)、[worker.js#L396-L418](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L396-L418)。

**现象**：

```js
const raw = await kv.get(key);        // 1. 读锁
if (raw && cur.exp > now) return busy;
await kv.put(key, { token, exp });    // 2. 写锁
try { return await fn(); }            // 3. 临界区
finally { ... await kv.delete(key); } // 4. 释放
```

这不是原子 CAS。两个并发调用完全可能同时读到「无锁」，然后都写入、都进入临界区。叠加 Cloudflare KV 的边缘缓存（读取可能命中最多约 60 秒的旧值），即使同一 POP 也不能保证 read-your-write。代码注释已经承认这是 best-effort 锁，但使用时仍需注意它**不能当作强互斥**。

**影响**：

- 并发 run-one / Cron 分片同时处理同一账号时，可能同时轮换 `refreshToken`，后写者覆盖前写者，导致令牌链断裂；
- 可能重复提交 claim（多数平台幂等，但豆包有当天额度风险）；
- 锁 TTL 过期后（见 PERF-12），长任务仍可能被第二个任务进入；
- `trackFailStreak` 还在锁外读写（LOGIC-32），进一步放大覆盖窗口。

**现有缓解**（不是保证）：

- `reloadIfRotated`：刷新失败后重读，只有令牌真的变了才重试；
- 各平台签到/领取大多幂等；
- 锁降低了并发概率，外层 run-one 锁额外串行化了一层（但键不同，见 PERF-11）。

**建议**：

1. **文档定性**：在 README/代码注释明确「这是降低概率的 best-effort 锁，不是强一致互斥」，不要在 UI 上暗示「并发安全」。
2. **短期**：把 `trackFailStreak` 挪进 `runSigninLocked` 锁内（LOGIC-32）；去掉外层冗余锁（PERF-11）；锁 TTL 提高到 300s 或续租（PERF-12）。
3. **中期**：如果对令牌链一致性要求高，改用 **Durable Object per account**（或 D1 事务）实现真正的 CAS/租约；KV 没有原子 compare-and-swap。
4. **乐观校验**：在 `putAccount` 前比较「进入临界区时的 refreshToken」与「最新记录」，不一致就放弃本次写入并重读重试；这能降低覆盖概率，但仍不是原子操作。
5. **测试**：用 fake KV 模拟「两个调用同时读到无锁」，断言至少不会静默覆盖令牌；再补一个锁过期场景。

> 结论：这不是「代码写错了」，而是 **KV 作为锁存储的固有限制**。当前实现适合个人低频使用；账号多、并发高时应升级到 Durable Object。

---

## 5. UI / UX 审查

### 5.1 UI-01（P0 高）通知弹窗「发测试」按钮引用未定义的 `prefix`

**位置**：[worker.js#L9073-L9088](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9073-L9088)；`prefix` 只作为 `bindDetailModal(prefix, ...)` 的形参存在：[worker.js#L8903-L8926](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8903-L8926)。

主通知弹窗的「发测试」按钮位于另一个 IIFE 中，作用域里没有 `prefix`。点击后：

```
Uncaught ReferenceError: prefix is not defined
```

`nvSave()` 已经开始执行，随后 `.then` 回调抛错，最终 `.catch` 把「发送失败：prefix is not defined」写入 `#nvMsg`，测试消息不会发出。

**证据**：严格 `no-undef` 扫描唯一报错。

**建议**：
1. 移除 `?channel=` 参数（测试所有已配置渠道），或显式传 `''` / 当前渠道。
2. 页面 JS 增加真正的浏览器 ESLint 配置（`env: browser` + `no-undef: error`），或迁移到独立 `.js` 文件；当前 `no-undef: off` 是这类 bug 逃过 CI 的直接原因。
3. 补一个最小 E2E：打开通知弹窗 → 点「发测试」→ 断言无 console error。

### 5.2 UI-02（P2 中）Qoder「设备身份」按钮在未配置时也显示成「共用」

**位置**：[worker.js#L7153-L7159](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7153-L7159)。

```js
const machine = p === 'qoder'
  ? '<button data-machine="' + id + '"' + (a.machine && !a.machine.own ? ' class="shared"' : '') + ...
```

`a.machine` 总是对象（`{own,configured,source}`），所以只要 `own=false` 就加 `shared` 样式和「正在共用本地区默认身份」的 tooltip；即使 `configured=false`（完全没配）也是如此。列表里的徽标是正确区分「缺失/共用」的（[L7303-L7308](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7303-L7308)），按钮文案不一致。

**建议**：条件改为 `a.machine && !a.machine.own && a.machine.configured`，未配置时使用红色/缺失提示。

### 5.3 UI-03（P2 低）豆包已签账号的「签到」按钮未禁用

**位置**：[worker.js#L7019-L7030](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7019-L7030)。

`opsHtmlDoubao` 的第一个按钮没有像 `opsHtml` 那样根据 `a.signedToday` 加 `disabled`（对比 [L7166-L7168](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7166-L7168)）。已签账号仍可点「签到」，只是服务端会返回 `skipped`，但 UI 一致性差，也容易让用户误以为没签。

**建议**：与其它平台保持一致，已签时禁用并提示「点重签可强制」。

### 5.4 UI-04（P2 低）详细设置里的「发测试」会发给所有渠道

**位置**：[worker.js#L8916-L8925](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8916-L8925)。

`bindDetailModal` 的测试按钮只调用 `/api/notify/test`，没有带 `channel` 参数，后端就会向所有已配置渠道发送测试消息。例如用户只想测 Bark，Telegram/QQ/邮箱也会收到一条。后端本身支持 `?channel=`（[L10014-L10036](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L10014-L10036)）。

**建议**：测试时带上 `prefix` 对应的 channel。

### 5.5 UI-05（P2 低）列表加载存在过期响应覆盖新数据的竞态

**位置**：[worker.js#L8246-L8255](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8246-L8255)、[L8261-L8294](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8261-L8294)。

`load(p)` 没有请求序号/取消机制。快速点两次「刷新」或「签到后刷新」时，先发出的慢响应可能后到，把新数据覆盖成旧列表。统计页有 `statsSeq` 保护（[L7818-L7840](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7818-L7840)），列表页没有。

**建议**：每个平台加一个 `loadSeq[p]`，响应回来时序号不匹配就丢弃（参考 stats 的实现）。

### 5.6 UI-06（P2 低）右键菜单对已签账号的「签到」是静默空操作

**位置**：[worker.js#L9255-L9259](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9255-L9259)。

`ctxSign` 找到的按钮在已签时是 `disabled`，`.click()` 不会触发任何回调，也没有 toast。用户会以为菜单坏了。

**建议**：已签时禁用该菜单项或提示「今日已签，请用强制重签」；或让 ctxSign 直接调用 `runAccount(..., false)`。

### 5.7 UI-07（P2 低）打开 Trae 列表会触发上游请求（旧记录补算）

**位置**：[worker.js#L8222-L8244](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8222-L8244)。

`backfillTraeRows` 会对「今天已签、但旧版到账金额未验证」的账号逐个调用 `/trae/api/run-one`（force=false），以触发服务端作废旧数值并重算余额。打开列表页可能：

- 在用户没点任何按钮时打上游接口；
- 刷新令牌/写 KV；
- 账号多时产生一串请求（两路并发）。

**建议**：改为用户显式点击「迁移/核对」；或只在 Trae 标签页可见且账号数量少时执行；至少在 UI 上提示「正在核对旧记录」。

### 5.8 UI-08（P3 低）可访问性细节

| 问题 | 位置 | 建议 |
| --- | --- | --- |
| 弹窗关闭按钮只有 `×` 文本，没有 `aria-label` | `#nvClose` / `#infoClose` / `#uiModalClose` 等，[L9526-L9531](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9526-L9531) | 加 `aria-label="关闭"` |
| 通知/Bark/邮箱表单使用 `<span>` 而非 `<label for>` | [L9533-L9567](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9533-L9567) | 补 `label for` 或 `aria-label` |
| Tab 按钮有 `role=tab`，但面板没有 `aria-labelledby` / `aria-controls` | [L9360-L9366](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9360-L9366)、[L8382-L8402](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8382-L8402) | 补全 ARIA 关系 |
| 排序 `th` 用 `role=button` 会覆盖 `columnheader` 语义 | [L7455-L7547](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7455-L7547) | 保留 `th` 的 `columnheader` 语义，在内部放 `<button>`，或至少补 `aria-label` |
| 图标按钮 `⋯` 有 `title`，可接受 | — | 可补 `aria-label` |

### 5.9 UI-09（P3 低）右键菜单隐藏定时器竞态

**位置**：[worker.js#L9194](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9194)。

```js
function hideCtx(){ menu.classList.remove('show'); setTimeout(function(){ menu.hidden = true; }, 130); }
```

`hideCtx` 没有保存/清除旧 timer。如果用户在 130ms 内再次右键打开菜单，旧 timer 仍会触发 `menu.hidden = true`，新菜单会闪退。

**建议**：把 timer 存到变量，`openMenu`/`hideCtx` 先 `clearTimeout`；或直接用 `transitionend` 隐藏。

### 5.10 UI-10（P3 低）退出登录未清理页面级缓存

**位置**：[worker.js#L7089-L7130](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7089-L7130)。

`logout()` 重置了 `state`，但没有清理：

- `recentSign`（10 分钟乐观签到缓存）
- `traeBackfilled`（本次会话已补算的 Trae 账号）
- `statHidden` / `statDays` / `state.sort` 等筛选与排序状态

同一浏览器换账号登录时，可能短暂沿用上一个会话的乐观「已签」状态或筛选状态。

**建议**：在 `logout` 中 `recentSign.clear()`、`traeBackfilled.clear()`，并重置统计筛选/排序（或明确保留用户偏好）。

### 5.11 UI-11（P3 低）两处转义不够统一

| 位置 | 现象 | 建议 |
| --- | --- | --- |
| [worker.js#L6921-L6923](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6921-L6923) | `esc()` 只转义 `& < > "`，不转义单引号 | 当前 HTML 属性都用双引号，暂时安全；建议补 `'` → `&#39;` |
| [worker.js#L7758-L7760](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7758-L7760) | 豆包「本次」列直接 `'+' + a.lastCredit`，未走 `fmt/esc` | 当前值是数字；若历史记录被写成字符串，存在注入/显示异常风险，建议统一 `fmt()` |

### 5.12 UI-12（P3 低）A11y 结构性缺口

- 排序 `th` 加 `role=button` 会覆盖原生 `columnheader` 语义；建议保留 `th`，内部放 `<button>`。
- Tab 有 `role=tab` / `aria-selected`，但缺少 `aria-controls` / `aria-labelledby`，也没有左右方向键切换。
- 页面没有 `<main>` 地标和「跳到主内容」链接；读屏用户需要跳过大量装饰内容。
- 部分说明文字对比度未实测；建议用 WCAG AA 工具检查。

### 5.13 UI-13（P2 低）通知配置加载前保存会把渠道关掉

**位置**：[worker.js#L8803-L8846](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8803-L8846)、[worker.js#L8884-L8886](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8884-L8886)。

HTML 里的通知复选框初始是未勾选状态，`nvOpen()` 先打开弹窗、再异步 `GET /api/notify` 回填。如果用户在配置加载完成前点「保存」：

- `nvPayload` 读取到全未勾选 → 提交 `enabled:false`；
- 服务端 `enabledIn` 会按 false 保存，结果把所有渠道关掉；
- 用户会以为「只是保存了密钥」，实际停用了通知。

另外 Bark / 邮箱子弹窗的「保存」也调用同一个 `nvSave()`，会提交主弹窗全部字段；在配置尚未回填时保存子弹窗，同样可能把其它渠道关掉。

**建议**：
1. `nvOpen()` 完成前禁用保存/测试按钮，或显示 loading；
2. 子弹窗只提交自己渠道的字段；
3. `nvPayload` 在未加载完成时拒绝保存。

### 5.14 UI-14（P2 低）操作列过挤，删除与签到同排

**位置**：`opsHtml` [worker.js#L7150-L7175](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7150-L7175)、`opsHtmlDoubao` [L7019-L7030](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7019-L7030)。

每行最多 7 个按钮（签到 / 重签 / 设备身份 / 查余额 / 信息 / 删除 / ⋯），1400px 以下会折成两三行；删除是红色危险操作，和签到在同一操作区，误触成本高。

**建议**：只保留「签到」+「⋯」，其余收进右键/更多菜单；删除保留二次确认。`ctxDelete` 目前也缺少 `role="menuitem"` 和方向键导航（[L9718-L9728](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9718-L9728)），建议一起补。

### 5.15 UI-15（P3 低）缺少 Cron 状态与移动端说明

- 平台卡片只显示「上次运行」时间，没有「上次 Cron 是否成功 / 跑了几个平台 / 通知是否发出」；用户无法一眼判断定时任务是否正常。
- 「无接口」「待核对」等解释只放在 `title` 里，移动端无法 hover；建议改成点击弹出说明或行内小字。
- 登录页文案「登录状态存在本机浏览器」容易被理解为 localStorage；实际是 HttpOnly Cookie，建议改为「登录状态保存在浏览器 Cookie 中」。
- 首页面板仍有大量内联 `style=""`，可读性和 CSP 都不理想；建议收进 `PAGE_CSS` 类。

**建议**：在 KV 记一条 `lastCron`（时间/结果/平台汇总），显示在顶栏或统计页；补充移动端可点击说明；逐步移除内联样式。

### 5.16 UI-16（P3 低）账号搜索/筛选/分页缺失

账号多时只能整表滚动；建议至少支持：

- 按平台内搜索备注；
- 按状态筛选（失败 / 未签 / 已签 / 冷却）；
- 按地区筛选（WB/Qoder 国内/国际）；
- 账号超过 50 时分页或虚拟滚动。

### 5.17 UI 正面评价

- 响应式布局完整：1400/1080/900/640 四档断点，移动端表格转卡片。
- 深色模式跟随系统，`prefers-reduced-motion` 关闭动画。
- 弹窗焦点陷阱、Esc 关闭、焦点回归；toast/错误区有 `aria-live`。
- 无第三方前端依赖，SVG 图标/图表自绘，CSP 允许 `script-src 'self'`。
- 「本次 / 累计 / 余额」分列展示，避免把累计当余额；「待核对」「无接口」等占位文案比裸 `—` 更清楚。
- 危险操作（删除、强制重签、豆包自动领取、退出）都有确认弹窗。

---

## 6. 功能完整性

### 6.1 平台能力矩阵

| 能力 | Trae | WorkBuddy | Qoder | 豆包 |
| --- | --- | --- | --- | --- |
| 添加账号 | 扫码 + 粘贴回调 ✅ | 扫码（国内/国际）✅ | 设备授权（国内/国际）✅ | Cookie ✅ |
| 列表 / 状态 | ✅ | ✅ | ✅ | ✅ |
| 单账号签到 | ✅ | ✅ | ✅ | ✅（未开自动领取时为只读） |
| 批量签到 | ✅ | ✅ | ✅ | ✅（查询） |
| 强制重签 | ✅ | ✅ | ✅ | ⚠️ 仅单账号且开启自动领取时 |
| 实时信息 / 余额 | ✅ | ✅（无余额接口时明确提示） | ✅（无余额接口） | ✅（活动带余额时） |
| 改名 / 删除 | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ |
| 设备身份 | 自动生成，不可编辑 ⚠️ | — | 地区默认 + 账号级 ✅ | — |
| 诊断 | 信息弹窗 | 信息弹窗 | Inspect（含 probe/version）✅ | Inspect ✅ |
| 账号类型/地区 | 会员/免费推断 ✅ | 国内/国际 ✅ | 国内/国际 ✅ | 豆包/豆包工作 ✅ |
| 自动领取开关 | — | — | 始终自动领取 ⚠️ | 可选 ✅ |
| 冷却 | ✅ | ❌（LOGIC-02） | ✅ | ✅ |

### 6.2 全局能力

| 能力 | 状态 |
| --- | --- |
| 全部签到 / 单平台签到 / 单账号签到 | ✅ |
| 统计页（7/30/90/180 天、CSV 导出、平台筛选、失败榜） | ✅ |
| 通知（Telegram/QQ/Bark/Cloudflare Email） | ✅（测试按钮有 UI-01） |
| 版本核对 `/api/version` | ✅ |
| 存活检查 `/health` | ✅ |
| 会话登录/登出 | ✅ |
| 损坏记录管理 | ❌（API 返回 broken，UI 不展示） |
| 账号导入/导出/备份 | ❌（仅 MASTER_KEY 手工备份） |
| 多管理员/权限分级 | ❌（单密码，设计如此） |
| 账号启用/停用 | ❌（只能删除） |
| 每账号独立计划/冷却配置 | ⚠️（Qoder 设备身份是唯一账号级配置） |
| 账号搜索/筛选/分页 | ❌（账号多时只能整表滚动） |
| 批量操作（批量删除/重签） | ❌（只能逐行操作） |
| 上游版本热更新 | ⚠️（Qoder 可用环境变量覆盖；Trae/豆包需改代码，豆包老账号还被 `clientVersion` 冻结） |
| 运行历史/最近 N 次结果 | ❌（只保留最后一次状态） |
| 会话管理（查看/踢出单个设备） | ❌（只有全局吊销） |
| 双因素/IP 白名单 | ❌（单密码；可用 Cloudflare Access 外部补） |
| 上游健康检查 | ⚠️（`/api/version` 只有版本，无探活） |
| 密钥轮换/多版本 MASTER_KEY | ❌（换钥即全部重扫，见 SEC-13） |
| 失败重试队列/持久化任务 | ❌（靠下一轮 Cron） |
| 审计日志/登录历史 | ❌ |

### 6.3 功能缺口建议

1. **损坏记录可见化**（LOGIC-08）：这是 MASTER_KEY 事故后唯一的自助入口，优先级高。
2. **账号启用/停用**：临时失效的账号不必删除，避免丢失令牌。
3. **导入/导出**：导出时绝不能包含明文令牌；可导出「备注/平台/地区」用于重建。
4. **Qoder 领取开关**：部分用户可能只想看活动不想自动领；可加 per-account `autoClaim`。
5. **Trae 设备密钥编辑/重新生成**：目前只能删号重扫；可作为高级操作。
6. **通知按平台过滤**：现在只能按渠道开关，不能「只推 Qoder 失败」。
7. **账号搜索/筛选/分页**：至少支持「只看失败/未签/某平台」，账号多时是刚需。
8. **运行历史**：信息弹窗增加最近 5 次运行结果，便于排查「昨天还好今天不行」。
9. **会话/2FA/Cloudflare Access**：多设备场景下按设备吊销；对公网部署建议叠加 Cloudflare Access 或 TOTP。

---

## 7. 性能与 Cloudflare 限制

### 7.1 PERF-01（P1 中）6 账号分片 + 重试，逼近免费版 50 子请求上限

**位置**：`RUN_BATCH_SIZE = 6` [worker.js#L191-L196](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L191-L196)；子请求分片 [L648-L667](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L648-L667)。

Trae 单个账号一次签到的上游 `fetch` 次数（按代码路径）：

| 步骤 | 次数 |
| --- | --- |
| 令牌刷新（不可用时） | 1（最多 3 组组合） |
| 状态查询 | 1 |
| 签到前余额 | 1 |
| claim | 1 |
| 签到后状态确认 | 1 |
| 签到后余额（含 1.2s 重试） | 1~2 |
| 401 后再刷新 + 再 claim | +2~4 |
| 每个请求 5xx 重试一次 | 最多翻倍 |

典型：5~6 次/账号 → 6 账号 30~36 次，尚在免费版 50 以内。
最坏：令牌刷新组合多、多处 5xx 重试、余额补查 → 单账号可超过 12 次，6 账号可超过 50，触发 `Too many subrequests`。

**影响**：免费版在重试/异常场景下可能整片失败；虽然有本地兜底，但父调用配额也会被消耗。

**建议**：
1. 把 `RUN_BATCH_SIZE` 做成环境变量（例如 `RUN_BATCH_SIZE=4` 免费版默认、`6~8` 付费版），并在 `/api/version` 展示。
2. 减少分片内的重试次数（子请求模式只重试 network，不在批内重试 5xx），把重试留给下一轮 Cron。
3. 或改成「每账号一个自请求」，彻底避免单片累计；代价是父调用子请求数增加，可用每轮预算控制。
4. 在 README 明确「免费版建议每平台 ≤ 6 账号或用 4 账号分片」。

### 7.2 PERF-02（P1 中）自请求 90 秒超时 vs 6 账号串行执行

**位置**：[worker.js#L648-L667](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L648-L667)、`runIdsLocally` [L669-L690](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L669-L690)。

子调用内 `runIdsLocally` 是 `for` 串行，每个账号的上游超时是 20s（部分 12s）且可能重试。6 个账号在极端网络下可超过 90 秒，父调用 `fetchWithTimeout(..., 90000)` 直接 abort：

- 父调用认为分片失败 → 第一个分片本地重跑；
- 子调用可能仍在执行（取决于运行时取消策略），造成重复 claim/重复 KV 写入；
- 父调用本地重跑又消耗自己的子请求配额。

**建议**：
1. 把自请求超时提高到与「账号数 × 单账号最坏耗时」匹配，或改成分片大小自适应。
2. 子调用内部对每个账号加单账号超时（例如 30s），超时即返回 `error`，不要拖死整片。
3. 父调用区分「确定未执行」与「可能已执行」的超时，避免盲目重跑；重跑依赖服务端幂等（Trae 9095 / WB 10001 / Qoder 409 / 豆包 burnGuard）可以接受，但要记录。

### 7.3 PERF-03（P2 中）`runAll` 四平台串行，总时长可能超过 HTTP/Cron 墙钟

**位置**：[worker.js#L5288-L5318](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5288-L5318)。

`runAll` 用 `for ... of` 串行调用四个平台，每个平台内部 `runBudgetMs` 默认 240s。最坏情况 4×240s = 16 分钟；Cloudflare Cron 的墙钟上限通常为 15 分钟，HTTP 请求更短。账号多、上游慢时，`/api/run-all` 可能被平台提前终止，用户看到「全部签到失败」。

**建议**：
1. 增加**全局预算**（例如 8 分钟），按剩余预算分配给四个平台；超时平台返回 `busy` 留给下一轮。
2. 或并行调用四个平台（`Promise.allSettled`），总时长取最大值；代价是并发子请求变多，需要配合分片大小。
3. `/api/run-all` 可改为「触发后台任务 + 前端轮询进度」，避免长 HTTP 请求。

### 7.4 PERF-04（P2 中）KV 写放大与每键 1 秒写限制

**位置**：
- `withKvLock`：[L209-L235](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L209-L235)
- `trackFailStreak`：[L596-L616](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L596-L616)
- `kvRetry`：[L4784-L4796](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4784-L4796)
- `putAccount` tombstone：[L511-L524](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L511-L524)

单账号一次失败签到可能写同一个 KV key 多次：

1. `signinOne` 写 `lastState/lastMsg`；
2. `trackFailStreak` 立即再写 `failStreak`；
3. 锁 key 的 put/delete；
4. `putAccount` 前还要读一次 tombstone。

Cloudflare KV 对同一 key 的写入有「约 1 次/秒」的软限制，连续写可能 429。`kvRetry` 只重试一次、等待 200ms，且判断是**大小写敏感**的：

```js
if (msg.includes('Too many requests') || msg.includes('internal error'))
```

实际 KV 错误常见为 `KV PUT failed: 429 Too Many Requests` / `Internal Error`，可能根本匹配不上，导致重试失效。

**建议**：
1. 把 `failStreak` 合并进 `signinOne` 的那次写入，避免同一次签到对同一 key 写两遍。
2. `kvRetry` 改为 `/too many requests|internal error/i`，并至少等待 1 秒、重试 2 次。
3. tombstone 读可以接受；如追求性能，可用内存缓存已删除 id（短期）。
4. 免费版 KV 每日 1000 次写入，账号多/多轮 Cron 时要留意；在 README 给出估算。

### 7.5 PERF-05（P2 低）添加/登录时的 O(n) 全量解密

**位置**：
- Trae `saveScannedAccount` [L2080-L2133](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2080-L2133)
- WB `persistAccount` [L2587-L2632](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2587-L2632)
- Qoder `persistAccount` [L3423-L3474](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3423-L3474)
- 豆包 `handleAdd` [L4507-L4561](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4507-L4561)

每次添加账号/重新登录都会遍历全部账号并逐条解密，用于查重。账号多（>50）时会产生大量 KV 读和 AES-GCM 解密，CPU 与延迟上升。

**建议**：维护一个「uid → id」的索引键（不含敏感信息），或把查重限制在最近 N 条；也可接受当前实现，但在 README 说明。

### 7.6 其它性能观察

| 编号 | 观察 | 位置 |
| --- | --- | --- |
| PERF-06 | 每次列表请求读 3 个月 `stat:` 计算连签（每平台 3 次 KV 读）；`loadAll` 四个平台约 12 次读 | [L466-L509](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L466-L509) |
| PERF-07 | `handleList` 对旧 metadata 逐条解密；META_VER 升级后会有一波全量读 | [L799-L851](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L799-L851) |
| PERF-08 | 页面打开时 Trae 旧记录补算会触发上游请求（UI-07） | [L8222-L8244](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8222-L8244) |
| PERF-09 | 单文件 470KB / 10k 行，IDE 解析、改动冲突、code review 成本高 | 全文件 |
| PERF-10 | 内嵌 180×180 PNG base64 约 25KB，放在源码常量里；对 Worker 包体影响不大 | [L6459-L6485](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6459-L6485) |

### 7.7 补充性能/可靠性观察（来自上传报告，已核实）

| 编号 | 等级 | 问题 | 说明/建议 | 位置 |
| --- | --- | --- | --- | --- |
| PERF-12 | P2 | 账号锁 TTL 120 秒可能短于单账号最坏耗时 | 多次 20s 超时 + 重试 + 令牌组合刷新 + 1.2s 余额补查可超过 120s；锁过期后并发任务仍可能同时轮换令牌。建议提高到 300s 或长任务续租；长期用 Durable Object | [L401-L406](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L401-L406)、[L210-L235](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L210-L235) |
| PERF-13 | P3 | Qoder 每个账号的 `riskHeaders` 可能读一次 KV | 一次签到里 `fetchCampaigns` 与 `claimCampaign` 都会调用；N 个账号 = N~2N 次读。建议请求内缓存 `machineIdentity` | [L3279-L3294](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3279-L3294)、[L3196-L3229](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3196-L3229) |
| PERF-14 | P3 | 旧 metadata 每次列表都走解密慢路径 | 解密成功后不回写 metadata，不活跃账号长期重复解密；建议回写或单独维护 `metaVer` 索引 | [L807-L816](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L807-L816) |
| PERF-15 | P3 | 整月统计 JSON 读改写 | 月末数据越大，`recordStats` 的读改写成本越高；建议按天分键 + 汇总，或限制保留天数 | [L534-L593](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L534-L593) |
| PERF-16 | P3 | 前端每次渲染重新绑定所有行事件 | `bindDel` 会遍历全表 `[data-del]` / `[data-one]` / `[data-rename]` 等；账号多时 DOM/监听器开销上升；建议事件委托到 `tbody` | [L7377-L7411](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L7377-L7411) |
| PERF-17 | P3 | 通知无重试、上游无熔断 | 渠道抖动时失败只记录一次；某平台持续 5xx 时每轮仍重试。建议通知失败重试 1 次，并对连续 5xx 平台做短时熔断 | [L5737-L5758](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5737-L5758) |
| REL-04 | P3 | 顶层 `scheduled` 没有 try/catch | `runAll` 内部虽已捕获大部分错误，但未预期的 rejection 只会进 Cloudflare 日志，用户无感知；建议捕获后写通知/KV 标记 | [L10103-L10122](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L10103-L10122) |
| REL-05 | P3 | `markFreshFailures` 抛错会跳过本次通知 | `runAll` 的 catch 会记录 `notifyError`，但不会发通知；KV 故障时可能「静默失败」。建议把「去重」与「发送」拆成两个独立 try | [L5309-L5316](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5309-L5316) |
| REL-06 | P3 | 通知渠道失败无重试 | Telegram/QQ/Bark/邮件都是单次发送；建议对 5xx/网络错误重试 1 次，并区分 4xx（配置错误） | [L5737-L5758](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5737-L5758) |
| REL-07 | P3 | 上游无熔断 | 平台持续 5xx 时，每轮 Cron 仍会打满每个账号；可加「平台级连续失败 N 次后跳过 X 分钟」 | 全局 |
| REL-10 | P3 | 平台级手动失败不会推送通知 | `notifyManualFailure` 只看 results 里带 `state` 的行；手动 `/api/run` 整体返回 `{error}` 时没有账号行，不会发通知。建议识别 `data.error` 并按平台级失败推送 | [L6152-L6172](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6152-L6172) |

### 7.8 死代码与重复实现

| 编号 | 内容 | 说明 |
| --- | --- | --- |
| MAINT-01 | `selfRunOne` | 定义并导出，但没有任何调用方；实际使用 `selfRunBatch` |
| MAINT-02 | 模块级 `scheduled` / `scheduledRun` / `env.SELF_ORIGIN` / 模块 `/cron` 分支 | 顶层 `scheduled` 已统一处理；`SELF_ORIGIN` 从未写入平台 env，模块路径实际不可用；模块 `/cron` 也会被外壳先拦截 |
| MAINT-03 | `bjHour`、`perAccountOverride`、`ACCT_PREFIX` 导出 | `bjHour` 未使用；`perAccountOverride` 只用于 `/api/version` 展示；`ACCT_PREFIX` 内部使用但导出无外部调用 |
| MAINT-04 | 四套 `traeFetch` / `wbFetch` / `qoderFetch` / `dbFetch` | 超时、重试、JSON 解析高度重复；建议抽 `makeUpstreamFetch` |
| MAINT-05 | `enc`/`dec` 别名、`PLATFORM_NAME` 与 `API_URL.name` 重复 | 轻微重复，可合并 |
| MAINT-06 | 接口命名不一致 | Trae 删除是 `/trae/api/accounts/remove`，其它平台是 `/api/remove`；Qoder/豆包信息接口叫 `inspect`，Trae/WB 叫 `info`。前端 `API_URL` 已分别映射，但文档/测试成本高；建议统一或至少在 README 标注差异 |
| MAINT-07 | 两套鉴权/编码工具重复 | `requireAdmin`（模块入口）与 `checkAdmin`（外壳）、`nvB64` 与 `b64encode`、`nvKey` 与 `_deriveKey` 各有一份实现；建议抽公共工具，减少行为漂移 |
| MAINT-08 | `__test` 具名导出 + 前端无测试 | `__test` 是为了 Node 测试；真实部署后建议访问 `/health` 验证具名导出不触发入口点校验。前端仍无 E2E/组件测试，建议 Playwright 冒烟覆盖登录、通知测试、签到按钮 |
| MAINT-09 | 加密/会话/统计逻辑与路由同文件耦合 | 难以单独复用/测试；建议至少把纯函数（加密、会话、统计）抽到独立模块 |
| MAINT-10 | 无结构化日志 / request id | 排障只能靠 Cloudflare 控制台；建议统一 `log(level, event, fields)`，在自请求/平台调用中带 trace id |
| MAINT-11 | 无指标 | 缺少成功率、耗时、上游错误码、KV 429、Cron 超时等指标；建议至少在 `/api/version` 或统计页暴露最近运行摘要 |
| MAINT-12 | 上游版本号硬编码 | Qoder 可用环境变量覆盖；Trae/Doubao 只能改代码，豆包老账号还被 `clientVersion` 冻结（LOGIC-31） |
| MAINT-13 | `META_VER` 手动维护 | 新增 metadata 字段需手动 +1，否则老记录不会补全新字段；建议加迁移脚本或自动回写 |
| MAINT-14 | 无 TypeScript/JSDoc | 公共函数/API 缺类型约束；建议至少给 kit、加密、会话、统计加 JSDoc |

### 7.9 自请求可靠性、KV 配额与通知频率（第二份报告，已核实）

| 编号 | 等级 | 问题 | 说明/建议 |
| --- | --- | --- | --- |
| PERF-18 | P2 | 自请求调用自身公网 URL，依赖 `WORKER_URL`/KV 学习 origin | `selfRunBatch` 用 `fetch(origin + path)`；workers.dev/同 zone 自请求存在 1042 或绕过 Worker 的风险。建议评估指向自身的 Service Binding（`env.SELF.fetch`），彻底去掉 origin 依赖；这也顺带解决首次 Cron 无 origin 的问题 |
| PERF-19 | P2 | KV 写入放大，免费版 1000 写/日 | 单账号约 7~10 次写（双层锁 put/delete、`putAccount` 1~3 次、统计锁、统计写入）；四平台合计约 100 个活跃账号的一轮就可能接近上限。去掉外壳锁、合并 `failStreak`、只在实际变化时写入可显著降低 |
| PERF-20 | P2 低 | 三轮 Cron 都发通知 | 未开 `onlyOnFailure` 的 Telegram/QQ 每天 3 条；QQ 主动消息默认上限也是 3 条，成功汇总可能把额度用光，失败通知反而发不出。建议 QQ 默认 `onlyOnFailure`，或只在当天最后一轮发成功汇总 |
| PERF-21 | P3 | 免费版 CPU 10ms 的边界 | Trae ECDSA 每次签名重新 `importKey` + BigInt 低 s 归一化；列表旧记录逐条解密；`buildStats` 180 天遍历；登录去重 O(n) 解密。免费版可能触发 1102；建议文档写明推荐付费计划，或缓存密钥/uid 索引 |
| PERF-22 | P3 | 每个分片自请求多一跳 HTTP | `selfRunBatch` 每片 1 次 fetch + 子调用处理；账号少时直接本地执行更快。可接受，建议按账号数自适应（少账号直跑） | [L648-L667](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L648-L667) |
| PERF-23 | P3 | 统计页用字符串拼接 `innerHTML` | 账号/天数多时渲染开销上升；当前规模可接受，超过几百账号建议虚拟滚动或 DocumentFragment | [L8038-L8120](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L8038-L8120) |

---

## 8. 文档一致性

### DOC-01（P1 中）`/cron?key=` 文档与实现矛盾

- README「方式 B：URL 参数」明确给出 `curl -X POST "https://你的域名/cron?key=..."`：[README.md#L194-L224](file:///E:/projects/cloudflare/workbuddy-trae-checkin/README.md#L194-L224)
- 文件头注释也写「X-Cron-Secret 或 ?key=」：[worker.js#L40-L44](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L40-L44)
- 实际 `requireCron` **只读请求头**：[worker.js#L5230-L5238](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5230-L5238)
- 测试明确断言查询参数口令应被拒绝：[cron.test.mjs#L14-L22](file:///E:/projects/cloudflare/workbuddy-trae-checkin/tests/integration/cron.test.mjs#L14-L22)

用户按 README 的方式 B 或 Windows `schtasks` 配置，会得到 401，定时任务静默失效。

**建议**：二选一，推荐**改文档**（保留「口令不进 URL」的安全设计）：删除方式 B 和 `?key=` 示例，Windows 示例改为 `-H "X-Cron-Secret: ..."`；同步修正文件头注释。

### DOC-02（P1 中）`SESSION_SECRET` 回退说明与实际实现不符

README 与注释声称 `INTERNAL_SECRET` 不配时自动改用 `SESSION_SECRET` / `ADMIN_TOKEN` 签名（[README.md#L32-L36](file:///E:/projects/cloudflare/workbuddy-trae-checkin/README.md#L32-L36)、[worker.js#L4996-L5003](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4996-L5003)），但平台 env 没有透传 `SESSION_SECRET`。这是 LOGIC-01 的文档侧表现。修复代码后此条自然消失；若选择改实现为只回退 `ADMIN_TOKEN`，需同步改文档。

### DOC-03（P2 低）其它注释漂移

| 位置 | 现状 | 实际 |
| --- | --- | --- |
| [worker.js#L40-L51](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L40-L51) | `/api/ping` 「成功返回 12 小时会话令牌」 | 只下发 HttpOnly Cookie，不在响应体返回令牌 |
| [worker.js#L53-L59](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L53-L59) | 描述 3 条 Cron | `wrangler.jsonc` 一致 ✅ |
| [worker.js#L43](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L43) | 「X-Cron-Secret 或 ?key=」 | 只接受 Header |
| [README.md#L180](file:///E:/projects/cloudflare/workbuddy-trae-checkin/README.md#L180) | 「限流冷却 55 分钟」等 | 这是 Trae 的值；WB/Qoder/豆包是 30 分钟，建议按平台列出 |
| [README.md#L371-L373](file:///E:/projects/cloudflare/workbuddy-trae-checkin/README.md#L371-L373) | 「单账号入口带 KV 锁」 | 代码有一层外层锁 + 一层模块锁，但键名不同（见 PERF-11） |
| QODER_MACHINE_* 配置说明 | 文档只写环境变量 | 实际控制台保存的 KV 优先，其次才是环境变量；README 应说明优先级 |

### PERF-11（P2 低）外层 run-one 锁与模块锁键名不一致，属于冗余而非互斥

**位置**：外层 [worker.js#L10072-L10084](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L10072-L10084) 使用 `lock:trae:acct:<id>`；模块 `withAccountLock` [L396-L418](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L396-L418) 在 `trae:` 前缀视图上使用 `trae:lock:acct:<id>`。

两把锁互不感知：

- 外层锁只能串行化「外层 run-one」之间的并发；
- Cron 的 run-batch 只拿模块锁；
- 两层锁都拿的 run-one 仍然依赖模块锁保护令牌轮换；
- 外层锁额外产生 3~4 次 KV 操作。

**建议**：删除外层锁，统一使用模块锁；或在设计上明确外层锁只用于「入口去重」，并改名为 `entry:` 前缀，避免误解。

### 8.4 与上传报告的差异汇总

完整逐条核实见 0.1 与 0.2。这里只列容易误导的几点：

1. **「无测试 / 无 CI / 无 lint / 无 wrangler 配置」均不成立**：当前仓库有 67 项测试、ESLint 配置、GitHub Actions 和 `wrangler.jsonc`。上传报告的审查对象是粘贴文本，缺少仓库上下文。
2. **F-07（全局 Esc 绕过 uiModal cleanup）不成立**：`uiModal` 自己的 `keydown` 监听仍会执行 `cleanup()`。
3. **S-15（`note.innerHTML` 使用 `location.origin`）不成立**：`location.origin` 在 `textContent`；`note.innerHTML` 是固定文案。
4. **L-23 对 `lastRunOf` 的判断不成立**：它用完整 ISO 字符串排序，跨年正确；只有表格「上次运行」列显示为 `MM-DD HH:mm` 后再按文本排序会跨年错序。
5. **S-09 对 `MASTER_KEY` 的判断部分不成立**：长度已强制 32 字节；真正缺的是 `ADMIN_TOKEN` / `CRON_SECRET` / `INTERNAL_SECRET` 的最小长度。
6. **L-19（统计包含已删除账号）是已注释的设计选择**：排行榜排除删除账号，平台/日汇总保留历史；不是实现错误。
7. **R-11 的说法偏重**：`markFreshFailures` 失败会跳过通知，但 `runAll` 仍会记录 `notifyError`。
8. **文件规模略有差异**：当前约 470 KB / 10,145 行；第一份上传报告为 481 KB / 10,146 行，第二份写「约 6000 行」，均基于较早/粘贴文本。
9. **第二份报告的「无 lint」不成立**：仓库有 ESLint；缺的是 TypeScript/JSDoc 与 Prettier。「前端完全没有测试」属实，但后端纯函数/集成测试已有 67 项。
10. **第二份报告的「二三十个账号就触顶 KV 1000 写/日」偏保守**：单账号约 7~10 次写，四平台合计约 100 个活跃账号的一轮才接近上限；多轮失败/通知去重会继续消耗。

---

## 9. 测试覆盖评估

### 9.1 现有测试的优点

- 67 项测试全部通过，覆盖：
  - 四平台签到主流程（mock 上游 + 真实 KV + 真实路由）
  - 登录/会话/Cookie 标志/限流/登出
  - 通知配置脱敏、Bark 内网拦截、失败推送去重
  - 统计聚合、delta 合并、已删除账号过滤
  - 并发 run-one、删除与签到并发
  - 加密 AAD、会话签发/验签、HMAC 内部令牌、SSRF 辅助函数
  - 静态资源/ETag/公开入口
- CI 覆盖 Node 22/24，执行 `node --check`、lint、test。
- Miniflare 使用真实 KV 与真实 Worker 入口，不是纯 mock。

### 9.2 关键覆盖缺口

| 缺口 | 说明 | 建议 |
| --- | --- | --- |
| UI 行为 | 页面 JS 只有语法/HTML id 检查；`no-undef` 关闭；通知配置加载竞态无测试 | 加浏览器 ESLint + Playwright/最小 E2E；至少覆盖登录、通知测试、配置加载前保存、签到按钮 |
| 环境变量管道 | `SESSION_SECRET`/`RUN_BUDGET_MS` 没有从外壳透传到模块 | 加集成测试：不同 env 组合下的分片/预算行为 |
| 自请求回退 | 现有「未配置 INTERNAL_SECRET」用例只放 1 个账号 | 改为 7+ 账号，断言无 busy |
| WB 冷却 / 令牌 | 只断言 429 后 state=rate；没有 401/不透明令牌刷新用例 | 预置 cooldown 断言上游 0 调用；覆盖不透明令牌、401、刷新后成功 |
| 豆包版本 | 没有覆盖 `clientVersion` 旧值/升级行为 | 断言请求参数使用当前上游版本，或明确 per-account 覆盖 |
| 登录限流向量 | 只测 POST body；未测 GET + 头 | 增加 GET/Authorization 的 429 测试 |
| 登录流程 | WB/Qoder 的 start/poll 成功路径没有端到端测试 | mock state/poll，覆盖重复扫码去重 |
| 设备身份 | `machine/save/clear` 无测试 | 覆盖地区校验、账号级/地区级优先级 |
| 豆包更新/开关 | `cookie/mode` 无测试；本次已确认「失效 Cookie 覆盖旧值」「重复添加忽略 kind/autoClaim」 | 覆盖成功/失效两条 Cookie 路径与重复添加字段合并 |
| Qoder 429 / 异常状态 | 没有断言 429 应为 `rate`；没有覆盖 `trackFailStreak` 的 patch 合并 | 加状态分类与异常持久化测试 |
| 损坏记录 | 只测 API broken 标记 | 覆盖 UI 展示与删除（若实现） |
| 长任务/超时 | 没有 >6 账号 + 慢上游 + 无 INTERNAL_SECRET 的组合 | 加超时/预算/降级测试 |
| 统计语义 | 没有状态覆盖、混合单位、90 天连签的测试 | 按修复后的规则补 |

### 9.3 流程建议

1. 把页面 JS 从模板字符串迁到 `public/app.js`（构建时内联也可以），让 ESLint 使用 `browser` 环境并开启 `no-undef`；本次 `prefix` 问题就能在 CI 拦住。
2. 对 `worker.js` 增加 `no-floating-promises` 类规则（需 TypeScript 或 eslint-plugin），减少漏 `await`。
3. 对 API 请求体做 schema 校验（可用轻量手写校验），避免 `String(object)` 这类隐式转换。
4. 在 CI 中加 `wrangler deploy --dry-run`，确保包体/绑定配置始终可构建。

---

## 10. 优先级修复清单

### P0（建议立即修复）

1. **LOGIC-01 自请求密钥回退链**
   - 四个 env 构造器补 `SESSION_SECRET`（并顺带补 `RUN_BUDGET_MS`）。
   - 或统一 `internalSecret` 只使用 `INTERNAL_SECRET || ADMIN_TOKEN`，同步改 README。
   - 增加 7+ 账号、`INTERNAL_SECRET=''` + `SESSION_SECRET` 有值的集成测试。

2. **SEC-01 登录限流绕过**
   - 任何「密码候选」（body 或请求头）都走边缘限流 + KV 失败计数。
   - 纯 Cookie 会话探测不计失败。
   - 增加 GET/Authorization 向量的 429 测试。

3. **UI-01 通知测试按钮 `prefix`**
   - 移除/定义 `prefix`；详细设置测试带对应 channel。
   - 页面 JS 开启 `no-undef` 严格检查。

### P1（本迭代修复）

4. **DATA-01 豆包 Cookie 覆盖**：`handleAdd` / `handleCookie` 先探测候选 Cookie，成功后再提交；`token_dead` 时保留旧值并明确提示「新 Cookie 无效，未覆盖」。补两条失效路径测试。
5. **LOGIC-30 WorkBuddy 令牌刷新**：不透明 accessToken 不再视为永久有效；401/403 时刷新一次并重试；业务错误码识别为 `token_dead`。补三条测试。
6. **LOGIC-15 Qoder 429 分类**：列表与 claim 的 429 都改为 `rate`，不计 `failStreak`、不计失败率、通知不列失败。
7. **LOGIC-16 异常状态丢失**：`trackFailStreak` 接受 patch 并合并到 latest，或把异常状态与 failStreak 合并成一次写入。
8. **LOGIC-02 WB 冷却**：入口判断 `cooldownUntil`，UI 显示冷却。
9. **LOGIC-03 `RUN_BUDGET_MS`**：env 透传 + 集成测试。
10. **PERF-01/02 分片与超时**：分片大小可配（Trae 建议 4）、子调用单账号超时、父调用超时与重试策略对齐。
11. **LOGIC-04 Qoder 权益判定**：只认权益行自身的 CLAIMED。
12. **LOGIC-08 损坏记录**：列表提示 + 删除入口。
13. **PERF-04 KV 重试**：`kvRetry` 改为大小写不敏感、等待 ≥1s；合并 `failStreak` 写入。
14. **LOGIC-31 豆包版本冻结**：不再把 `clientVersion` 写进账号，或读取时忽略旧值；提供迁移。
15. **DOC-01/02**：删除 `/cron?key=` 或实现它；修正 `SESSION_SECRET`、`/api/ping` 注释。

### P2（下个迭代）

16. **PERF-03 全局预算 / 并行平台 / 后台任务化**。
17. **LOGIC-17 豆包重复添加**：更新 `kind/autoClaim`，或在响应中明确未修改。
18. **PERF-12 / LOGIC-37 账号锁一致性**：TTL 提高到 300s 或续租；文档明确 KV 锁是 best-effort；把 `trackFailStreak` 挪进锁内；严格一致性用 Durable Object。
19. **PERF-18 自请求可靠性**：评估指向自身的 Service Binding，去掉对 `WORKER_URL`/KV origin 的依赖。
20. **PERF-19 KV 写入量**：去掉外壳双层锁、合并写入、只在实际变化时写；按免费版 1000 写/日估算账号规模。
21. **PERF-20 通知频率**：QQ 默认 `onlyOnFailure`，或仅当天最后一轮发成功汇总。
22. **UI-13/UI-14**：通知配置加载前禁用保存；子弹窗只保存自身渠道；精简操作列，删除移入菜单。
23. **SEC-02~SEC-14**：诊断黑名单、v1 迁移、chunked body、通知错误脱敏、会话维度、密钥长度、IP 锁隔离、配置/错误信息、邮件/CSV 加固、密钥轮换、IPv6 /64、nvSeal AAD、Trae latest 回落。
24. **LOGIC-05 统计状态优先级**、**LOGIC-06 混合单位说明**、**LOGIC-07 连签范围**、**LOGIC-36 skipped 口径**。
25. **PERF-05/13/14/15/16/17/21**：O(n) 解密、机器身份缓存、metadata 回写、按月统计、前端事件委托、通知重试/熔断、CPU 10ms 边界。
26. **REL-04~07**：`scheduled` catch、通知去重解耦、通知重试、上游熔断。
27. **可维护性**：拆分 `worker.js`、统一四个 fetch 封装、删除死代码、统一接口命名、合并重复鉴权/编码工具。

> **特别提示**：SEC-13（`MASTER_KEY` 轮换/迁移）不要和普通 P2 一起拖。它决定「换钥/事故恢复」的成本，建议单独排期；在迁移工具完成前，README 必须明确「不要直接换钥，否则全部账号需重新扫码」。

### P3（长期/可选）

28. **LOGIC-18~29、LOGIC-32~35**：Trae accessToken 保存、查重 fallback、豆包 `total_credits`/容器识别/`already` 到账、Qoder Origin/ACTION_PRIORITY、`api()` 非 JSON、`totalSigned`/plan/统计命名、表头跨年排序、delta 合并顺序、旧 metadata 回写、锁外 failStreak、WB 业务错误码。
29. **UI-10~UI-12、UI-15、UI-16**：退出清理缓存、`esc` 单引号、豆包本次列转义、A11y 结构、Cron 状态/移动端说明/登录文案/内联样式、搜索筛选分页。
30. 账号启用/停用、批量操作、导入导出（不含密钥）、按平台通知过滤、Trae 设备密钥管理、Qoder 领取开关、单账号签到历史。
31. 登录历史/审计日志、2FA、按设备吊销会话、Cloudflare Access。
32. 真实免费版配额压测与长稳测试。
33. **本轮补充的低频项**：LOGIC-38（run-batch 截断）、REL-10（平台级手动失败通知）、PERF-22（自请求多一跳）、PERF-23（统计 innerHTML）、MAINT-09~14（耦合/日志/指标/版本号/META_VER/类型）。

---

## 11. 评分

| 维度 | 分数 | 说明 |
| --- | --- | --- |
| 安全 | 8.1 / 10 | 基线很强；扣分在登录限流绕过、诊断黑名单、v1 AAD、chunked body、IP 锁连带、配置/错误信息暴露、IPv6 /64 |
| 逻辑正确性 | 7.0 / 10 | 幂等/令牌轮换/统计设计成熟；新增扣分：WB 令牌不刷新、豆包 Cookie 覆盖、Qoder 429 分类、异常状态丢失、WB 冷却、豆包版本冻结 |
| UI / UX | 7.7 / 10 | 响应式、深色、A11y 基础好；扣分在通知测试按钮、操作列过挤、配置加载竞态、加载竞态、菜单隐藏竞态 |
| 功能完整性 | 8.0 / 10 | 四平台主流程完整；缺损坏记录管理、启停、批量操作、导入导出、Qoder 开关、运行历史 |
| 性能与限制 | 6.6 / 10 | 分片/预算/重试设计有意识；但 6 账号分片、90s 超时、KV 写放大、锁 TTL、自请求 origin、CPU 10ms 边界仍有风险 |
| 可维护性 | 6.3 / 10 | 单文件 10k 行、重复 fetch/鉴权/编码实现、接口命名不一致、死代码、文档漂移 |
| 测试 | 8.0 / 10 | 67 项真实集成测试是亮点；UI/环境变量/冷却/限流向量/豆包 Cookie 失效/WB 令牌缺口明显 |
| 文档 | 6.5 / 10 | 整体详细；`/cron?key=`、`SESSION_SECRET`、`RUN_BUDGET_MS`、豆包版本号与实现不一致 |

**综合：7.7 / 10（良好，但有必须先修的 P0/P1）**。

与初版报告相比，本次整合新增确认了 1 个凭据覆盖问题（豆包 Cookie）、2 个状态分类/持久化问题（Qoder 429、`trackFailStreak`）、1 个平台令牌健壮性缺口（WB 401 不刷新）和豆包版本冻结问题，因此逻辑、性能与可维护性评分小幅下调。

如果只看代码质量与安全意识，这个项目明显高于同类个人工具；但「配置了 SESSION_SECRET 就只签前 6 个账号」「通知测试按钮不可用」「登录限流可绕过」「豆包错误 Cookie 会覆盖有效登录态」「WB 令牌失效后每天重复失败」这几件事，足以让用户对「功能完整、安全可靠」产生怀疑，建议优先修复并补回归测试。

---

## 附录 A：复现与验证命令

```powershell
# 静态检查
npm run lint

# 单元 + 集成测试（约 90 秒）
npm test

# Worker 打包检查
npx wrangler deploy --dry-run

# 严格扫描页面 JS（本次审查使用临时 flat config，未提交）：
node scripts/lint-page.mjs
# 再用 ESLint 开启 no-undef + browser globals 扫描 .wrangler/page-lint.js
```

定向运行时复现使用项目自带的 `tests/integration/helpers.mjs`（Miniflare + 真实 KV）：

1. **WB 冷却**：seed WB 账号 `cooldownUntil = now + 30min`，调用 `/wb/api/run-one`，观察 `state=checked` 且 `daily-checkin` 被调用。
2. **登录限流**：配置 `LOGIN_LIMITER` 为 2/60s，连续 8 次 `GET /api/ping` + 错误 `X-Admin-Token`，观察无 429；随后正确密码仍 200。
3. **自请求回退**：7 个 Trae 账号，`INTERNAL_SECRET=''` + `SESSION_SECRET` 有值，调用 `/trae/api/run`，观察 `busy=1`；配置 `INTERNAL_SECRET` 后全部执行。

> 说明：本报告未执行完整浏览器 E2E；UI 结论来自代码、DOM/资源检查与严格 ESLint。修复 P0/P1 后建议补一次真实浏览器回归（登录 → 四平台列表 → 单账号签到 → 通知测试 → 统计/导出 → 移动端布局）。

## 附录 B：关键代码索引

| 主题 | 位置 |
| --- | --- |
| 文件头架构与路由说明 | [worker.js#L1-L60](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L1-L60) |
| 共享加密/KV 锁/并发池 | [worker.js#L63-L337](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L63-L337) |
| 平台共用管道 | [worker.js#L340-L988](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L340-L988) |
| Trae 签到 | [worker.js#L1471-L1720](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L1471-L1720) |
| WB 签到 | [worker.js#L2684-L2816](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L2684-L2816) |
| Qoder 签到 | [worker.js#L3609-L3813](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L3609-L3813) |
| 豆包签到 | [worker.js#L4367-L4502](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4367-L4502) |
| 绑定适配/env | [worker.js#L4833-L4893](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4833-L4893) |
| 会话/限流/鉴权 | [worker.js#L4986-L5263](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L4986-L5263) |
| 通知 | [worker.js#L5541-L6172](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L5541-L6172) |
| 统计 | [worker.js#L6181-L6427](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6181-L6427) |
| 页面 JS | [worker.js#L6913-L9301](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L6913-L9301) |
| 页面 HTML | [worker.js#L9303-L9733](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9303-L9733) |
| 顶层路由/外壳 | [worker.js#L9735-L10145](file:///E:/projects/cloudflare/workbuddy-trae-checkin/worker.js#L9735-L10145) |
| README 定时任务 | [README.md#L164-L230](file:///E:/projects/cloudflare/workbuddy-trae-checkin/README.md#L164-L230) |
| README 路由表 | [README.md#L377-L399](file:///E:/projects/cloudflare/workbuddy-trae-checkin/README.md#L377-L399) |
| CI | [.github/workflows/test.yml](file:///E:/projects/cloudflare/workbuddy-trae-checkin/.github/workflows/test.yml) |

## 附录 C：两份上传报告条目核对表（全量）

> 状态含义：✅ 已整合到正文；◐ 部分成立/已修正；❌ 不成立；➕ 本轮补充。
> 条目编号沿用上传报告；本报告行号以当前 `worker.js` 为准。

### C.1 第一份《代码全方位审查报告》

| 条目范围 | 核对结果 |
| --- | --- |
| S-01 ~ S-21 | **全部逐条核对**。✅ S-01→SEC-01、S-02→LOGIC-01、S-03→SEC-06、S-04→SEC-10、S-05→SEC-13、S-06/S-07/S-08→SEC-08、S-10→SEC-09、S-11/S-12→UI-11、S-13/S-14/S-19→SEC-12、S-16/S-17/S-18/S-20→SEC-11、S-21→0.1（模块内部不可达）。◐ S-09 部分成立（长度已校验，随机性无法校验）。❌ S-15（`note.innerHTML` 用 origin）不成立。 |
| F-01 ~ F-13 | ✅ F-01→UI-01、F-02→DATA-01、F-03/F-04→UI-08、F-05/F-06/F-13→UI-12、F-08→UI-09、F-09→LOGIC-08、F-10→UI-11、F-11→LOGIC-23、F-12→UI-10。❌ F-07（全局 Esc 绕过 cleanup）不成立。 |
| R-01 ~ R-19 | ✅ R-01→PERF-04/19、R-02→PERF-02、R-03→PERF-03、R-04→PERF-12、R-05/R-06→LOGIC-37、R-07→PERF-02、R-08→PERF-03、R-09→PERF-12、R-10→REL-04、R-12→LOGIC-28、R-13→SEC-06、R-15/R-16→PERF-17、R-17→6.2。◐ R-11 部分成立（仍记 `notifyError`）。➕ **R-14**（`revokeSessions` KV 写失败只本地生效）→ SEC-06；➕ **R-18**（平台级手动失败不推送）→ REL-10；➕ **R-19**（run-batch 静默截断）→ LOGIC-38。 |
| L-01 ~ L-26 | ✅ L-01→LOGIC-16、L-02→LOGIC-15、L-03/L-11→LOGIC-20、L-04→LOGIC-17、L-06→LOGIC-18、L-07/L-08→LOGIC-19、L-09→LOGIC-21、L-10→LOGIC-22、L-12→LOGIC-15、L-13→LOGIC-09/32、L-14→LOGIC-05、L-15→LOGIC-24、L-16→LOGIC-25、L-17→LOGIC-26/36、L-18→LOGIC-07、L-20→LOGIC-28、L-21→LOGIC-29/PERF-14、L-22→LOGIC-08、L-24→UI-11、L-25→UI-11、L-26→LOGIC-23。◐ L-19 是已注释的设计选择（0.1）；L-23 对 `lastRunOf` 不成立、表格排序部分成立（0.1/LOGIC-27）。 |
| P-01 ~ P-14 | ✅ P-01→PERF-05、P-02→PERF-14、P-03→PERF-13、P-04→PERF-06、P-06→PERF-03、P-08→PERF-15、P-09→PERF-04/19、P-10→SEC-04、P-11→PERF-16、P-13→PERF-10、P-14→PERF-09/MAINT。◐ P-05 估算已修正（最多约 28 次月键读，见 0.1）。➕ **P-07**（自请求多一跳）→ PERF-22；➕ **P-12**（统计 innerHTML）→ PERF-23。 |
| M-01 ~ M-12 | ✅ M-01/M-02/M-12→MAINT-01~07、M-04→MAINT-14、M-10→MAINT-12、M-11→MAINT-13。◐ M-05/M-06/M-07（无测试/无 lint/无 CI）与当前仓库不符，已在 0.1/8.4 修正。➕ **M-03**（逻辑与路由耦合）→ MAINT-09；➕ **M-08/M-09**（无结构化日志/指标）→ MAINT-10/11。 |

### C.2 第二份《签到控制台 Worker 审查报告》

| 上传章节 | 核对结果 |
| --- | --- |
| §1.1 ~ §1.7 | ✅ §1.1→UI-01、§1.2→LOGIC-01、§1.3→LOGIC-30、§1.4→LOGIC-02、§1.5→LOGIC-31、§1.6→LOGIC-16、§1.7→DOC-01/MAINT-02/DOC-03（QODER 优先级）。 |
| §2.1 ~ §2.3 | ✅ §2.2→SEC-01；§2.3 全部映射到 SEC-04/06/07/11/13/14、LOGIC-37；其中 `__test` 标注为部署前验证项。 |
| §3.1 | ✅ 双层锁→PERF-11；`trackFailStreak` 锁外→LOGIC-32；KV best-effort + 边缘缓存→**LOGIC-37（本轮补充）**。 |
| §3.2 | ✅ Trae 子请求→PERF-01；WB 令牌/业务码→LOGIC-30/35；Qoder ACTION_PRIORITY→LOGIC-33；Qoder 429→LOGIC-15；豆包 already→LOGIC-34。 |
| §3.3 | ✅ skipped 口径→LOGIC-36；`summary.month`→LOGIC-26/36；`backfillTraeRows`→UI-07。 |
| §4.1 ~ §4.5 | ✅ Cron 预算→PERF-03；Service Binding→PERF-18；KV 写入配额→PERF-19；CPU 10ms→PERF-21；通知频率/QQ→PERF-20。 |
| §5.1 ~ §5.2 | ✅ 操作列/删除→UI-14；Cron 状态/移动端说明/登录文案/内联样式→UI-15；通知加载竞态/子弹窗保存→UI-13；ctxDelete ARIA→UI-14；Tabs→UI-12；搜索筛选→UI-16。 |
| §6 | ◐ 「约 6000 行」「无 lint」与当前仓库不符 → 0.2/8.4；死代码/接口命名/重复实现→MAINT-01~07；前端无 E2E 属实，后端已有 67 项测试（MAINT-08）。 |
| §7 | ✅ 功能缺口全部映射到 6.2/6.3（Trae 国际版、启停、历史、导出、密钥轮换、Cron 状态、批量操作、版本热更新）。 |
| §8 | ✅ 优先级已合并到第 10 节；P0/P1 与本次结论一致。 |

### C.3 本轮新增补充项

| 条目 | 补充位置 | 说明 |
| --- | --- | --- |
| S-07 WB 登录 state 明文 | SEC-08 | 只含 region/时间，低敏，但应列入数据存储说明 |
| S-20 `/api/notify` 回显标识符 | SEC-11 | 密钥已脱敏，chatId/appId/openid/邮箱仅管理员可见 |
| R-14 登出 KV 写失败 | SEC-06 | 仅本地 isolate 生效，其他 isolate 旧会话仍可用 |
| R-18 平台级手动失败不推送 | REL-10 | `notifyManualFailure` 只处理账号级 state |
| R-19 run-batch 截断 | LOGIC-38 | 超过 6 个 id 被静默丢弃 |
| P-07 自请求多一跳 | PERF-22 | 少账号时可直接本地执行 |
| P-12 统计 innerHTML | PERF-23 | 当前规模可接受，大账号量再优化 |
| M-03 逻辑与路由耦合 | MAINT-09 | 建议抽纯函数模块 |
| M-08 无结构化日志 | MAINT-10 | 建议加 request id/trace |
| M-09 无指标 | MAINT-11 | 建议暴露成功率/耗时/错误码 |
| M-10 版本号硬编码 | MAINT-12 | Trae/豆包只能改代码，豆包还被 LOGIC-31 冻结 |
| M-11 META_VER 手动 | MAINT-13 | 建议迁移脚本/自动回写 |
| M-04 无类型 | MAINT-14 | 建议 JSDoc/TypeScript |
