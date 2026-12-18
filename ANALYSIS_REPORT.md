# 项目全面审查与复核报告（第二版）

> 审查对象：`e:\projects\cloudflare\workbuddy-trae-checkin`（当前 `main`，commit `7d554ef`，BUILD `2026-12-10a`）
> 本版内容：在第一版全面审查基础上，**复核并整合用户上传的第二份审查报告**（下称「上传报告」），逐条核对源码、测试、CI 与官方文档；对上传报告中不实/过时/夸大的表述做了更正，并在第十节列出逐条复核结论。
> 审查方式：通读 [worker.js](worker.js)（16,636 行 / 768,085 字节，含后端、内嵌 CSS/JS/HTML）、配置文件、测试与脚本；运行 `npm run lint`、`npm run test:unit`、`npm run test:integration`；用脚本统计 CSS 断点/字号/ARIA/`innerHTML` 等数据；Web 核实 Cloudflare 免费计划对 Durable Objects 的支持情况。
> 结论概览：**整体工程素养较高，安全基线扎实，功能覆盖完整；本次整合后共有 5 个 P0/P1 高优先级问题**（1 个签到管道回读覆盖风险、1 个 `putAccount` tombstone 静默失败风险、1 个新增账号乐观更新约定回退、1 个真实弹窗层级/焦点缺陷、1 个移动端卡片布局缺陷），另有约 20 项中优先级和一批低优先级改进项。

---

## 修复进度（单文件约束，逐项原子提交）

| 编号 | 状态 | 说明 |
| --- | --- | --- |
| H1 | ✅ 已修 | 签到后回读覆盖：failStreak 合并改用签到期间最后写入的内存对象，新增最终一致 KV 单测 |
| H2 | ✅ 已修 | Trae claim / Qoder poll 返回完整账号快照；前端乐观插入并定时重拉；补 2 条 E2E |
| H5 | ✅ 已修 | putAccount tombstone 读取失败改为重试 3 次后抛错；写入失败记录日志与指标；新增单测 |
| H3 | ✅ 已修 | 弹窗按实际打开顺序管理层级/焦点/Esc；uiModal 移至末尾；新增嵌套弹窗 E2E |
| H4 | ✅ 已修 | 移动端卡片标题样式改到 `.labcell`，E2E 校验边框/字号/伪元素 |
| M1–M4 | ✅ 已修 | M1 按钮保留 SVG；M2 中文搜索；M3「本次」排序；M4 备注编辑期间暂存数据、结束编辑自动补渲染；均含 E2E |
| M5–M7 | ✅ 已修 | M6 会话登记失败返回 503；M5 二维码服务端白名单拉取转 data URL；M7 分片自请求不可用时返回 warning，/api/version 与 Cron 状态明确告警 |
| M8–M10、M21 | ✅ 已修 | M8 UA 换行；M9 触屏命中区放大；M21 触屏输入 16px；M10 改为容器查询（1180px）并让单列侧栏自适应铺满；CSS 令牌/回退/高对比度细节同步修复；字号收敛为 6 级 `--fs-*` 令牌（117 处声明） |
| M11–M13 | ✅ 已修 | M11 账户信息弹窗实时查询后同步列表；M12 统计页 resize 仅重绘图表并保留展开态；M13 柱状图 y 轴上限修正（含 E2E 校验） |
| M14–M16 | ✅ 已修 | M14 导出/迁移并发读取、批量启停/删除并发 4 路、导入批次降至 20；M15 异常落盘统一；M16 通知弹窗复位与失败恢复 |
| M17–M23 | ✅ 已修 | M17 run-all 后台任务+共享 deadline+api 超时；M18 透传 ctx；M19 错误显示当前标签；M20 会话存活 15s 缓存 + sessions metadata 免 N+1；M22 后台标签页暂停轮询；M23 COOP 改为 same-origin-allow-popups 并补响应头测试 |
| L1–L14 | ✅ 已修 | L1–L8、L10–L14 已修；L9 保持单文件前提下完成平台注册表、五平台渲染统一、kit 别名收口、注释漂移清理与 ESLint 规则加强；安全建议 S2/S5 已落地，S1/S3/S4 属可选或 KV 架构残余（已在报告标注） |
| L9 / 架构 | ✅ 已修 | 保持单文件：新增 PLATFORMS 注册表（后端路由/统计/导出/通知/前端列表共用）、5 个 renderXxx 合并为 renderAccountTable、kit 别名解构收口、残留“四个平台”文案清理、ESLint 启用 no-var/prefer-const/eqeqeq/no-unused-vars=error |

> 说明：用户明确要求**保持单文件不拆分**，因此第七节中「拆分为 src/ 多文件」的架构建议按「单文件内部分区/去重 + 保留单文件部署」执行，其余问题逐项修复。

---

## 一、项目结构与总体评价

| 维度 | 现状 | 评价 |
| --- | --- | --- |
| 架构 | 单文件 Cloudflare Worker（5 平台 + 控制台 + 统计 + 通知 + 备份） | 部署简单，但可维护性已接近单文件上限 |
| 后端 | `makePlatformKit` 统一账号存储/锁/列表/批量/统计，5 个平台模块 | 公共管道设计好，平台侧仍有明显样板重复 |
| 前端 | 模板字符串内嵌 CSS（约 54 KB）/ JS（160,094 字符，约 181 KB UTF-8）/ HTML，无构建、无第三方依赖，纯 SVG 图表 | 零依赖、体积小、风格统一；5 套渲染函数高度重复 |
| 安全 | HttpOnly+`__Host-` 会话 Cookie、PBKDF2/HKDF、AES-GCM+AAD、HMAC 自请求令牌、CSRF 校验、限流、CSP、日志脱敏 | **基线扎实**，残余风险主要来自 KV 最终一致性 |
| 测试 | 69 单测 + 145 集成 + 19 E2E = **233 个用例**（已核实），`__test` 出口，页面 JS 单独 ESLint | 覆盖主路径较好；缺 KV 异常注入、弹窗堆叠与 a11y 自动化 |
| 设计系统 | shadcn 风格 token、明暗主题、侧边栏折叠、底部导航、移动端卡片表、底部弹层 | 视觉体系完整，细节 bug 与断点策略需修 |
| CI | `.github/workflows/test.yml`：Node 22/24 矩阵（`node --check` + lint + unit/integration）+ 独立 E2E job | 基本完整；缺部署预演、体积检查、覆盖率、a11y 扫描 |

**做得好的地方（应保持）**：事件委托、乐观更新、账号锁与 tombstone、AES-GCM AAD v2、内部自请求 HMAC+一次性使用、CSV 公式注入防护、Bark SSRF 校验、CSP、焦点陷阱/Esc 栈/方向键导航、reduced-motion、可折叠数据表等无障碍处理，明显高于同类个人项目平均水平。上传报告也指出：**鉴权链路、内部令牌 v2、会话、加密存储、CSRF 三重拦截、安全响应头、统一 `esc()`（40 处 `innerHTML` 全部配套，已核实数量为 40）、先查后签、配额意识**均值得保留，不能重构时拆坏。

**注**：上传报告中的 10 分制评分（安全 9.0、功能 9.0、可维护性 4.5 等）属于主观评价，不作为事实核查项，本报告不将其作为结论依据。

---

## 二、问题总览（按严重级别）

| 编号 | 级别 | 类别 | 问题摘要 | 位置 |
| --- | --- | --- | --- | --- |
| H1 | **P0** | 逻辑/数据 | 签到后立即回读 KV 并写回，可能用旧快照覆盖刚轮换的令牌与签到结果 | `worker.js:803-812` |
| H2 | **P0** | 功能约定 | Qoder / Trae 新增账号接口未返回账号快照，前端未做乐观更新，新增账号可能延迟出现 | `worker.js:3018, 4634, 13532-13537, 13722-13726` |
| H5 | **P0** | 逻辑/数据 | `putAccount` 读 tombstone 出错时静默放弃写入，且签到轮换后 `putAccount` 返回值未检查 → 新刷新令牌可能丢失 | `worker.js:972-984, 2184`（整合自上传 B1） |
| H3 | **P1** | UI/交互 | `uiModal` 被后声明的弹窗遮挡且焦点陷阱按 DOM 顺序选错弹窗，确认框在备份/设备身份弹窗下不可见 | `worker.js:15719-15868, 13415, 14366, 14722, 14396` |
| H4 | **P1** | UI/响应式 | 移动端卡片标题样式落在复选框 `td.sel` 上，备注单元格失去标题分隔与字号 | `worker.js:10985-10987` 等 |
| M1 | P1 | UI/交互 | 「立即签到」按钮执行一次后 SVG 图标永久丢失 | `worker.js:13158, 13185` |
| M2 | P1 | 功能/搜索 | 搜索框占位符声称支持中文状态/地区/类型，实际只匹配英文原始字段 | `worker.js:11575-11583` 及各 placeholder |
| M3 | P1 | 逻辑 | 「本次」列可点排序但 `sortValue` 无对应分支，排序完全无效 | `worker.js:11645, 11710, 11779, 11842, 12476, 12165-12181` |
| M4 | P1 | 逻辑/UX | 备注编辑中 `load()` 直接丢弃响应，后台刷新数据/状态丢失 | `worker.js:13120` |
| M5 | P1 | 功能 | 豆包二维码若上游返回 http(s) 图片地址会被 CSP 拦截，二维码空白且无提示 | `worker.js:5982-5984, 7943` |
| M6 | P1 | 逻辑 | 会话登记写入 KV 失败时登录接口仍返回成功，但随后所有请求 401（与注释相反） | `worker.js:8142-8148, 8193-8197` |
| M7 | P1 | 部署/逻辑 | 未配 `WORKER_URL`/`SELF` 且管理员未登录时，Cron 每平台只跑一个分片，其余账号静默跳过 | `worker.js:8448-8450, 1258-1281` |
| M17 | P1 | 逻辑/可用性 | `/api/run-all` 为长同步请求，各平台重复计 240s 预算、总时长可能超标，前端 `api()` 无超时/进度 | `worker.js:16383-16388, 8909, 1217, 11358-11385`（整合自上传 C1） |
| M8 | P2 | UI/组件 | 「登录设备」弹窗 UA 字符串 `white-space:nowrap` 溢出裁切 | `worker.js:11121, 14424` |
| M9 | P2 | UI/触控 | 触屏下表格操作按钮 28px、右键菜单项 32px、图标按钮 34px、分页 34px、铅笔 32px、异常按钮 28px，低于 44px 触控目标 | `worker.js:10832-10833, 10820-10827, 11180, 10623` |
| M10 | P2 | UI/响应式 | 双列布局断点 1759px 过高，1366/1440/1536 笔记本永远单列且侧栏仅 400px 宽；8 个断点零碎 | `worker.js:10968-10971, 10629` 及全文 CSS 断点 |
| M11 | P2 | 逻辑不一致 | 信息弹窗「实时查询最新」不更新列表数据，与「查余额」行为不一致 | `worker.js:12352-12403, 12116-12159` |
| M12 | P2 | UI/交互 | 统计页任意 resize 全量重渲染，`<details>` 展开态与焦点丢失 | `worker.js:13433-13438` |
| M13 | P2 | UI/图表 | 柱状图最大值恰为整刻度时 y 轴多加一档（max=100 → 顶到 200，柱高只剩一半） | `worker.js:12594` |
| M14 | P2 | 性能/规模 | 导出、密钥迁移、批量启停/删除、导入均为单请求串行全量操作，账号多时易超时/超 CPU/KV 配额 | `worker.js:8719-8745, 8477-8597, 1499-1539, 1443-1471, 8762-8813` |
| M15 | P2 | 逻辑一致性 | 批量路径 `runIdsLocally` 捕获异常后未落盘 `lastState/lastMsg/failStreak` | `worker.js:1189-1191` vs `1325-1334` |
| M16 | P2 | UI/交互 | 通知配置加载失败后按钮未恢复可用；「显示密钥」切换状态跨弹窗残留 | `worker.js:16161-16163, 14208-14214` |
| M18 | P2 | 逻辑/可维护 | `runPlatform` 传入空 `ctx`，未来模块内使用 `ctx.waitUntil` 会被静默丢弃 | `worker.js:8446-8459`（整合自上传 C2） |
| M19 | P2 | UI/交互 | 「全部签到」失败时错误只写进 Trae 标签，其他标签页只能看到 toast | `worker.js:13265`（整合自上传 C3） |
| M20 | P2 | 性能 | `verifySession` 每个已登录请求读一次 KV；`/api/sessions` 串行 N+1 读取 | `worker.js:8179-8202, 16182-16196`（整合自上传 B3/B4） |
| M21 | P2 | UI/移动端 | iOS Safari 聚焦小于 16px 的输入框会自动放大页面（登录、改备注、Cookie、验证码均会触发） | 全局 `input,select,textarea{font:inherit}`、各输入框 12–13.5px（整合自上传 D2） |
| M22 | P2 | 性能/交互 | 五个扫码/设备码登录用固定 `setInterval` 轮询，后台标签页不暂停，每次轮询还会触发会话 KV 读 | `worker.js:13508, 13602, 13712, 13786, 13987`（整合自上传 F2） |
| M23 | P2（待实测） | UI/登录 | `COOP: same-origin` + 先开 `about:blank` 再跨域导航，可能导致弹窗引用表现为 `closed`、`win.close()` 失效 | `worker.js:7945, 13494, 13581, 13691, 13768`（整合自上传 F1） |
| L1 | P3 | 可访问性 | `aria-selected` 用于普通 `<button>`（无 tab/tablist 语义）；右键菜单无方向键与焦点归还 | `worker.js:13220-13326, 14795-14818` |
| L2 | P3 | 可访问性 | 未登录时 skip link 指向 `hidden` 的 `#mainView`；移动端抽屉无焦点陷阱；初始加载未设置 `aria-current`；扫码状态 `.hint` 无 live region；缺 forced-colors 焦点样式 | `worker.js:15083, 15126, 14917-14938, 13320-13326, 各 *QrStatus` |
| L3 | P3 | UI/UX | 深色模式主题按钮显示月亮图标（语义应为「切到浅色」的太阳） | `worker.js:14994-15001` |
| L4 | P3 | 健壮性 | `loadCronStatus` 对缺失/非法 `at` 调 `toISOString()` 抛错被静默吞掉 | `worker.js:13142-13151` |
| L5 | P3 | 状态清理 | `logout` 未重置 `state.sort`、`statHidden`、`serverToday`、`statRankExpanded` 等 | `worker.js:11424-11483` |
| L6 | P3 | CSS 质量 | 暗色变量重复 `--c-mm`；暗色 `::selection` 未覆盖系统深色；`color-mix`/`100dvh` 无回退；reduced-motion 未覆盖伪元素；`theme-color` 绿色与中性主色不一致；z-index 10 个散落取值 | `worker.js:10407, 10458, 10643, 10451, 10962, 15078`（整合自上传 D5） |
| L7 | P3 | API 语义 | `/api/run` 汇总字段 `skipped` 实为 `busy` 数量；`cooling` 含 `pending` | `worker.js:1290-1296` |
| L8 | P3 | 缓存隔离 | `_streakCache` / `_statsCache` / `_pageAssets` 为模块级全局，未按 env/KV 隔离 | `worker.js:886, 10011, 7894` |
| L9 | P3 | 可维护性 | 单文件 16.6k 行；5 个平台模块有 12–14 行 `const handleX = kit.handleX` 样板；5 套 `renderXxx` 高度重复；平台清单多处硬编码；"四个平台/四平台"残留 9 处；ESLint 仅极简规则 | `worker.js` 全文、`eslint.config.mjs`（整合自上传 A1–A4/F3） |
| L10 | P3 | API 健壮性 | `readBody` 把「体积超限」和「JSON 错误」都返回 `null`，调用方统一报「请求体 JSON 格式错误」 | `worker.js:7849-7857`（整合自上传 C4） |
| L11 | P3 | 架构/安全 | 外壳把会话替换成明文 `ADMIN_TOKEN` 头再转发给模块，模块内二次鉴权；当前仅在进程内，但增加泄露面与理解成本 | `worker.js:16550-16555, 1581, 8401-8408`（整合自上传 C5） |
| L12 | P3 | 小项 | `/api/sessions/revoke` 的 `sid` 只校验非空不校验格式；`handleList` 中 `pendingIds.includes` / `brokenIds.includes` 为 O(n²) | `worker.js:16207-16208, 1390`（整合自上传 B5） |
| L13 | P3 | 仓库卫生 | 4 张根目录截图（444,538 字节）与 `.workbuddy-ai/memory/2026-12-02.md`（含本机路径）已被 git 跟踪；`wrangler.jsonc` 为全 0 KV id 占位与固定限流 namespace | `git ls-files`、`wrangler.jsonc:8-12, 24-30`（整合自上传 G1/G2） |
| L14 | P3 | 工程化 | CI 缺部署预演/体积检查/覆盖率/a11y 扫描；依赖精确版本与 `^` 混用；测试缺 KV 异常注入与共享 deadline 用例 | `.github/workflows/test.yml`、`package.json`、`tests/`（整合自上传 G3–G6） |

---

## 三、高优先级问题详解与修复方案

### H1. 签到后回读 KV 再写回，存在用旧快照覆盖新令牌/新结果的风险（P0）

- **位置**：[worker.js:803-812](worker.js#L803-L812)
- **现状**：`runSigninLocked` 在 `signin(env, fresh, opts)` 返回后，再次 `getAccount(env, acct.id)`，再用 `mergeFailStreak(latest, r.state)` 计算并 `putAccount(env, latest)`。
- **风险**：各平台 `signinOne` 内部已经 `putAccount` 写回了最新记录（含刚轮换的一次性 `refreshToken`、`lastOkDate`、`lastState` 等）。紧随其后的 `getAccount` 是一次**写后立即读**，Cloudflare KV 为最终一致模型，可能返回写入前的旧值（项目自己的锁实现与多处注释都明确承认这一现象：`worker.js:377-394`、`813-814`）。一旦读到旧记录且 `failStreak` 需要变化（成功清零或失败 +1），`putAccount(env, latest)` 会把**旧 refreshToken / 旧签到状态 / 旧 lastRun** 覆盖回去：
  - refreshToken 是一次性轮换的，旧值已被上游作废 → 账号直接报废；
  - 当日签到成功状态、到账积分、累计值丢失，下一轮 Cron 会重复提交；
  - 且这种问题在测试的强一致内存 KV 下无法复现（见「测试建议」）。
- **修复方案（任选其一，推荐 1）**：
  1. **把 `failStreak` 合并进 `signin` 自身的最终写回**：`signinOne` 在最后一次 `putAccount` 前调用 `mergeFailStreak(acct, state)` 或返回 `failStreak` 由 kit 在同一次写入中落下，彻底去掉 `runSigninLocked` 里的二次读写；
  2. 若保留二次合并，禁止把 `latest` 整体写回：只做 `latest.failStreak = next; latest.updatedAt = ...` 且**比较版本/`lastRun`/`tokenRefreshedAt` 单调性**，发现 `latest` 落后于 `fresh`（例如 `fresh.lastRun > latest.lastRun` 或 token 不同）时放弃写回并返回告警日志；
  3. 长期方案：将账号记录迁到 Durable Object 或为每次写入增加单调 `rev` 字段并在锁内校验。

### H2. Qoder / Trae 新增账号未返回快照，前端未做乐观更新（P0，违反项目既定约定）

- **位置**：
  - Qoder：后端 [worker.js:4620-4634](worker.js#L4620-L4634)、幂等快照 `4628-4632` 只返回 `{id,label,region}`；前端 [worker.js:13720-13726](worker.js#L13720-L13726) 成功后只 `load('qoder')`。
  - Trae：后端 `handleLoginClaim` 返回 [worker.js:3018](worker.js#L3018) `{ok,label,id,via}`；前端 [worker.js:13532-13537](worker.js#L13532-L13537) 只 `load('trae')`。
- **影响**：Cloudflare KV 列表读取有传播延迟，用户扫码/绑定成功后可能看不到新账号，误以为失败而重复操作（项目已针对 WB / 豆包 / MiniMax 修复过同类问题并写入项目规范）。
- **修复方案**：
  - 后端：
    - Qoder poll 成功时返回 `account: publicAccount(saved, Date.now(), bjDay())`（同时写入 `login:done:<nonce>` 快照并在此分支带回）；
    - Trae `completeLogin` 返回保存后的账号对象，`handleLoginClaim` 响应携带 `account` 字段（与 WB `3938-3947`、豆包 `6112-6116`、MiniMax `7441-7450` 对齐）。
  - 前端：成功分支调用 `addPendingAccount('qoder' | 'trae', r.account)` + `scheduleAddedReload(...)`，再 `load(...)`。

### H5. `putAccount` 读 tombstone 出错时静默放弃写入（P0，整合自上传报告 B1）

- **位置**：[worker.js:972-984](worker.js#L972-L984)；调用方示例：Trae [worker.js:2184](worker.js#L2184) `await putAccount(env, acct); // 先落盘：令牌链不能断`，WB `3698`、Qoder `4881/4887`、MiniMax 刷新路径、Trae `2238` 等均**不检查返回值**。
- **现状**：
  ```js
  const deleted = await kv(env).get(deletedKey(acct.id)).catch(() => '1');
  if (deleted) return false;
  ```
  `putAccount` 在封印前后各读一次 tombstone；任一读操作瞬时抛错都会被 `catch(() => '1')` 当作「账号已删除」而静默返回 `false`。同样地，`kv` 的普通错误（非限流重试范围）也会走到这里。
- **影响**：对使用一次性 refreshToken 的平台，`refreshTokens` 已让旧令牌作废，随后 `putAccount` 若因一次瞬时读错返回 `false`，新令牌未落盘 → 下一轮刷新必败，最终变 `token_dead`，只能重新扫码。与 H1 同属「令牌链不能断」路径上的数据丢失风险。
- **修复方案**：
  1. 抽 `isDeleted(env, id)`：读失败时做短退避重试（如 3 次 × 100–300ms），仍失败则**抛错**而不是当作已删除；`putAccount` 的 `kv.put` 也复用重试（或 `kvRetry` 已有能力）。
  2. `putAccount` 失败时记录 error 日志 + 指标 `account_error/persist`，并让令牌轮换后的写入返回明确失败，本轮结果标 `error: 新令牌保存失败`。
  3. 令牌轮换后写入可用 `critical` 语义：例如额外写一份短 TTL 的 `acct-pending:<id>`（加密）兜底，`getAccount` 读取时优先合并/恢复，降低瞬时故障导致账号报废的概率。
  4. 补单测：模拟 KV `get` 抛错，断言轮换后的 refreshToken 不会丢失（当前测试只有 tombstone 存在时导入不复活账号、并发删除不复活账号，见 `tests/integration/concurrency.test.mjs:73`、`tests/integration/backup.test.mjs:242`，**没有读失败注入**）。

### H3. `uiModal` 被后续弹窗遮挡 + 焦点陷阱选错顶层（P1）

- **位置**：
  - 弹窗 DOM 顺序：`uiModal`（15719）在 `barkModal`(15738)、`emailModal`(15765)、`qdMachineModal`(15796)、`backupModal`(15827)、`sessionsModal`(15854) **之前**，而所有 `.nv-mask` 同为 `z-index:110`（11100）；同层级后出现的元素绘制在上层。
  - 焦点陷阱按 DOM 顺序取最后一个可见弹窗：[worker.js:13414-13416](worker.js#L13414-L13416) `open[open.length - 1]`，并非按打开顺序（Esc 逻辑 13359-13383 却正确维护了 `openOrder`）。
- **触发路径**：
  - 备份弹窗内 导入确认（14366）、迁移确认（14396）；
  - 设备身份弹窗内 清除确认（14722）。
- **表现**：确认框被父弹窗盖住（用户看不到/点不到），焦点被陷阱拉回父弹窗，形成「点了没反应」的死锁观感；键盘可 Tab 到背后内容。
- **修复方案**：
  - 将 `#uiModal` 移到 `</main>` 之后所有弹窗之后（或单独 `z-index:160`）；
  - 抽一个统一的弹窗栈管理器（打开时 push、关闭时 pop），焦点陷阱、Esc、遮罩点击都基于栈顶，替换 `open[open.length-1]`；
  - 把 `uiModal` 与 `uiConfirm` 的处理也纳入同一栈。

### H4. 移动端卡片表头样式落在错误单元格（P1，响应式布局缺陷）

- **位置**：[worker.js:10975-10995](worker.js#L10975-L10995)（特别是 10985-10987）
- **现状**：表格首列 DOM 是 `<td class="sel">`（复选框），备注列是 `<td class="labcell">`。≤1100px 切卡片布局时，`td:first-child` 被赋予 `font-size:14px;padding:0 26px 9px 0;margin-bottom:5px;border-bottom:1px solid` 的「标题行」样式，但实际命中复选框单元格（且被 `.list td.sel` 覆盖为绝对定位）；真正的备注单元格只按普通「标签 + 值」行渲染（左侧还显示「备注」二字）。
- **表现**：手机上每张账号卡片缺少标题区与分隔线，账号名与其它字段视觉权重相同，卡片层次混乱；桌面端 `td:first-child{font-weight:550}` 也误作用在复选框列。
- **修复方案**：
  - 给备注单元格加语义类（已有 `labcell`），移动端标题样式改到 `.list td.labcell`：
    ```css
    @media (max-width:1100px){
      .list td.labcell{order:-1;display:flex;justify-content:flex-start;gap:8px;
        padding:0 26px 9px 0;margin-bottom:5px;border-bottom:1px solid var(--line);font-size:14px}
      .list td.labcell::before{display:none}
    }
    ```
  - 或把复选框 `<td>` 移出表格首列（如放到 `tr` 绝对定位并用 `td.labcell` 作为 `:first-of-type`）；桌面端同理避免 `td:first-child` 误伤。

---

## 四、功能与逻辑问题（P1/P2）

### M1. 「立即签到」图标执行一次后消失
- **位置**：[worker.js:13158](worker.js#L13158)、[13185](worker.js#L13185)
- **原因**：`prim.textContent = '签到中…'` 会清空按钮内的 `<svg class="ico-lg">`，结束后只写回纯文本。
- **修复**：像 `#runAll` 一样把文字包进 `<span class="btn-label">`，只改 `span.textContent`；或结束时恢复 `<svg>` + 文本。E2E 增加「执行一次后按钮仍含 svg」。

### M2. 搜索框文案与实际匹配字段不一致
- **位置**：`filterAccounts` [11575-11583](worker.js#L11575-L11583)；placeholder 见 15273/15327/15394/15445/15522。
- **原因**：只匹配 `label,id,lastState,lastMsg,region,kind` 原始值。用户输入「已签 / 失败 / 国内版 / 国际版 / 豆包工作」均搜不到（`lastState` 是 `checked`/`error`，`region` 是 `cn`/`intl`，`kind` 是 `doubao`/`work`）。
- **修复**：构建展示文案映射后加入检索串，例如：
  ```js
  const STATE_WORDS = { checked:'已签 已领取 成功', already:'已签', error:'失败', token_dead:'失效 令牌失效', ... };
  const REGION_WORDS = { cn:'国内版', intl:'国际版' };
  const KIND_WORDS = { doubao:'豆包 个人号', work:'豆包工作' };
  ```
  `join(' ')` 时追加对应中文词；或在 placeholder 明确写实际可搜字段。

### M3. 「本次」列排序无效
- **位置**：各 `renderXxx` 的 `cols` 中 `{ key:'gain', label:'本次' }`（11645、11710、11779、11842、12476）；`sortValue` [12165-12181](worker.js#L12165-L12181) 无 `gain` 分支，落到 `Number(a.gain)` → `NaN` → `-Infinity`，所有行相等。
- **修复**：在 `sortValue` 增加 `gain` 计算（与渲染口径一致：`checked` 的 `lastCredit`，豆包额外 `available` 待领），或把该列从 `sortable` 去掉避免误导。

### M4. 备注编辑期间 `load()` 直接丢弃列表响应
- **位置**：[worker.js:13114-13133](worker.js#L13114-L13133)（13120 行 `if(hasActiveRename(p)) return;`）
- **影响**：编辑时任何手动刷新、扫码新增定时重拉、其他标签页操作的 `load()` 结果都不会写入 `state.data[p]`，也不会延迟渲染；结束编辑后 `applyRenameLocal` 用旧 `state.data[p]` 渲染，后台更新丢失，直到下一次显式刷新。若期间有批量签到完成，状态长时间不更新。
- **修复**：`load()` 始终更新 `state.data[p]`（含合并 pending/recent）；若 `hasActiveRename(p)` 则置 `pendingRender[p] = true` 并返回；在 `startRename` 的 `finish()`/`restore()` 收尾时若标记存在则重新渲染。同时保留 `seq` 防乱序。

### M5. 豆包二维码外链图片被 CSP 拦截
- **位置**：后端 [5982-5984](worker.js#L5982-L5984) 允许 `http(s)://` 作为 `qrImage`；CSP [7943](worker.js#L7943) 为 `img-src 'self' data:`。
- **影响**：上游返回 `qrcode_url` 时浏览器控制台报 CSP 错误、二维码空白，但界面仍提示扫码。
- **修复**：后端检测到远程图片时由 Worker 拉取转 data URL（限制大小/超时/仅受信域），或前端在前端兜底把远程地址渲染成可点击链接 + 提示；同时 `img.onerror` 给出失败文案。

### M6. 会话登记写失败导致登录后立刻 401
- **位置**：`signSession` [8142-8148](worker.js#L8142-L8148) 捕获 KV 写入失败并注释「不影响登录」；`verifySession` [8193-8197](worker.js#L8193-L8197) 要求 `session:dev:<sid>` 必须存在，否则返回 false。
- **影响**：KV 抖动时 `/api/ping` 返回成功并下发 Cookie，但后续每个请求 401，用户看到「登录成功 → 立即要求重新登录」。
- **修复**：`/api/ping` 路径下让登记失败显式返回 503（或 `signSession` 返回 `registered` 标记，未登记时允许仅靠签名+水位校验，或改用 `session:missing:<sid>` 负标记），确保「登录成功」与「后续可访问」一致。

### M7. Cron 回退路径只执行每平台一个分片
- **位置**：`runPlatform` [8448-8450](worker.js#L8448-L8450) 无 origin 时使用 `http://internal`；`handleRun` 自请求失败后 [1258-1281](worker.js#L1258-L1281) 只本地兜底第一片，其余片标记 `busy`。
- **影响**：新部署、未配置 `WORKER_URL`/`SELF`、管理员尚未登录过（`__self_origin__` 未学习）时，Cron 对超过 `RUN_BATCH_SIZE` 的账号**静默漏签**，只处理约 4~6 个账号/平台。
- **修复**：
  - `handleRun` 兜底改为在时间预算内循环处理后续分片（每片之间让出事件循环）；或
  - `/api/version` 与 Cron 状态里明确告警「未配置 WORKER_URL，Cron 仅处理首批账号」；README 将 `WORKER_URL` 升级为必填项；推荐在 `wrangler.jsonc` 注释强调 SELF Service Binding 方案。

### M8. 登录设备弹窗 UA 溢出
- **位置**：`.nv-row>span{white-space:nowrap;flex:none;min-width:86px}` [11120-11121](worker.js#L11120-L11121)；`renderSessions` 把 60 字符 UA + `<br>` + 时间放在该 `span` 内 [14423-14426](worker.js#L14423-L14426)。
- **修复**：
  ```css
  .sessions-list .nv-row>span{flex:1;min-width:0;white-space:normal;word-break:break-all}
  .sessions-list .nv-row>button{flex:0 0 auto}
  ```

### M9. 触控目标尺寸不足
- **位置**：`.list table button{height:28px}` [10832-10833](worker.js#L10832-L10833)；`@media (pointer:coarse)` [10820-10827](worker.js#L10820-L10827) 只放大了 `.sw`（42×24）、`.pen`（32px）、分页按钮（34px）、`broken-item button`（28px）；`.ctx-item` 32px [11180](worker.js#L11180)；`.icon-btn` 34px [10623](worker.js#L10623)。上传报告 D3 只列了前四项，遗漏了**行内操作按钮、右键菜单项、图标按钮**。
- **修复**：在 `pointer:coarse` 中把 `.list table button{min-height:36px;padding:0 10px}`、`.ctx-item{height:42px}`、`.icon-btn{width:40px;height:40px}`、`button{min-height:38px}` 纳入，或用透明伪元素扩大点击区；保证行内按钮不因新增高度撑破卡片（可横向 wrap）。

### M10. 双列布局断点不合理
- **位置**：`.panel-grid{grid-template-columns:minmax(0,1fr) 340px}` [10728](worker.js#L10728)；`@media (max-width:1759px)` 折叠单列并把侧栏限宽 400px [10968-10971](worker.js#L10968-L10971)；内容区最大宽度 1480 [10629](worker.js#L10629)。
- **影响**：常见 1366/1440/1536 笔记本全部单列，侧栏登录卡片被挤到列表下方，首屏看不到「扫码登录」入口；1760–1988 之间内容反而被压缩；单列时 `.side-col` 仅 400px 左对齐，留下大片空白。
- **修复**：断点改为 `max-width:1280px`（或基于容器查询），单列时 `.side-col{grid-template-columns:repeat(auto-fit,minmax(320px,1fr))}` 自适应铺满；`grid-template-columns:minmax(0,1fr) clamp(300px,24vw,360px)`。

### M11. 信息弹窗「实时查询最新」不刷新列表
- **位置**：[worker.js:12352-12403](worker.js#L12352-L12403)；对照 `refreshBalance` [12116-12159](worker.js#L12116-L12159) 会回写 `state.data[p]` 并重渲染。
- **修复**：`refreshAccountInfo` 合并成功后同步更新 `state.data[p]` 对应账号并 `renderPlatform(p, state.data[p]); renderStat()`；或统一两条入口到同一个 `applyInfoResult(p,id,d)`。

### M12. 统计页 resize 全量重绘
- **位置**：[worker.js:13433-13438](worker.js#L13433-L13438)
- **修复**：仅替换 `.chart-wrap` 内 SVG（`statChart`），并把 `document.querySelector('#statBody details')?.open` 记录后恢复；更好是用 `matchMedia('(max-width:699px)')` 变化时只切图表。

### M13. 柱状图 y 轴多加一档
- **位置**：`if(m !== 'fail' && top < max * 1.15) top += step;` [12594](worker.js#L12594)
- **原因**：`max === top` 时 `top < max*1.15` 恒真，导致 `max=100 → top=200`、`max=200 → top=300`，柱高只有一半或 2/3。
- **修复**：先计算带余量的目标值再取整：`const target = max * 1.1; top = Math.max(step, Math.ceil(target / step) * step)`；或 `if (top === max) top = max + step * 0.5` 并对刻度用 `top/3`。

### M14. 大批量操作缺少分片/并发控制
- **位置**：
  - `exportAllAccounts` [8719-8745](worker.js#L8719-L8745)：单请求逐条解密全部平台账号；
  - `migrateMasterKey` [8477-8597](worker.js#L8477-L8597)：单请求逐条 `list` + 解密 + 加密 + 写回（每条还创建锁 = 多次 KV 写）；
  - `importAllAccounts` [8762-8813](worker.js#L8762-L8813)：单批默认 100 条，每条走 `importAccount`（锁 + 读 tombstone + 写 + 索引，约 4~6 次 KV 操作）；
  - `handleEnable(all)` [1499-1539](worker.js#L1499-L1539)、`handleBulkRemove` [1443-1471](worker.js#L1443-L1471)：逐条串行加锁。
- **风险**：免费版 10ms CPU / 每日 1000 次写配额、Worker 子请求与超时限制下，几十~上百账号就会明显变慢或失败。
- **修复**：
  - 导出/迁移增加 `offset/limit/next` 分片协议（与导入一致），前端循环并显示进度；
  - 批量启停/删除按 4~8 路 `runPool` 并发（锁粒度已是单账号，安全）；
  - 导入默认批次降到 10~20，或按平台拆分。

### M15. 批量路径异常未落盘状态
- **位置**：`runIdsLocally` catch [1189-1191](worker.js#L1189-L1191) 只返回 `{state:'error'}`，未更新账号 `lastState/lastMsg/lastRun/failStreak`；而 `handleRunOne` catch [1325-1334](worker.js#L1325-L1334) 有完整落盘。
- **修复**：抽出 `persistSigninError(env, acct, e)` 供两条路径共用，并同样在锁内合并。

### M16. 通知配置弹窗状态细节
- **位置**：[16161-16163](worker.js#L16161-L16163) 加载失败未调用 `nvSetBusy(false)`，保存/测试按钮保持禁用；[14208-14214](worker.js#L14208-L14214) 「显示密钥」勾选后切 type，关闭弹窗不恢复，下次打开字段仍为明文输入。
- **修复**：catch 中 `nvSetBusy(false)`；`nvOpen` 时重置 `nvShowSecrets.checked=false` 并恢复四个输入为 `type=password`。

### M17. `/api/run-all` 长同步请求 + 多层预算不共享 + 前端无超时（整合自上传 C1）
- **位置**：[worker.js:16383-16388](worker.js#L16383-L16388) 同步 `await runAll(...)`；`runAll` 使用 `Date.now() + runBudgetMs(env)` [8909](worker.js#L8909)；`runPlatform` 调用的模块 `handleRun` 又各自计算 `Date.now() + runBudgetMs(env)` [1217](worker.js#L1217)；前端 `api()` [11358-11385](worker.js#L11358-L11385) 无 `AbortController` 超时，也没有进度显示。
- **核验**：属实。五个平台并发 2 执行，后启动的平台在队列等待后还能再拿满 240s，总墙钟时长可能明显超过单次预算；`/cron` 已采用「202 + 后台执行 + `system:cron:last`」模式，而 `/api/run-all` 仍是同步。
- **修复**：
  1. 复用 `/cron` 模式：立即返回 `202 {jobId}`，`ctx.waitUntil(runAll(...))` 写 `system:job:<id>`（状态/结果/过期 TTL），新增 `GET /api/jobs/:id` 供前端轮询；
  2. 把 `deadline` 从 `runAll` 向下传到 `runPlatform → handleRun`（作为参数或 env 内部值），整轮共享一个预算；
  3. 前端 `api()` 增加超时（普通 30s、签到类 120s），`AbortError` 提示“请求超时，结果请稍后刷新查看”；长任务展示进度或至少禁用按钮并说明后台执行中。

### M18. `runPlatform` 传入了空的 `ctx`（整合自上传 C2）
- **位置**：[worker.js:8456](worker.js#L8456) `mod.fetch(req, env, { waitUntil() {} })`；`runPlatform` 本身没有接收 `ctx` 参数。
- **核验**：属实。当前五个平台模块未使用 `ctx.waitUntil`，暂未出问题；但未来在模块内加 waitUntil（通知、统计、清理）会被静默丢弃，且容易漏测。
- **修复**：`runPlatform(mod, env, origin, force, ctx)` 透传真实 `ctx`；`runAll` / `/api/run-all` / `runCronJob` / `scheduled` 均已有 `ctx`，一并传入；模块单测中提供带 `waitUntil` 的 mock ctx。

### M19. 「全部签到」失败时错误只显示在 Trae 标签（整合自上传 C3）
- **位置**：[worker.js:13265](worker.js#L13265) `.catch(function(e){ showErr('trae', e); ... })`。
- **核验**：属实。用户停留在任意非 Trae 标签页时，只看到 toast，标签内错误条为空。
- **修复**：改为 `showErr(state.tab, e)`（若 `state.tab === 'stats'` 则写到全局错误条/toast），或在页头增加全局错误横幅。

### M20. 会话校验每请求读 KV + 登录设备串行 N+1（整合自上传 B3/B4）
- **位置**：`verifySession` [worker.js:8179-8202](worker.js#L8179-L8202) 对每个带 `sid` 的请求都执行 `env.KV.get('session:dev:' + sid)`（仅水位 `sessionFloor` 缓存 15s，见 8154-8168）；`/api/sessions` [16182-16196](worker.js#L16182-L16196) `list` 后逐个串行 `get`。
- **影响**：控制台一次打开并发 5 平台列表 + 统计 + 版本 = 7+ 次会话 KV 读；每次轮询登录状态也会命中一次；N 个活跃设备时 `/api/sessions` 为 N+1 次串行读。
- **修复**：
  - 存活检查增加 15 秒进程内缓存（`Map<sid,{alive,at}>`，容量上限 256，LRU/整表清理），吊销延迟与全局水位一致；或迁到 Durable Object `GuardDO`；
  - `signSession` 写入 `session:dev:<sid>` 时把 `{iat, exp, ua}` 放进 KV metadata，`/api/sessions` 直接读 `list()` 返回的 `metadata`，把读次数降为 0（同时处理旧记录无 metadata 的回退）。

### M21. iOS Safari 输入框聚焦自动放大（整合自上传 D2）
- **位置**：`body` 14px，`input,select,textarea{font:inherit}` [10526](worker.js#L10526)；搜索框 13px [10746](worker.js#L10746)、内联改名 13px [10793](worker.js#L10793)、`.db-inp` 13px、`.db-cookie` 12px、`.nv-row input` 13px [11122](worker.js#L11122) 等，均小于 16px；viewport 为 `width=device-width,initial-scale=1`（未禁用缩放，正确做法）。
- **核验**：属实。iOS Safari 对 `<16px` 输入控件聚焦会自动缩放页面，登录、改备注、粘贴 Cookie、短信验证码都会触发。
- **修复**：在 `@media (pointer:coarse)` 下将输入控件统一设为 16px（不改变桌面端紧凑密度）：
  ```css
  @media (pointer:coarse){
    input:not([type=checkbox]):not([type=radio]):not([type=file]),select,textarea{font-size:16px}
  }
  ```
  若担心视觉变大，可给 `.nv-row`/表单容器微调高度或使用 `zoom:0.9`？不推荐；直接 16px 更稳妥。

### M22. 后台标签页持续轮询（整合自上传 F2）
- **位置**：`traeWatch` 1200ms [13508](worker.js#L13508)、WB 2500ms [13602](worker.js#L13602)、Qoder 2500ms [13712](worker.js#L13712)、MiniMax 3000ms [13786](worker.js#L13786)、豆包 QR 1500ms [13987](worker.js#L13987)、豆包短信倒计时 1000ms [13872](worker.js#L13872)；源码中**不存在 `visibilitychange`**（已核实）。
- **影响**：页面切到后台仍持续发请求；登录态下每次轮询都经过 `guardAdmin → verifySession` 并触发一次 KV 读（见 M20），白白消耗读配额与电量。
- **修复**：封装轮询器，监听 `document.visibilitychange`：隐藏时暂停、可见时立即补一次；用 `setTimeout` 链 + 指数退避替代固定 `setInterval` + `inflight` 标志，并在终态/弹窗关闭时统一清理。

### M23. COOP 与登录弹窗交互（整合自上传 F1，**待实测确认**）
- **位置**：`Cross-Origin-Opener-Policy: same-origin`（[worker.js:7945](worker.js#L7945)）；扫码登录先同步 `window.open('about:blank', ...)` 再跨域导航到官方登录页（Trae [13494](worker.js#L13494)、WB [13581](worker.js#L13581)、Qoder [13691](worker.js#L13691)、MiniMax [13768](worker.js#L13768)），并执行 `win.opener = null`。
- **核验结论**：机制有规范依据——HTML 标准指出 `COOP: same-origin` 下创建的 auxiliary browsing context 若导航到非同源文档且 COOP 不匹配，会出现「it will appear closed to the opener」；WebKit 也有 `about:blank` 预导航导致 `WindowProxy.closed === true` 的已知问题。因此：
  - Trae `traeWatch`（13508-13515）可能在跨域导航后立刻判定窗口已关，提前把焦点送到输入框（影响小）；
  - WB/Qoder/MiniMax 登录成功后 `win.close()` 可能不生效、弹窗残留（影响体验）。
  - **但**代码已显式 `win.opener = null`，不同浏览器/版本表现可能不同，**需在 Chrome / Safari 实测后确认**，不能直接当既定 bug 改。
- **若实测确认的修复**：控制台文档响应改为 `COOP: same-origin-allow-popups`（仍阻止被其他站点 opener 控制开放能力，同时允许自身的第三方登录弹窗），或不再依赖 `w.closed`，改为纯服务端轮询状态并提示用户手动关闭登录窗口。

---

## 五、UI / 样式 / 响应式 / 可访问性补充清单

### 5.1 视觉与布局
1. **设计 token 规范**：颜色用 `rgb()`、语义色/平台色分离、暗色独立覆盖，整体一致；但 [10407](worker.js#L10407) 暗色块内 `--c-mm` 重复声明，应删除其一。
2. **字号体系过碎**（上传 D1，已用脚本核实并修正数字）：`PAGE_CSS` 共出现 **14 种字号值**：`10.5/11/11.5/12/12.5/13/13.5/14/15/18/19/20/24/26px`；其中 12px 22 次、12.5px 21 次、11.5px 20 次、13px 18 次、10.5px 9 次、11px 7 次、14px 8 次（上传报告称「9 种字号，11.5px 18 次、12px 19 次」计数略偏且漏了标题档）。大量辅助信息落在 10.5–12px，高分屏/中文字形下可读性偏弱，半像素字号在 Windows 渲染不稳定。建议收敛为 5–6 级 type scale 令牌（如 `--fs-xs:12px; --fs-sm:13px; --fs-base:14px; --fs-md:16px; --fs-lg:20px; --fs-xl:24px`），10.5/11/11.5→xs，12.5/13/13.5→sm。
3. **暗色 `::selection`**：[10458](worker.js#L10458) 只匹配 `:root[data-theme=dark]`，系统自动暗色（无 data-theme）仍用深色选区；补充 `@media (prefers-color-scheme:dark){ :root:not([data-theme=light]) ::selection{...} }`。
4. **兼容性**：底部导航 `color-mix()` [10643](worker.js#L10643) 无 fallback，旧 Safari 会透明；前补 `background:var(--bar);`。`min-height:100dvh`（共 7 处）无 `100vh` 回退（0 处），补一行。`backdrop-filter` 共 4 个元素（`.app-header`、`.sidebar-backdrop`、`.bottom-nav`、`.nv-mask`）8 条声明（含 `-webkit-` 前缀）；建议加 `@supports not (backdrop-filter: blur(1px))` 回退不透明背景，并尊重 `prefers-reduced-transparency`（当前未实现）。
5. **`theme-color` 与主色不一致**：`<meta name="theme-color" content="#0d8a61">`（绿色）[15078](worker.js#L15078) 与中性灰 `--primary`（rgb(24,24,27)）及 `.mark` 的 `var(--primary)` 不一致；favicon 又是绿色渐变。建议统一品牌色策略：要么 `--primary` 使用品牌绿，要么 `theme-color` 对齐背景色。
6. **z-index 散落**：共 10 个取值 1/50/60/90/95/100/110/140/150/200，建议令牌化 `--z-sticky/--z-drawer/--z-modal/--z-toast/--z-menu/--z-skip`。
7. **reduced-motion 未覆盖伪元素**：[10962](worker.js#L10962) 只有 `*{animation:none!important;transition:none!important}`，未覆盖 `*::before, *::after`（`.sheet`/`.nv-card::before` 拖拽条、`.sw i::after` 等）。
8. **登录成功后的 `logout` 未复位标题/面包屑**：未调用 `updatePageMeta('trae')`，刷新前 title 可能停留在上一标签。
9. **列表空态**：筛选无结果时只显示「没有匹配的账号」[11636](worker.js#L11636) 等，没有清除筛选按钮；建议附带「清除搜索」入口。
10. **状态标签**：`tag*` / `msg*` 按平台各自实现，规则散落且部分状态（如 Qoder `cooldown`、豆包 `official` 未运行今日）口径易错；建议统一成 `STATE_VIEW` 映射表（已有 `STATE_ZH/STATE_HINT` 可扩展为唯一数据源）。
11. **数字/时间展示**：列表 `lastRun` 截取月-日 时:分，弹窗里显示完整 ISO 带 ` +08:00` 后缀，格式不统一；建议统一格式化为 `YYYY-MM-DD HH:mm`。
12. **加载反馈**：列表 `load()` 无 loading 状态（首次除外），刷新按钮无进行中文案；长操作（导出、导入、迁移）有文案但无进度条。

### 5.2 响应式
- 已覆盖 901/640/1100/1180/1400 等断点，移动端底部导航+抽屉+底部弹层+安全区处理完整，是亮点。
- 断点统计（已核实并修正上传 D4 计数）：共 **8 个断点值**：640（出现 **4** 次，上传称 5）、900（**3** 次，上传称 4）、901（1）、1100（2）、1101（1）、1180（1）、1400（1）、1759（1）。`900/901`、`1100/1101` 成对写法与 `1759` 补丁式断点说明布局是逐宽度修出来的；建议固定 4 档（`sm 640 / md 900 / lg 1100 / xl 1440`）、移动优先 `min-width`，并把 `.panel-grid`/`.side-col` 改为**容器查询**（侧栏折叠会改变内容宽度，按视口判断正是 1759px 的来源）。
- 待改：双列 1759 断点（M10）、移动端卡片标题（H4）、触控目标（M9）、iOS 输入框 16px（M21）、`bottom-nav` 6 项在 320px 宽度下标签可能贴边（可 `font-size:10px; overflow:hidden;text-overflow:ellipsis`）。
- 抽屉打开时未给主内容加 `inert`/`aria-hidden`，键盘仍可穿到后方；建议补焦点陷阱与背景 inert。

### 5.3 无障碍（已更正上传报告 E1–E7 中的误判）
> 上传报告称「8 个弹窗都没有 `role="dialog"`/`aria-modal`/`aria-labelledby`」「弹窗没有焦点陷阱」——**经核对不成立**：这些语义与焦点管理是运行时由 JS 补上的，见下。真实缺口比上传报告描述的更窄。

| 项 | 复核结论与依据 | 修复建议 |
| --- | --- | --- |
| E1 弹窗语义 | **不实（过时）**：静态 HTML 确实没有 `role="dialog"`/`aria-modal`，但 `initA11y()`（[13349-13358](worker.js#L13349-L13358)）在脚本启动时给所有 `.nv-mask` 动态设置 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`（关联 `.nv-head h3`），并给 `.nv-row` 输入补 `aria-label`（15014-15036）。`.nv-mask` 实为 **9 个**（上传称 8 个）；`#mobileMenu` 无 `h3` 但自身有 `aria-label="更多操作"`。 | 可选：把这些属性直接写进静态 HTML（避免 JS 未执行时无语义），或迁原生 `<dialog>`；`#mobileMenu` 补 `aria-labelledby` 指向 `.sheet-title`。 |
| E2 焦点陷阱/还原 | **主体不实**：`modalA11y`（[13388-13423](worker.js#L13388-L13423)）已实现：打开时记录 `lastFocus` 并聚焦弹窗内首个可聚焦元素、Tab/Shift+Tab 在顶层弹窗内循环、全部关闭后还原焦点。**但存在真实缺陷**：焦点陷阱取 `open[open.length-1]`（DOM 顺序）而非打开顺序，嵌套弹窗时选错顶层（即本报告 **H3**）；嵌套打开时 `lastFocus` 不更新。 | 按 H3 统一弹窗栈修复；单层弹窗无需重写。 |
| E3 实时播报 | **部分不实**：静态 `aria-live` 仅 2 处属实，但 (a) toast 自带 `role="status"` + `aria-live="polite"`（[12542-12543](worker.js#L12542-L12543)）；(b) 所有 `.err` 元素在启动时统一设 `aria-live="polite"`（[13422](worker.js#L13422)），因此 `#err-*`、`#loginErr`、`#dbSmsMsg` 等**会被播报**；(c) broken/pending 提示自带 `role="status"`（11556/11569）。真实缺口：`#traeQrStatus`、`#wbQrStatus`、`#qoderQrStatus`、`#mmQrStatus`、`#dbQrStatus`、`#dbSmsStatus` 这些 `.hint` 状态区以及 `.nv-msg`（`#nvMsg`/`#backupMsg`/`#sessionsMsg` 等）无 live region。 | 给上述状态容器加 `role="status"` 或 `aria-live="polite"`；失败类用 `role="alert"`。 |
| E4 forced-colors | **属实**：CSS 无 `forced-colors` 规则（0 处）；输入框 `outline:none` 仅靠 border + box-shadow，高对比度模式下焦点可能不可见。 | `@media (forced-colors: active){ :focus-visible{outline:2px solid CanvasText} }`，并避免覆盖 input 的 outline。 |
| E5 可排序表头 | **属实**：`bindSort` 直接把 `tabindex="0"`、`aria-sort`、keydown 挂在 `<th>`（[12219-12224](worker.js#L12219-L12224)）。 | 标准做法：`<th aria-sort><button>备注</button></th>`，语义与焦点更稳。 |
| E6 `aria-current` | **属实（小项）**：静态 HTML 0 处、JS 4 处；`switchTab`（13307-13308）与 `logout`（11441-11442）会同步全部 `[data-tab]`，但**初始加载**时没有设置 `aria-current="page"`。 | 启动时对当前 tab 调一次 `aria-current` 设置，或把 `switchTab(state.tab)` 初始化一次。 |
| E7 axe 自动化 | **属实**：`package.json` 无 `@axe-core/playwright`，E2E 仅自定义对比度用例。 | 引入 axe，在登录页、各 Tab、主要弹窗上跑 `analyze()`。 |
| L1 额外 | `aria-selected` 用在无 `role="tab"` 的普通按钮上（[13220-13326](worker.js#L13220-L13326)、[11440](worker.js#L11440)），语义不标准；右键菜单 `role="menu"` 无方向键、关闭不归还焦点（[14795-14818](worker.js#L14795-L14818)）。 | 导航改 `tablist/tab/tabpanel` 或只用 `aria-current`；菜单补键盘模型。 |
| L2 额外 | 未登录时 skip link 可聚焦到隐藏 `#mainView`（[15083](worker.js#L15083)、[15126](worker.js#L15126)）；移动端抽屉（[14917-14938](worker.js#L14917-L14938)）无焦点陷阱。 | skip link 随登录态显隐；抽屉打开时 `inert` 主内容并限制 Tab。 |

### 5.4 交互细节
- `uiModal` 打开时 `mask.addEventListener('click', onMask)`，但 `modalA11y` 的 `sel` 包含 `[tabindex]`；`uiModal` 自身 `setTimeout` 聚焦与 MutationObserver 的 first focus 存在竞争（先聚焦关闭按钮再跳转），可接受但可优化。
- `bindDetailModal` 保存后状态文案依赖 `placeholder === '已配置'`（[14573](worker.js#L14573)、[14584](worker.js#L14584)），逻辑成立但脆弱，建议用 `data-set` 标记。
- `openDetailModal(id, onCheckboxId)` 第二参数未使用，属死参/死代码，清理。
- 列表整块 `innerHTML` 重绘（PAGE_JS 共 **40 处 `innerHTML`**，已核实）：滚动位置与焦点会丢失（改备注已做专门豁免，见 M4）。每页 20 条性能尚可，但建议 5 套 `renderXxx` 合并为一个 `renderList` 并按 `data-id` 局部更新行。
- `renderStats` 里 `fToday` 取列表最后一天；`d.range.to` 由服务端给，若跨天/时钟差异存在轻微不一致，可沿用 `todayStr()`。

---

## 六、安全审查复核（总体良好）

已确认有效的防线：
- 会话：HttpOnly + Secure + SameSite=Strict + `__Host-` 前缀、12h TTL、按设备吊销 + 全局水位、ADMIN_TOKEN 不进前端；`checkAdmin/guardAdmin` 只认会话（不认密码本身），有会话的请求不受 IP 限流影响（避免 NAT 连坐）。
- 存储：HKDF + AES-GCM，v2 使用 KV key 作为 AAD，账号密文不可跨键挪用；旧密钥仅解密；备份导出用独立 PBKDF2（迭代数边界限制 1e4~1e5，防 CPU DoS）。
- 内部自请求：HMAC-SHA256 绑定 method/path/origin/bodyDigest/exp，一次性使用 + 短 TTL，不再传明文 INTERNAL_SECRET。
- 鉴权：guardAdmin 仅认会话/内部令牌，`/api/ping` 限流 + 边缘限流 + IP 归一化（IPv6 /64）+ 全局告警节流。
- CSRF：SameSite=Strict + `Sec-Fetch-Site`/`Origin`/表单 Content-Type 闸门；请求体流式 1MB 限长；内容安全策略禁内联脚本。
- SSRF：Bark 仅公网 HTTPS 并过滤私网/IPv6 映射/NAT64/6to4；通知请求 `redirect:'manual'`。
- 日志脱敏：字段名命中敏感词直接丢弃，文本正则脱敏 + 密钥值替换；错误响应不回显内部异常。
- XSS：前端渲染统一 `esc()`，40 处 `innerHTML` 抽查未发现未转义用户字段，CSV 防公式注入；无内联事件处理器（CSP 约束）。
- 其他：`.dev.vars` 已在 `.gitignore` 且未被 git 跟踪；`/health` 与 `/qq/openid-helper.mjs` 最小公开且不含密钥；helper 提供 `X-Content-SHA256` 与 `.sha256` 路由（16393-16408）。

**残余风险与加固建议**：
1. **KV 最终一致性**：会话吊销 15s 缓存窗口（`_sessionFloor` 8154-8168）、限流计数 RMW 竞态、锁与 H1/H5 的写后读；架构层面只能缓解，建议文档化并在关键路径加单调版本号。
2. **S2 `/api/ping` 只接受 POST**：当前 GET + Header 密码也能登录（[16084](worker.js#L16084)），虽已限流，但 GET 更容易进入日志/代理缓存；建议限制为 POST（Cookie 探测用 `/api/session`）。
3. **S3 内部令牌防重放非原子**：`verifySelfToken` 的 `get → put`（[8034-8040](worker.js#L8034-L8040)）是 best-effort，60s 内跨边缘并发重放理论上可成功；迁到 Durable Object 可彻底解决。
4. **S4 限流计数非原子**：`recordLoginFailure`（[8306-8314](worker.js#L8306-L8314)）为 KV 读改写；`wrangler.jsonc` 已默认配置 `LOGIN_LIMITER`，文档应强调**生产必须保留/配置边缘限流**。
5. **S5 公开脚本校验**：README 可增加 `curl .../openid-helper.mjs | sha256sum` 的校验示例（目前仅页面内展示摘要）。
6. **S1 可选第二因子**：ADMIN_TOKEN 是唯一因子；可选加 TOTP（`ADMIN_TOTP_SECRET`），或文档推荐在 Worker 前接 Cloudflare Access（免费额度以官方当前政策为准）。
7. **豆包短信接口频控**：前端有倒计时，后端短信发送接口未见冷却限制；已登录会话可反复触发发短信，建议后端按手机号/会话加 60s 频控。
8. **备份导入 KDF**：前端 `importLoop` 每批都带完整 payload 重新 PBKDF2 解密，建议同会话缓存派生密钥或后端限制频率。

---

## 七、架构、性能与工程化（整合上传报告 A1–A4 / G1–G6）

1. **单文件 16.6k 行 / 768 KB（上传 A1 属实，细节修正）**：
   - 行数按 `split('\n')` 为 16,636（文件末尾有换行；编辑器末行为 16,636，`wc -l` 风格 16,635）；`PAGE_JS` 为 160,094 **字符**（UTF-8 约 181 KB；上传写 160 KB 是字符数口径）；`PAGE_HTML` 起点为 [15069](worker.js#L15069)（上传写 15042）。
   - 前端 JS 在模板字符串里，编辑器无语法高亮/补全；`lint-page.mjs` 需先写临时文件再检查，且 `eslint.page.config.mjs` 关闭了 `no-undef`；`\\n` 转义陷阱例证 [13165](worker.js#L13165)、[13221](worker.js#L13221) 属实。
   - **建议**：拆为 `src/`（`core/kit/platforms/features/web`），wrangler 默认用 esbuild 打包，`main` 指向入口；用 `rules: [{type:"Text",...},{type:"Data",...}]` 导入 `.html/.css/图标`（或把 PNG 放 public 资源）；提供 `npm run bundle`（`wrangler deploy --dry-run --outdir dist`）保留单文件分发。迁移分两步：先拆 `PAGE_CSS/PAGE_JS/PAGE_HTML` 与图标（零逻辑改动、收益最大），再拆后端。
2. **平台模块样板与重复（上传 A2 属实，细节修正）**：
   - 五个模块都有 `const handleX = kit.handleX` 转抄块（约 12–14 行）：Trae 2091–2104、WB 3165–3176、Qoder 4269–4282、豆包 5394–5406、MiniMax 6847–6860（上传举了前两处，称 13 行基本准确）；
   - 「刷新失败→重读最新→令牌变了就用新记录重试」在 Trae `signinOne` 出现两次（2185–2199、2241–2254 属实），其他平台同类；`signinOne` 长度：Trae 2119–2368（250 行）、WB 3657–3860（204）、Qoder 4860–5062（203）、豆包 5684–5859（**176 行**，上传写 174）、MiniMax 7176–7292（117）。
   - **建议**：kit 提供 `withFreshToken(env, acct, { refresh, isDead }, run, { retried })` 统一令牌竞态处理与 `finish(acct, state, msg, extra)` 统一结果构造；`signinOne` 拆为「取令牌 → 查状态 → 提交 → 确认 → 记账」纯函数步骤；模块直接 `const { handleList, ... } = kit` 或路由表直接引用 `kit.handleList`。
3. **平台清单单一来源（上传 A3 属实）**：后端 `['trae','wb',...]` 字面量已核实 **11 处**；`PLATFORM_LABEL` [9646](worker.js#L9646) 与前端 `PLATFORM_NAME` [12241](worker.js#L12241) 两份；`PLATFORM_FORWARD` 用魔法数字截前缀 `['/trae/', 5, ...]` [16535-16541](worker.js#L16535-L16541)（5='/trae'.length）；前端 `{trae:…, wb:…}` 形状对象上传称 8 处（方向可信，未逐一计数）。建议建立共享 `PLATFORMS` 注册表（构建时注入前端或单文件内由同一常量生成），路由按 `'/' + key + '/'` 计算前缀长度，消除魔法数字。
4. **注释与文案漂移（上传 A4 属实）**：`四个平台|四平台` 共 **9 处**（已核实），例如 [8609](worker.js#L8609)、[8910](worker.js#L8910)、[16260](worker.js#L16260)（`/api/version` 告警文案）；`makePlatformKit` 文档注释 `selfPrefix` 只列了四个前缀（[675](worker.js#L675) 漏 `mm`）。随注册表重构一并清理。
5. **KV 锁与写放大（上传 B2 属实，外部事实已核实）**：
   - `withKvLock`（[354-412](worker.js#L354-L412)）为 best-effort；单账号一次「新签」路径约 4–6 次 KV 写（账号锁 put+delete 2、结果落盘 1、failStreak 0–1、令牌刷新 0–1、分摊统计/锁/一次性令牌约 1；上传的估算属合理粗估，实际随平台与分支浮动）。免费版 1000 写/天与 3 轮 Cron 决定账号规模硬上限（约一两百账号量级）。
   - 代码注释称「真正的强一致需要 Durable Object，当前架构有意不用（需付费计划）」**前提已过时**：Cloudflare 官方文档明确 Workers Free 计划可使用 **SQLite 后端**的 Durable Objects（KV 后端仅付费计划）；免费计划有 5GB 存储、每账号 100 个 DO 类等限制。详见文末来源。
   - 建议渐进迁移：① 先迁锁为 `LockDO`（立即每账号每次少 2 次 KV 写）；② 限流/全局计数/`self:used:*` 防重放迁 `GuardDO`；③ 统计 `stat:<day>` 换 DO SQLite/D1 `INSERT … ON CONFLICT`，去掉 `statd:*` delta 复杂度；④ 账号密文可继续留 KV 或整体迁 `AccountDO`（`blockConcurrencyWhile` 串行化签到/改名/删除）。
6. **仓库卫生（上传 G1/G2 属实）**：
   - `git ls-files` 确认 4 张根目录截图 `screenshot-console.png` 等（合计 444,538 字节 ≈ 434 KiB）与 `.workbuddy-ai/memory/2026-12-02.md`（含 `%LOCALAPPDATA%\Programs\Qoder\…` 等本机路径与调试细节）**已被跟踪**。建议截图移至 `docs/images/` 并压缩（或 LFS）；`.workbuddy-ai/` 加入 `.gitignore` 后 `git rm -r --cached .workbuddy-ai`。
   - `wrangler.jsonc` KV id 为全 0 占位、`ratelimits.namespace_id` 固定 `1001`（属实）。建议提供 `wrangler.example.jsonc`，真实配置 gitignore，或用 `env.production` 分环境。
7. **CI / 工程化（上传 G3–G6 属实）**：
   - `.github/workflows/test.yml` 已运行 Node 22/24 矩阵的 `node --check`、`npm run lint`、`npm test`，以及独立 E2E job（上传 Playwright artifacts）；**缺**部署预演（`wrangler deploy --dry-run --outdir dist`）、bundle 体积阈值检查、覆盖率报告、a11y 扫描。
   - `package.json`：`@playwright/test` 锁定精确 `1.60.0`，其余 `^`（属实）；建议统一 `^` 交给 lockfile + Renovate/Dependabot。
   - 依赖/测试建议：`node --test --experimental-test-coverage`；补 KV 异常注入单测（H5、H1）、run-all 共享 deadline 测试（M17）、弹窗堆叠 E2E（H3）、移动端卡片视觉断言（H4）、Qoder/Trae 新增账号乐观插入 E2E（H2）；`.dev.vars` 本地口令 17 字符仅本地使用（已 gitignore，上传 G7 属实），生产务必 ≥32 随机字符。
8. **ESLint 规则过松**：`eslint.config.mjs` 仅 4 条规则、`no-unused-vars` 为 warn 且 `args:none`；建议启用 `eslint:recommended`（或 `@eslint/js` recommended）、`eqeqeq`、`no-var`、`prefer-const`；页面 JS 配置同步；CSS 可加 stylelint 或简单重复属性校验（即可发现 `--c-mm` 重复）。
9. **类型与契约**：接口返回字段多套别名（`checkedToday`/`checked_in_today`/`today_checked_in`），建议 JSDoc + `// @ts-check` 或类型声明 + 字段归一化函数。
10. **常量收口**：状态集合在 `mergeStatState`、`FAIL_STATES`、`STATE_SUCCESS/DONE/FAIL`、前端 `tag*` 多处重复，建议单一常量表。

---

## 八、建议修复顺序与拆分（便于原子提交）

| 顺序 | 提交内容 | 涉及点 |
| --- | --- | --- |
| 1 | 修复签到管道回读覆盖 + `putAccount` tombstone 读取失败 + 批量异常落盘 + 会话登记一致性 | H1、H5、M6、M15 |
| 2 | 补齐 Trae/Qoder 账号快照与前端乐观更新，并补 E2E | H2 |
| 3 | 统一弹窗栈与 `uiModal` 层级/焦点管理，修复备份/设备身份确认框被遮挡 | H3 |
| 4 | 修复移动端卡片标题布局、触控目标、iOS 输入框 16px、登录设备 UA 溢出 | H4、M8、M9、M21 |
| 5 | 修复按钮图标丢失、搜索中文匹配、`本次`排序、备注编辑期间丢数据 | M1、M2、M3、M4 |
| 6 | 修复 CSP 二维码、Cron 无 origin 分片、统计页 resize/图表刻度、信息弹窗同步、run-all 后台化 + 共享 deadline + api 超时、ctx 透传、错误标签 | M5、M7、M11、M12、M13、M17、M18、M19 |
| 7 | 会话校验缓存、sessions metadata、后台轮询暂停、安全加固（ping POST/频控）、通知弹窗细节、主题/无障碍/清理项、CSS 细节、仓库卫生 | M20、M22、M16、L1–L14、S1–S5、G1–G2 |
| 8 | 结构重构：拆 CSS/JS/HTML 与图标 → 平台注册表/通用 renderList → do 锁/计数器/统计迁移 → COOP 实测后调整 | H5 长期、M10、M23、L9、第七节 |

> 每个提交独立提交、互不耦合，符合仓库既有测试与 lint 要求；建议同步补对应单测/E2E 后再提交。

---

## 九、本次审查与复核执行记录

- `npm run lint`：通过（`eslint worker.js tests && node scripts/lint-page.mjs`，页面 JS 160,094 字符 ESLint 通过）。
- `npm run test:unit`：69/69 通过。
- `npm run test:integration`：145/145 通过（约 196s）。
- E2E：共 **19** 条用例（`tests/e2e/console.spec.mjs`，已核对；第一版误写为 18 条，本版更正），本次未执行；69+145+19 = **233** 条，与上传报告一致。
- 静态审查覆盖：`worker.js` 全部 16,636 行（共享工具、`makePlatformKit`、Trae/WorkBuddy/Qoder/豆包/MiniMax 模块、鉴权/会话/限流、备份/迁移/导入导出、通知、统计 `buildStats`、全部 PAGE_CSS/PAGE_JS/PAGE_HTML、Worker 入口路由）；`wrangler.jsonc`、`package.json`、`eslint*.mjs`、`scripts/lint-page.mjs`、`playwright.config.mjs`、`.github/workflows/test.yml`、E2E 用例清单、git 跟踪清单。
- 统计脚本核对：行数/字节、CSS 字号（14 种值）、媒体查询（8 个断点值及出现次数）、`backdrop-filter`（4 元素/8 声明）、z-index（10 个值）、`aria-live`（静态 2 处）、`aria-label`（70 处）、`aria-current`（HTML 0 / JS 4）、`innerHTML`（40 处）、`四个平台|四平台`（9 处）、`.nv-mask`（9 个）、`role="dialog"` 静态 0、`forced-colors` 0、`color-mix` 1、`dvh` 7、`100vh` 0、`visibilitychange` 0。
- 外部事实核实（2026-12-18）：Cloudflare 官方文档确认 Workers Free 计划可使用 SQLite-backed Durable Objects（KV-backed 仅付费）；HTML 标准与 MDN 确认 `COOP: same-origin` 下 auxiliary browsing context 跨域导航会表现为对 opener 关闭。

### 修复完成后的验证（保持单文件，逐项原子提交）

- 仍保持 `worker.js` 单文件部署，未拆分代码；平台注册表、列表渲染、kit 别名等在文件内部收口。
- `npm run lint`：通过（`eslint worker.js tests && node scripts/lint-page.mjs`，页面 JS 165,335 字符 ESLint 通过；ESLint 已启用 `no-var`、`prefer-const`、`eqeqeq`、`no-unused-vars=error`）。
- `npm run test:unit`：**80/80** 通过（新增最终一致 KV、tombstone 读失败、批量异常落盘、共享 deadline、会话缓存、QR 图片白名单、SharedDeadline 等用例）。
- `npm run test:integration`：**148/148** 通过（约 202s；新增 run-all 后台任务、首页安全响应头、登录接口 POST-only 等用例）。
- `npm run test:e2e`：**26/26** 通过（约 60s；新增 Qoder/Trae 乐观新增、嵌套弹窗层级与焦点、中文搜索、「本次」排序、备注编辑期间延迟渲染、全部签到后台任务轮询等用例）。
- `npm run test:coverage`：单元测试覆盖率脚本通过（worker.js 行覆盖约 60%；注：本机 Node 下对 Miniflare 集成测试叠加 `--experimental-test-coverage` 会出现偶发文件级失败，因此 CI 改为 `npm test` + 单元覆盖率）。
- `npm run check:bundle`：通过，`wrangler deploy --dry-run` 产物 `worker.js` 755.8 KiB，gzip 198.0 KiB（阈值 1 MiB）。
- 仓库卫生：4 张截图移至 `docs/images/` 并更新 README；`.workbuddy-ai/` 已从 git 取消跟踪并加入 `.gitignore`；新增 `wrangler` 限流注释、README 校验示例与安全建议。
- 残余说明：S1（可选 TOTP / Cloudflare Access 第二因子）按报告定位为可选加固，已在 README 提示；S3（内部令牌防重放 `get→put` 非原子）受 KV 无 CAS 限制，彻底解决需迁移 Durable Object；S4（登录限流自增非原子）已保留并文档化边缘限流 `LOGIN_LIMITER` 必须配置。

---

## 十、上传报告逐条复核结论

追踪编号：**A** 架构与结构、**B** KV 与配额、**C** 功能逻辑、**D** UI/响应式、**E** 可访问性、**F** 前端交互、**S** 安全加固、**G** 工程化。下表中「属实」表示与当前代码一致；数字或细节修正的也在此注明。

### 10.1 总体结论
- 汇总统计（41 个编号条目）：**属实 32 项**、**基本属实但数字/覆盖需修正 3 项**（D1/D3/D4）、**部分属实 2 项**（D5/E3）、**不实或过时 2 项**（E1/E2）、**待实测 1 项**（F1）、**建议类 1 项**（S1）。
- 上传报告的核心判断（安全基线成熟、最大问题是单文件结构与 KV 约束、B1 tombstone 风险、C1 长同步请求、五套渲染重复、a11y/移动端细节）**方向正确**；其中 E1/E2/E3 关于「弹窗无语义、无焦点陷阱、错误区不播报」的表述与现状不符，已在整合时更正。
- 通用数字核对：文件 16,636 行 / 768,085 字节属实；233 个用例属实（69+145+19）；40 处 `innerHTML` 属实；9 处「四个平台/四平台」属实；`PLATFORM_LABEL` L9646、`PLATFORM_NAME` L12241、后端平台数组字面量 11 处均属实；评分（10 分制）为主观评价，未作为事实核查项。

### 10.2 逐条明细

| 编号 | 原报告要点 | 复核结果 | 依据 / 更正 | 整合位置 |
| --- | --- | --- | --- | --- |
| A1 | 单文件 16.6k 行、内嵌前端、拆分/打包建议 | ✅ 属实（细节修正） | 16,636 行/768,085 B；`PAGE_JS` 160,094 字符（≈181 KB UTF-8，上传按 160 KB）；`PAGE_HTML` 从 L15069 开始（非 15042）；`lint-page` 关闭 `no-undef`、`\\n` 陷阱 L13165/13221 均属实；wrangler 默认 esbuild 打包、Text/Data rules、`--dry-run --outdir` 方案可行 | 第七节 1、L9、八-8 |
| A2 | 平台模块样板、令牌竞态重复、signinOne 过长 | ✅ 属实（细节修正） | 样板块 2091–2104 等 5 处（12–14 行）；Trae 2185–2199 / 2241–2254；长度 Trae 250 / WB 204 / Qoder 203 / 豆包 **176**（非 174）/ MiniMax 117 | 第七节 2、L9 |
| A3 | 平台清单无单一来源 | ✅ 属实 | 后端数组字面量 11 处；`PLATFORM_LABEL` 9646、`PLATFORM_NAME` 12241；`PLATFORM_FORWARD` 魔法数字 16535-16541；前端对象「8 处」未逐一计数 | 第七节 3、L9 |
| A4 | 注释/文案漂移 | ✅ 属实 | 9 处；L8609、L8910、L16260；`selfPrefix` 注释 L675 缺 `mm` | 第七节 4 |
| B1 | `putAccount` 读 tombstone 出错静默失败 | ✅ 属实（**升为 P0**） | L972-973、983-984 `catch(() => '1')`；L2184 不检查返回值；无读失败注入测试 | **H5**、六-残余、G4 |
| B2 | KV 锁 best-effort、写放大、DO 免费计划 | ✅ 属实（外部事实已核实） | 锁注释 L350-353；写次数为合理粗估；官方文档确认 Free 计划支持 SQLite-backed DO | 第七节 5、M14 |
| B3 | `verifySession` 每请求读 KV | ✅ 属实 | 8194-8196 无缓存；水位 15s 缓存 | M20 |
| B4 | `/api/sessions` 串行 N+1 | ✅ 属实 | 16183-16195 list + 串行 get | M20 |
| B5 | `includes` O(n²)、批量串行、`sid` 未校验 | ✅ 属实 | 1390；1499-1539/1443-1471；16207-16208 | L12、M14 |
| C1 | `/api/run-all` 长同步、预算叠加、前端无超时 | ✅ 属实 | 16383-16388；8909 与 1217 各自计时；11358-11385 无 AbortController；/cron 已有 202 模式 | **M17** |
| C2 | `runPlatform` 空 ctx | ✅ 属实 | 8456 `{waitUntil(){}}`；当前模块未使用 waitUntil | M18 |
| C3 | 全部签到失败错误只显示 Trae 标签 | ✅ 属实 | 13265 `showErr('trae', e)` | M19 |
| C4 | `readBody` 混淆超限与 JSON 错误 | ✅ 属实 | 7849-7857 返回 null；shell 有 CL 413，chunked/模块内文案会误导 | L10 |
| C5 | 双重鉴权与明文 ADMIN_TOKEN 转发 | ✅ 属实 | 16550-16555、1581、8401-8408；仅进程内 | L11 |
| D1 | 字号体系碎/偏小 | ⚠️ 基本属实（数字修正） | 实际 14 种字号值；11.5px **20** 次、12px **22** 次、10.5px **9** 次、13px 18 次、12.5px 21 次、11px 7 次；标题档另有 15/18/19/20/24/26 | 5.1-2、L6 |
| D2 | iOS 输入框聚焦放大 | ✅ 属实 | body 14px + `font:inherit`；多输入 12–13.5px；无 coarse 16px 规则 | **M21** |
| D3 | 触控目标偏小 | ⚠️ 基本属实（覆盖不全） | pager 34、pen 32、broken 28、sw 42×24 属实；**漏**行内操作按钮 28px、`.ctx-item` 32px、`.icon-btn` 34px、`.list .pen` 已在粗指针 32px | **M9** |
| D4 | 断点零碎（8 个） | ⚠️ 基本属实（计数修正） | 8 个断点值属实；640 为 **4** 处（非 5）、900 为 **3** 处（非 4）；容器查询建议合理 | 5.2、M10 |
| D5 | backdrop-filter 8 处、theme-color、z-index、reduced-motion | ⚠️ 部分属实 | backdrop-filter 是 **4 个元素/8 条声明**（含 -webkit-）；theme-color 绿色与 neutral primary 不一致属实；z-index 10 个值属实；reduced-motion 未覆盖伪元素属实；低端机掉帧未实测 | 5.1-4/5/6/7、L6 |
| E1 | 8 个弹窗都没有 dialog 语义 | ❌ **不实（过时）** | 静态 HTML 无，但运行时 `initA11y`（13349-13358）给所有 `.nv-mask` 设 `role="dialog"`+`aria-modal`+`aria-labelledby`；`.nv-mask` 实为 9 个；`#mobileMenu` 有 aria-label 无 h3 | 5.3 表 E1 |
| E2 | 弹窗无焦点陷阱/不还原焦点 | ❌ **不实（主体已有）** | `modalA11y`（13388-13423）已实现打开聚焦、Tab 循环、关闭还原；真实缺陷是嵌套弹窗按 DOM 顺序选错顶层（H3） | **H3**、5.3 表 E2 |
| E3 | 仅 2 处 aria-live，错误区不播报 | ⚠️ 部分不实 | 静态 2 处属实；但 `.err` 全部在 13422 设 `aria-live`，toast 有 role=status（12542-12543），broken/pending 有 role=status；真实缺口是 *.hint 扫码状态与 .nv-msg 无 live region | 5.3 表 E3、L2 |
| E4 | forced-colors 焦点不可见 | ✅ 属实 | CSS 0 条 forced-colors；输入 `outline:none` 仅 box-shadow | 5.3 表 E4 |
| E5 | 可排序表头 tabindex 在 th | ✅ 属实 | 12219-12224 | 5.3 表 E5 |
| E6 | `aria-current` 初始未同步 | ✅ 属实（小项） | HTML 0 处、JS 4 处；初始加载未设置，切换/登出时覆盖全部 `[data-tab]` | 5.3 表 E6、L2 |
| E7 | 无 axe 自动化 | ✅ 属实 | `package.json` 无 axe | 5.3 表 E7、L14 |
| F1 | COOP 与登录弹窗冲突 | ⏳ **待实测** | 规范与 MDN/WebKit 支持「对 opener 表现为关闭」；代码已设 `win.opener=null`，具体表现依浏览器版本而定，应先实测再改 `same-origin-allow-popups` | **M23** |
| F2 | 后台标签页继续轮询 | ✅ 属实 | 5 处 setInterval；`visibilitychange` 0 处；轮询触发会话 KV 读 | M22 |
| F3 | 列表整块重渲染、五套 render 重复 | ✅ 属实 | 40 处 innerHTML 核实；已有重命名豁免 | 5.4、M4、L9 |
| S1 | 可选 TOTP / Cloudflare Access | 📌 合理建议 | Access 免费额度属外部政策，以官方为准 | 六-6 |
| S2 | `/api/ping` 只接受 POST | ✅ 属实 | 16084 接受 GET/POST；GET+Header 密码可登录，已限流 | 六-2 |
| S3 | 内部令牌防重放非原子 | ✅ 属实 | 8034-8040 get→put | 六-3 |
| S4 | 限流计数非原子、需强调配 edge limiter | ✅ 属实 | 8306-8314；wrangler.jsonc 已配 LOGIN_LIMITER | 六-4 |
| S5 | openid-helper 校验示例 | ✅ 属实 | 16393-16408 已带摘要；README 可加示例 | 六-5 |
| G1 | 截图与 .workbuddy-ai 已入库 | ✅ 属实 | `git ls-files` 确认；截图合计 444,538 B；memory 含本机路径 | 第七节 6、L13 |
| G2 | wrangler 占位配置 | ✅ 属实 | KV id 全 0、namespace_id 1001、`.dev.vars` 已 gitignore | 第七节 6、L13 |
| G3 | CI 缺 dry-run 与体积检查 | ✅ 属实 | `.github/workflows/test.yml` 仅 matrix + node --check + lint + test + e2e | 第七节 7、L14 |
| G4 | 测试缺异常注入 | ✅ 属实 | 无 tombstone 读失败/共享 deadline 测试 | 第七节 7、H5/M17 |
| G5 | 无覆盖率报告 | ✅ 属实 | `package.json` 无 coverage 脚本 | 第七节 7、L14 |
| G6 | 依赖版本策略不统一 | ✅ 属实 | `@playwright/test` 精确 1.60.0，其余 `^` | 第七节 7、L14 |
| G7 | 本地 `.dev.vars` 口令 17 字符 | ✅ 属实（仅本地） | `local-admin-token` 17 字符，已 gitignore；生产需 ≥32 | 第七节 7 |

### 10.3 对上传报告的具体更正清单
1. **E1/E2 更正**：弹窗的 `role="dialog"`、`aria-modal`、`aria-labelledby` 与焦点陷阱/还原**已经实现**（[13349-13358](worker.js#L13349-L13358)、[13388-13423](worker.js#L13388-L13423)），不是「都没有」；真正缺陷是嵌套弹窗按 DOM 顺序取顶层（H3），以及 `#mobileMenu` 无 `aria-labelledby`（有 `aria-label`）。弹窗数量是 9 个不是 8 个。
2. **E3 更正**：错误区（`.err`）在启动时统一获得 `aria-live="polite"`（[13422](worker.js#L13422)），toast 有 `role="status"`（[12542-12543](worker.js#L12542-L12543)），并非只有 2 处静态 live 且错误区不播报；真实缺口是扫码/设备码状态 `.hint` 与 `.nv-msg` 未设 live region。
3. **D1 更正**：字号不止 9 种，共 14 种值；出现次数为 12px 22 次、12.5px 21 次、11.5px 20 次、13px 18 次、10.5px 9 次、11px 7 次、14px 8 次。
4. **D4 更正**：断点共 8 个值属实，但 640px 出现 4 次（非 5）、900px 出现 3 次（非 4）。
5. **D5 更正**：`backdrop-filter` 为 4 个元素、8 条声明（含 `-webkit-` 前缀），不是 8 处元素；其余（theme-color 不一致、z-index 10 个值、reduced-motion 未覆盖伪元素）属实。
6. **A1 更正**：`PAGE_JS` 160 KB 实为 **160,094 字符**（UTF-8 约 181 KB）；`PAGE_HTML` 起点 L15069 而非 L15042；行数 16,636 含末尾空行。
7. **A2 更正**：豆包 `signinOne` 为 176 行（5684–5859），不是 174 行；转发块为 12–14 行。
8. **F1 定位**：作为**待实测项**（有规范依据，但需浏览器实测后再改 COOP 策略），不当作已确认缺陷。
9. **第一版自身更正**：第一版将 E2E 用例数写作 18 条，实际为 **19 条**；已在本版第一、九节同步修正。

---

## 参考来源（外部事实核实）

- [Pricing · Cloudflare Durable Objects docs](https://developers.cloudflare.com/durable-objects/platform/pricing)（Workers Free 计划只能使用 SQLite 存储后端的 Durable Objects）
- [Limits · Cloudflare Durable Objects docs](https://developers.cloudflare.com/durable-objects/platform/limits)（Free 计划 DO 类数量、存储等限制）
- [HTML Standard — Origin / Cross-Origin-Opener-Policy](https://html.spec.whatwg.org/multipage/browsers.html#origin)（`same-origin` 下 auxiliary browsing context 跨域时对 opener 表现为关闭）
- [Cross-Origin-Opener-Policy (COOP) header · MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cross-Origin-Opener-Policy)
