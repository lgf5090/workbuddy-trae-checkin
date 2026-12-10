# workbuddy-trae-checkin 全方位代码审查报告（合并版）

- **审查日期**：2026-12-10
- **审查对象**：`worker.js`（8,645 行 / 361,105 字符 / 约 399KB 单文件）+ `tests/worker.test.mjs` + `README.md` + 工程配置
- **审查方式**：全量代码走查 + Node 实测复现 + `npm test` / `npx eslint` 实跑 + `node --check` + 页面 JS 语法冒烟
- **证据分级**：✅ 实测复现 ｜ 🔍 代码走查确认 ｜ ⚠️ 需真实上游/生产环境确认 ｜ ❌ 未验证
- **合并说明**：本文件以 `audit-report-2026-12-10.md` 原有结构与编号为骨架，保留其全部独有发现；第二轮独立审查补充了 `A-*` 系列问题，并对原报告中若干不准确表述做了 `[复核修订]`。两轮结论重复的条目只保留一处，严重度按统一口径重新校准。

> **统一严重度口径**：
> - **P0**：未授权即可窃取令牌/接管账号/远程代码执行。
> - **P1**：会话安全边界缺失，或可造成账号永久报废/不可逆数据丢失。
> - **P2**：高概率功能失效、并发覆盖、SSRF/存储型注入、阻塞性 UI、关键文档/部署缺失。
> - **P3**：低概率边界、死代码、可访问性、性能细节、文档不一致。

---

## 一、复核结论：原报告真实性核对

### 1.1 核对结果总表

| 原报告结论 | 复核结果 | 说明 |
|---|---|---|
| `worker.js` 8,645 行 / 399KB | ✅ 基本准确 | `split('\n')` 为 8,646（含末尾换行），字符数 361,105；原始报告行号与当前文件**基本一致**（个别行号有 ±4 行偏差，不影响定位） |
| `npm test` 18 通过 / 1 失败（偶发） | ✅ 确认为偶发 | 本轮连续跑 20 次：19 次全绿、1 次失败；失败率约 5%，与理论 6.25% 吻合。单次跑出 19/19 并不能证明稳定 |
| 会话签名末字符篡改有约 6.45% 概率仍验签通过 | ✅ 根因成立 | HMAC-SHA256 的 base64url 末字符只有高 4 bit 有效，低 2 bit 是填充位；`b64urlDecode` 未校验规范化，替代字符可能解码为同一 32 字节签名。实测 2000 次约 5.45%，理论 6.25% |
| `new Request(r, {headers})` 后 `r.clone()` 抛 `unusable` | ✅ Node/undici 已复现 | 这会导致网关 `/api/run-one` 锁读不到 `id` 而静默跳过；**workerd 是否同样行为仍需生产验证**（标记为 ⚠️） |
| `safeEqual` 对 >1024 字节输入恒返回 false | ✅ 实测确认 | 相同 1100 字节字符串比较结果为 `false`。这不是“前缀相等”，而是直接鉴权失败；影响是超长 ADMIN_TOKEN 无法登录，不是绕过 |
| `new Date("... +08:00")` 返回 Invalid Date | ✅ 实测确认 | 服务端格式为 `2026-12-10T08:29:09.617 +08:00`（偏移前有空格），Node 解析为 Invalid Date；当前前端只做字符串切片，所以未暴露 |
| `isPublicHttpsUrl` 放行 `[fc00::1]` 等 IPv6 | ✅ 实测确认 | `[fc00::1]`、`[fd00::1]`、`[fe80::1]`、`[::ffff:a9fe:a9fe]` 均放行；`[::1]` 因精确判断被拦截 |
| QQ 辅助脚本 Node 18+ 不成立 | ✅ 确认 | Node 文档：WebSocket 全局在 v21.0.0 / v20.10.0 加入，v22.0.0 才默认启用（v22.4.0 转正）；Node 18 没有该全局 |
| 原报告 P2-20 “排行里显示为余额” | ❌ 部分不准确 | 统计排行表当前**没有**余额列；`buildStats` 的 `balance` 字段未被渲染。真实问题是 `recordStats` 第 3 列语义错误，以及账户信息弹窗把 `totalCredit` 当“余额/积分”展示 |
| 原报告性能表“`/api/add` 串行全量解密” | ❌ 部分不准确 | `handleAdd` 使用 `Promise.all`，是并发解密，不是串行；串行的是 `persistAccount` / `saveScannedAccount` 的去重循环 |
| 原报告性能表“未配 INTERNAL_SECRET 时账号串行执行” | ❌ 部分不准确 | `handleRun` 仍使用 `runPool(..., 4, ...)`，是 4 路并发；只是所有账号共享**同一次调用**的子请求配额，不是串行 |
| 原报告 P2-2 “IPv6 判断是死代码” | ⚠️ 需精确化 | `[::1]` 的精确判断有效；死的是 `/^(fc\|fd\|fe80)/` 这段正则，因为 `URL.hostname` 对 IPv6 带方括号 |
| 原报告 P3 “Node 22.0.0 才默认启用 WebSocket” | ✅ 确认 | 与 Node 官方文档一致；Node 20.10/21 需要 `--experimental-websocket` |

### 1.2 原报告需要保留的高价值结论

以下问题经复核**真实成立**，且第二轮独立审查也确认了代码路径：

- `/api/logout` 未鉴权即可全局吊销会话，且前端 401 会自动触发它。
- 未鉴权管理请求会累计登录失败，过期会话 5 次请求即可把 IP 锁 10 分钟。
- Qoder/WB（以及 Trae 若上游轮换 refreshToken）的令牌写盘失败路径会把**刚拿到的新令牌丢掉**，随后用旧令牌重试并标记 `token_dead`，账号可能需重新授权。
- 递归重试后外层用旧 `acct` 快照覆盖新记录，会覆盖新 refreshToken。
- WorkBuddy `streak` / `total` 原样落库并直接拼进 `innerHTML`，存在存储型 HTML 注入面。
- Qoder 营销卡/VIEW_DETAILS 可能被当成“今日已签”，导致 10:20 补跑被跳过。
- 豆包 `inactive` / `wait` 分支不回写账号状态，列表会显示上一轮状态。
- 豆包 claim 使用默认 `retries=1`，非幂等 POST 可能被重复提交。
- 豆包 `/api/add` 去重使用 `Promise.all`，一条坏记录会让整个添加接口 500。
- 撞锁返回的 `{state:'skipped'}` 被统计/通知算作成功。
- 通知摘要的条件漏了 `t.avail`，只有“可领取”账号时平台行没有解释。
- `readStatMonth` 吞掉 KV 异常，统计页会无声掉数据。
- `actionRank` 大小写敏感，与 `hasBenefitRow` 的 `/i` 不一致。
- 网关 `/api/run-one` 锁在 Node/undici 下因 `Request.clone()` 失效；workerd 待验证。
- `/api/info`、`/api/inspect` 会轮换令牌但不在账号锁内，且是带副作用的 GET。
- 自请求 30s 超时短于单账号最坏耗时，超时后降级会二次执行同一账号。
- 缺少整体时间预算，`runPool` 无总 deadline。
- `#uiModal` 与 `#qdMachineModal` 同为 `z-index:60`，确认框被后者的 DOM 覆盖，焦点已移到“确定”，回车会执行破坏性清除。
- `logout()` 不关闭弹窗；`runAll()` 的失败明细写在隐藏面板里；`openDetailModal()` 会静默勾选渠道开关。
- 统计图例/排行表头键盘不可达；右键菜单无 `role`、无 Esc、无焦点转移。
- `renderWb` 用客户端时钟覆盖服务端 `signedToday` / `ranToday`。
- README 图注“密钥明文回显”与实现相反；19 个通知环境变量未写入 README；缺少 `wrangler.toml` / CI / `.dev.vars.example`。
- `.gitignore` 只忽略 3 项，`.workbuddy-ai/memory/2026-12-02.md` 已被 Git 跟踪。

### 1.3 本轮新增的高价值发现（已合并到正文）

1. **跨站图片即可锁死管理员登录**：`/api/ping` 接受 GET，未鉴权访问会累计失败；任意网页用 5 个 `<img>` 指向 `/api/ping` 或 `/api/stats` 就能让受害者 IP 被锁 10 分钟。这比“过期标签页自锁”更容易被外部触发。
2. **`INTERNAL_SECRET` 实际是第二个管理员 API 密钥**：`checkAdmin` 在所有 `guardAdmin` 路由接受它，测试也用它调用管理接口；`WORKER_URL` 未校验同源时，`selfRunOne` 会把该秘密发到配置的任意主机。
3. **KV 登录限流可被跨边缘节点绕过**：KV 最终一致，传播窗口内不同节点可能都读到旧计数；KV 同 key 写入频率限制也会削弱计数。
4. **Qoder claim 对非 JSON 的 200 响应会假成功**：`qoderFetch` 解析失败返回 `{}`，`claim.status === 200` 且 `body.status` 缺失时会被记为 `checked`。
5. **通知配置是整包覆盖**：服务端只对 `token/secret/key/apiToken` 做空值回退；`chatId/appId/openid/from/to/accountId/enabled` 会被空值/默认值清空。配置 GET 失败或未加载完就保存，会静默丢配置。
6. **删除账号与运行中的签到竞态**：签到结束无条件 `putAccount`，删除后可能被重新创建。
7. **纯 UI 登录不会学习 `SELF_ORIGIN`**：记录 origin 只认请求头里的 ADMIN_TOKEN；UI 登录把密码放在 body 里，导致未配 `WORKER_URL` 时 Cron 永远走 `http://internal` 降级路径。
8. **Trae 扫码窗口在异步请求后打开**：`window.open` 发生在 `await` 之后，现代浏览器通常会拦截；WorkBuddy/Qoder 已正确预开空窗口，Trae 没有。
9. **WorkBuddy UA 未使用 `UPSTREAM_VERSIONS.wb.ua`**：`/api/version` 返回常量，但实际请求头仍硬编码 `workbuddy-signin-worker/1.0`，版本集中管理名不副实。
10. **前端 85KB JS 是模板字符串**：ESLint、单测、类型检查都看不到它；历史提交已多次出现 `const` 重赋值导致 UI 白屏，当前测试也没有页面 JS 语法断言。
11. **Qoder 轮询版本号硬编码**：`Cosy-Version: 1.0.1` / `Cosy-ClientType: 5` 未纳入 `UPSTREAM_VERSIONS`。
12. **`BUILD` 手工维护**：仍为 `2026-12-09d`，没有自动生成机制，`/api/version` 的构建号可能滞后。

### 1.4 结论摘要（合并后）

| 严重度 | 数量 | 说明 |
|---|---|---|
| **P0** | 0 | 未发现未授权即可窃取令牌/接管账号/远程代码执行 |
| **P1** | 4 | 会话安全 2 项 + 账号不可逆数据丢失 2 项 |
| **P2** | 42 + 34 补充/扩写 | 原报告 42 项；A-1~A-23 + C-1~C-11，部分与原有条目重叠，去重后约 70 项 |
| **P3** | 30+ | 原报告 30+ 项 + A-24~A-32 + C-12~C-17，合计约 45+ |

**最需要立刻处理的三件事**：

1. `/api/logout` 无鉴权 → 任何人可吊销全部管理员会话；前端 401 还会自动放大。
2. Qoder/WB（以及 Trae 若上游轮换 refreshToken）的令牌写盘失败路径会**永久报废账号**；递归重试后的陈旧快照覆盖会进一步放大。
3. 未鉴权请求会累计登录失败，跨站 5 个请求即可把管理员 IP 锁定 10 分钟（会话过期的标签页也会自锁）。

### 1.5 维度评分（两轮合并）

| 维度 | 评分 | 结论 |
|---|---|---|
| 架构 | B | `makePlatformKit` 去重效果明显，四平台差异收敛得不错；但仍是单文件 8,645 行，平台逻辑与外壳耦合较深 |
| 功能 | B+ | 四平台登录/续期/签到/统计/通知主链路完整，幂等和降级设计到位；少数状态判定会误判 |
| 逻辑 | B- | “先查后签”、冷却、连续失败等设计合理；但存在并发覆盖、删除后复活、Qoder 提前收工等边界问题 |
| 安全 | B | 加密、AAD、CSP、会话 Cookie 做得扎实；但 `/api/logout`、`INTERNAL_SECRET`、KV 限流、CSRF 型锁定存在缺口 |
| UI/UX | B+ | 设计体系统一、暗色/响应式/无原生弹窗/焦点陷阱都做到了；Trae 弹窗、通知配置竞态、部分状态展示有瑕疵 |
| 性能 | B | 4 路并发、账号级自请求、统计只读 KV 的思路正确；大账号量下受子请求/墙钟时间限制 |
| 可维护性 | C+ | 分区注释清晰，但前端 85KB JS 是字符串，ESLint 和测试都看不见；平台代码仍有重复模式 |
| 测试 | C+ | 19 个单测覆盖核心工具和共享管道，质量不错；但鉴权流程、通知合并、平台签到、UI 均未覆盖，也没有 E2E/CI |

### 1.6 第三份报告（`四平台签到Worker代码审查报告.md`）核对

第三份报告针对同一份 `worker.js`（约 8,645 行）做了独立审查，技术结论整体可信，尤其是“账号读写竞态”“豆包状态不落盘”“运行摘要不完整”等部分比前两份更细。但它把若干问题定为 P0/P1，与本报告统一口径不同；另有若干表述与当前代码不符，已在下表修正。

**确认并已补入正文的新发现**：

| 编号 | 结论 | 复核 |
|---|---|---|
| C-1 | 豆包 `burnGuard` 把所有 `noClaimDate` 原因折叠成 `official`（需客户端） | ✅ 代码成立；仅限当天，次日会重新探测 |
| C-2 | 重新扫码/授权/更新 Cookie 后不重置 `lastState/lastMsg`，UI 仍显示旧故障 | ✅ 代码成立 |
| C-3 | 顶部“全部签到”不检查豆包 `autoClaim`，绕过单平台的二次确认 | ✅ 代码成立 |
| C-4 | `runAll` 顶层错误只写到 `#err-trae`，不显示 `notifyError`；单平台 toast 漏 `pending/cooldown/already` | ✅ 基本成立；`available/error` 实际有单独展示 |
| C-5 | `sessionFloor` 在 KV 读失败时 fail-open，已吊销会话可能继续有效 | ✅ 代码成立 |
| C-6 | 通知正文未按渠道截断，账号/失败多时 Telegram/QQ 可能发送失败 | ✅ 代码成立 |
| C-7 | `regionOf` 用 `REGIONS[key] \|\| REGIONS.cn`，`__proto__`/`constructor` 会返回非 region 对象 | ✅ 已复现；`__proto__` 返回 `Object.prototype`，`constructor` 返回 `Object` 构造函数，都会导致非法 region 生成 `undefined/...` URL 或 `machine:undefined` |
| C-8 | Qoder `BLOCKED` 没有冷却，当天后续轮次继续请求 claim | ✅ 代码成立 |
| C-9 | Trae/Qoder 的 `handleInfo`/`handleInspect` 没有“刷新失败后重读最新令牌再试” | ✅ 代码成立 |
| C-10 | Qoder 登录轮询把 404 当 pending，可能一直轮询到 TTL | ✅ 代码成立 |
| C-11 | 邮件 `from/to` 未校验，`from` 可含控制字符/多地址 | ✅ 代码成立；是 JSON API 的地址校验问题，不是原始 SMTP 头注入 |
| C-12 | 豆包更新 Cookie 不写 `lastRun`，UI“上次运行”仍旧 | ✅ 代码成立 |
| C-13 | 豆包 `clientVersion` 覆盖是死功能：声明了 `perAccountOverride`，但无 UI/API 可改 | ✅ 代码成立 |
| C-14 | Qoder `handleMachineSave` 对账号路径忽略 `body.region`，可能把不同地区的机器身份存到账号 | ✅ 代码成立 |
| C-15 | 豆包 `handleInspect` 的 `fetchedAt` 只有日期（`bjDay()`） | ✅ 代码成立 |
| C-16 | 豆包 `probeAccount` 把“结构不识别”归为“没有每日签到任务” | ✅ 代码成立 |
| C-17 | Qoder `persistAccount` 在 `userId` 为空时不去重，可能创建重复记录 | ✅ 代码成立 |

第三份报告的 P0-1、P0-2 分别并入本报告 P1-1、P2-1；P1-1~P1-4、P1-8~P1-13 与既有 P1/P2/A 系列重叠，已按统一口径归位；P1-10（IPv6/尾随点/nip.io/metadata）与 P1-11（HTML 注入范围）分别并入 P2-2、P2-3；P1-5、P1-6、P1-7、P1-14 为新增，归入 C-1~C-4。

**需要修正的表述**：

| 第三份报告表述 | 复核结果 | 说明 |
|---|---|---|
| `INTERNAL_SECRET` 可读取 Telegram token / Bark key 等密钥 | ❌ 不准确 | `notifyConfigForUi` 只回 `'已配置'` + `*Set` 布尔，token/secret/key/apiToken 都是掩码；它能读的是 `chatId/openid/email/accountId/from/to` 等非密钥字段 |
| 打开 `nvShowSecrets` 会显示明文密钥 | ❌ 不准确 | 该开关只切换输入框 `type`；密钥输入框的 `value` 始终为空，只用 placeholder 显示“已配置”。旧截图才是明文回显 |
| 单平台 toast 把 `available/pending/error` 都算“完成” | ❌ 部分不准确 | `available` 有单独的“可领取”提示；`error/token_dead` 走 `showErr`；真正遗漏的是 `pending/cooldown/already` |
| Tab 上的数字只显示“已签数量” | ❌ 不准确 | `signedCount()` 返回的是 `已签/总数`，例如 `1/2` |
| `traeFetch`/`wbFetch`/`qoderFetch`/`dbFetch` 没有显式超时 | ❌ 不准确 | 四者都有 `AbortController` 显式超时：前三个默认 20s，豆包 12s |
| 各平台 fetch 会重试 3 次 | ❌ 不准确 | 默认 `retries = 1`，即初次 + 1 次重试，共 2 次尝试 |
| WorkBuddy/Qoder 登录会话 TTL 为 10 分钟 | ❌ 不准确 | 两者都是 `LOGIN_TTL = 900`，即 15 分钟；Trae 也是 15 分钟 |
| 项目缺少单元测试，只有 `__test` 导出 | ❌ 不准确 | 仓库已有 `tests/worker.test.mjs`，19 个 `node:test` 用例；准确说法是“缺少 CI、覆盖不完整” |
| `burnGuard` 第二天/下一轮仍返回 `official` | ❌ 部分不准确 | `burnGuard` 只在 `noClaimDate === today` 时成立；次日会重新探测，问题集中在“当天后续轮次” |
| “Trae 最坏 5 次上游调用 = 100s” | ⚠️ 偏乐观 | 每次 `traeFetch` 默认还有 1 次重试，最坏接近 10 次尝试/200s；本报告用“~22 次子请求/~160s”作为量级参考 |
| `runPlatform` 在 `ADMIN_TOKEN` 空/错时由 `INTERNAL_SECRET` 兜底 | ❌ 不准确 | `runPlatform` 固定用 `ADMIN_TOKEN` 调模块；`INTERNAL_SECRET` 只用于 `selfRunOne` 的网络自请求 |
| `/api/logout`、Trae `host` 应定为 P0 | ⚠️ 口径不同 | 技术结论成立；按本报告“P0=未授权即可窃取令牌/RCE”的口径，`/api/logout` 归 P1（可用性 DoS），Trae `host` 归 P2（需管理员粘贴构造 URL 的 post-auth/社工） |

**严重度对照**：第三份报告统计为 P0 2 / P1 14 / P2 20 / P3 12+。本报告保留其技术结论，但按统一口径把多数“可用性/加固/上游依赖”类问题归入 P2/P3；这不影响修复顺序，P0/P1 仍建议优先处理。

---

## 二、P1 严重问题

### P1-1 `/api/logout` 完全不需要鉴权（未认证 DoS）✅

`worker.js:8413` 只判断 `path` 和 `method`，直接 `revokeSessions(env)` 把全局吊销水位 `session:floor` 推到当前时间。

- 任意匿名 `POST /api/logout` 即可作废所有已签发会话；循环调用可让管理员永久无法保持登录态。
- 叠加效应：前端 `api()` 每次收到 401 都会自动调用它（`worker.js:6017`），所以**任何一次会话失效都会连带吊销你在其它设备/标签页的会话**。
- 前端 `logout()` 是 fire-and-forget（`fetch(...).catch(()=>{})`）；如果服务端吊销失败而本地状态已清空，用户以为已退出，实际 Cookie 仍有效，刷新页面会自动登录，安全预期不一致。
- README:305 只说“退出登录会写全局吊销水位”，未提它不需要登录；测试只覆盖了 `revokeSessions` 单元函数，端点零覆盖。

**复核补充**：SameSite=Strict 不能保护这个接口，因为它根本不读 Cookie；跨站表单 POST 即可触发。

**修复**：
- 给 `/api/logout` 加 `guardAdmin`，或只吊销“当前会话”而不是全局水位；
- 前端 401 时只清本地状态、跳登录页，不要自动调用服务端全局登出；
- 若保留全局登出，至少要求有效会话 + 自定义 CSRF 头/Origin 校验。

---

### P1-2 会话过期后自我锁定 10 分钟，且可被跨站图片放大（可用性事故）✅

`guardAdmin`（`worker.js:4382`）对**每一次**失败的管理请求都调 `recordLoginFailure`，阈值 5 次 / 10 分钟。而 `loadAll()`（`worker.js:6889`）并发发出 5 个请求（4 个 list + stats）。

**触发路径 A（自锁）**：标签页开着过夜 → 北京时间 00:00 触发日切定时器（`worker.js:7530`）→ 会话已过期 → 5 次 401 → **IP 被锁 10 分钟，输对密码也登不进去**，同时全局会话被吊销。

**触发路径 B（跨站 DoS，本轮新增）**：`/api/ping` 同时接受 GET（`worker.js:8379`），未带密码的 GET 会走 `recordLoginFailure`。任意网页只需放 5 个 `<img src="https://你的域名/api/ping">`（或 `/api/stats`、`/api/version`），就能以受害者 IP 累计 5 次失败并锁定登录。无需 Cookie、无需 CORS、无需用户交互。

**修复**：
- 区分“密码错误”与“会话缺失”：只对 `POST /api/ping` 且提供了非空密码的失败计数；
- 会话类失败改用更宽松的独立计数，或不计入登录锁定；
- 登录、Cron、普通管理接口使用独立限流键；
- 使用 Cloudflare Rate Limiting / Durable Object 做更强一致的限流。

---

### P1-3 令牌轮换写盘失败路径会永久报废账号（Qoder/WB 明确；Trae 路径相同，需确认是否轮换）✅/⚠️

原报告以 Qoder 为例，复核确认 **Trae 的代码路径完全相同**，但 Trae 的 `refreshTokens` 返回 `Result.RefreshToken || rt`：如果上游不轮换 refreshToken，旧令牌仍然可用，账号不会被永久报废，只会被误标 `token_dead`、下一轮可恢复；如果轮换，则与 Qoder 相同。WB 是“新令牌丢失”变体。

**Qoder / Trae 共同路径**：

1. `refreshAccount()`（Qoder）在内部就地改写 `acct.refreshToken`；Trae 在拿到 `refreshTokens()` 返回值后由调用方就地改写（Qoder `worker.js:2910`，Trae `worker.js:1155`）；
2. 随后 `putAccount` 抛错（KV 瞬时失败）；
3. 进入 catch 后比较：

```js
if (latest && latest.refreshToken && latest.refreshToken !== acct.refreshToken)  // Qoder 3028 / Trae 1163
  return signinOne(env, latest, { force, retried: true });
```

此时 `acct.refreshToken` 已经是**新**令牌，`latest`（从 KV 读）是**旧**令牌 → 必然不等 → 用**已被上游作废的旧令牌**重试 → 401 → `fatal` → 账号标记 `token_dead`，而刚拿到的新令牌随 `acct` 一起被丢弃。

**WB 变体（风险较低，但不是零）**：`signinOne` 用 `usedRt`（旧令牌）做比较（`worker.js:2196`），所以不会用旧令牌重试；catch 会继续执行 `acct.lastState='error'` 和第二次 `putAccount(env, acct)`（`worker.js:2203`），相当于一次写重试。若第二次写成功，新令牌被保存（状态为 error），不会报废；只有第二次写也失败时，新令牌才会丢失，下一轮用旧令牌刷新 → 401 → `token_dead`。因此 WB 是“双重写失败才会报废”，Qoder/Trae 是“一次写失败就可能报废”，后者更严重。两者都应改成“写盘成功后再赋值”。

**修复**：
- 在 refresh 之前保存 `const rtBefore = String(acct.refreshToken)`；冲突判断与 `rtBefore` 比较，而不是与已被改写的新值比较；
- `putAccount` 失败时重试写入，而不是落入“令牌冲突”分支；
- 更根本：不要先改内存再写盘；`refreshAccount` 返回新令牌，写盘成功后再赋值；
- 对 refreshToken 轮换加账号级锁，避免并发写。

---

### P1-4 递归重试后调用方用陈旧对象覆盖新记录 ✅

`signinOne` 在令牌冲突时 `return signinOne(env, latest, {retried:true})`（WB `worker.js:2197`、Qoder `3029` / `3161`、Trae `1164` / `1206`），内层已把 `latest`（含新 refreshToken）落盘。但返回后调用方仍执行 `trackFailStreak(env, acct, r.state)`（`worker.js:514`、`467`、`624`），而 `acct` 是**外层旧快照**。

`trackFailStreak` 在 `next !== was` 时会 `putAccount(env, acct)`（`worker.js:424`）——任何失败态（+1）或把非零 `failStreak` 清零都会触发——于是内层刚写入的新 refreshToken / `lastOkDate` 被旧快照**整体覆盖**。

**修复**：
- 让 `signinOne` 返回它实际使用的账号对象；
- 或调用方在 `trackFailStreak` 前重读一次，只合并 `failStreak` 字段；
- 所有账号变更统一走“锁内重读 + 局部字段合并”，不要整包覆盖。

---

## 三、P2 问题

### 3.1 安全

| # | 问题 | 位置 | 状态 |
|---|---|---|---|
| 1 | **Trae `host` 回调参数未校验 → 凭证外送 + SSRF**。`hostBase()` 接受任意字符串（含 `http://`），`exchangeAuthCode` 用它拼 URL 并把 `AuthCode`/`CodeVerifier`/设备信息 POST 过去；失败时 `describeExchangeErr` 把响应体前 160 字节拼进错误，经 `sess.error` 由 `/api/login/poll` 回吐。`refreshToken` 也可直接从 URL 注入并跳过兑换。内网目标在 Workers 环境通常不可达，但把 AuthCode/Verifier 外送到公网攻击者域名成立；需管理员粘贴构造 URL，属 post-auth/社工。 | 1412 / 1520 / 1694 / 1705–1722 | 🔍 |
| 2 | **`isPublicHttpsUrl` 的 IPv6 判断不完整**。`new URL('https://[fd00::1]').hostname` 带方括号，`/^(fc\|fd\|fe80)/` 永不匹配；实测 `[fc00::1]` `[fd00::1]` `[fe80::1]` `[::ffff:a9fe:a9fe]`（= IPv4 映射的 169.254.169.254）全部放行。`[::1]` 的精确判断有效。另 `notifyFetch` 未设 `redirect:'manual'`，公网域名 302 到内网会被跟随。注：Workers 环境实际触达不到 RFC1918，危害以加固为主。 | 4955 / 4968 | ✅ |
| 3 | **上游字符串字段未统一数值化/转义，存在存储型 HTML 注入面**。`fmt()` 直接 `String(n)`（5846）；`renderWb` 的 `a.streak + ' 天'`/`fmt(a.total)`（6144–6145）、`renderTrae` 的 `'+' + a.lastCredit`（6099）、`renderAccountInfoRows` 的 `fmt(a.credits)`/`a.streak + ' 天'`/`fmt(a.lastCredit)`（6417–6423）都直接拼 `innerHTML`。Trae `res.points` 未 `Number` 强转（1027/1278），WB `streak_days/total_credits` 未做类型校验（2218/1928）。CSP `script-src 'self'` 会挡住内联脚本，但标记/样式注入（假登录浮层、钓鱼链接）成立，且是**存储型**（写进 KV metadata）。对比 Trae 在 1090 对 `credits` 做了 `typeof === 'number'` 归一化。 | 5846 / 6099 / 6144 / 6417 / 2218 / 1928 | 🔍 |
| 4 | `handleInspect` 原样回显上游 `campaigns`/`raw`（可能含 uid/email）；有管理员鉴权，可接受但建议裁剪为摘要。 | 3336 | 🔍 |
| 5 | `safeEqual` 对 >1024 字节的输入**恒返回 false**（`diff \|= (x.length > max ? 1 : 0)`）。即 `ADMIN_TOKEN`/`INTERNAL_SECRET`/`CRON_SECRET` 任一超过 1024 字节都会导致对应鉴权失败（超长 ADMIN_TOKEN 无法登录、超长 INTERNAL_SECRET 自请求全 401、超长 CRON_SECRET 定时任务 401）。实际影响近乎为零，但这是鉴权原语里的真实缺陷。**[复核修订]** 原报告描述正确；第二轮初稿曾误以为是“前 1024 字节相同即判等”，实测已改正。修复时注意 `requireCron`/`requireAdmin` 目前是同步调用，不能直接把 `safeEqual` 改成 async；可用同步摘要比较，或把两处一起改成 async。 | 4189 | ✅ |
| 6 | `cookieValue` 的 `decodeURIComponent` 无 try/catch，畸形 Cookie（如 `sid=%`）会让 `checkAdmin` 抛 URIError → 未鉴权请求也能打出 500。 | 4223 | 🔍 |
| 7 | `/cron` 允许 `?key=CRON_SECRET`，口令会进入 URL/访问日志；且不校验 HTTP method，`GET /cron?key=` 同样触发全量签到。 | 8363 | 🔍 |
| 8 | 请求体 1MB 上限只检查 `Content-Length` 头，chunked 请求可绕过（Cloudflare 自身另有上限）。 | 8303 | 🔍 |
| **A-1** | **`INTERNAL_SECRET` 实际是第二个管理员 API 密钥**。`checkAdmin` 在所有 `guardAdmin` 路由接受它（4305–4313），测试也用它调用管理接口；拿到它即可列表、改名、删除、添加、改通知、跑全量签到。它不是“仅模块间可用”的低权限口令。 | 4305 / 8574 | 🔍 |
| **A-2** | **`WORKER_URL` 未校验同源，可能外传 `INTERNAL_SECRET`**。`selfRunOne` 把 `INTERNAL_SECRET` 放在 `X-Admin-Token` 发到 `origin + /<platform>/api/run-one`；若 `WORKER_URL` 配错成攻击者域名，秘密直接泄露。 | 432 / 8611 | 🔍 |
| **A-3** | **KV 登录限流可被跨边缘节点绕过**。失败计数是 KV 读改写，Cloudflare KV 最终一致；传播窗口内不同 colo 可能都读到旧计数。KV 同 key 写入频率限制也会削弱计数。 | 4318–4357 | 🔍 |
| **A-4** | **反向标签页劫持（reverse tabnabbing）**。Trae/WB/Qoder 的 `window.open` 未加 `noopener`；官方登录页可拿到 `window.opener` 并导航控制台。 | 7094 / 7169 / 7231 | 🔍 |
| **A-5** | **会话密钥在极端缺配置时退化为空字符串**。`_sessionKey` 使用 `SESSION_SECRET \|\| ADMIN_TOKEN \|\| MASTER_KEY \|\| ''`；三者全缺时签名密钥是 `SHA-256('')`，可伪造会话。正常部署不会触发，但应显式拒绝启动/请求。 | 4240–4250 | 🔍 |

---

### 3.2 功能与逻辑

| # | 问题 | 位置 | 状态 |
|---|---|---|---|
| 9 | **Qoder 营销卡被当成“今日已签”**。`target` 从可领行里按 `actionRank` 排序取第一条，若只有营销卡（VIEW_DETAILS）可领，它会被领取并在 3145 写 `lastState='checked'` + `lastOkDate=today`（与 `actionType` 无关）。`hasBenefitRow` 防护只在 `!target` 分支生效（3083）。结果：真正的每日 credits 永远拿不到，控制台显示“今日已签”，10:20 补签 cron 也被 3002 跳过。**[严重度说明]** 第二轮独立审查曾将其列为 P1；按本报告“P1=不可逆数据丢失/会话安全”的口径，此处降为 P2-9，但建议与 P1 同批修复。 | 3063–3146 | 🔍 |
| 10 | **Trae 刷新成功后 `claim` 网络异常被误判为 `token_dead`**。第 1198/1200 行已把新令牌写入并落盘，所以 1205 行的 `latest.refreshToken !== acct.refreshToken` 在“读写一致”的常见情况下恒为假（重试守卫基本是死代码）；若 KV 恰好返回旧值，则会用旧令牌重试。两条路径最终都可能落进 `token_dead`：`claim` 超时（2×20s）会把账号标死、提示重新扫码，而令牌其实刚刷新成功。 | 1196 | 🔍 |
| 11 | **Trae HTTP 5xx 被误判为 9074 限流并冷却 55 分钟**。`res.status >= 500` 被 OR 进限流分支，一次上游 500 会写 `cooldownUntil = now + 55min`、文案还写“限流 9074”。 | 1220 | 🔍 |
| 12 | **豆包 `inactive`/`wait` 分支不回写账号状态**。`signinOne` 只构造 `result`，没设 `acct.lastState`/`lastMsg`，但末尾仍 `putAccount`。列表读的是 KV metadata，所以接口返回 `inactive`/`wait`，卡片却停在上一轮状态（常见是 `available`“今日可领取”）。 | 3681 / 3772 | 🔍 |
| 13 | **豆包领取 POST 被自动重试**。`dbFetch` 默认 `retries=1`，对 5xx **和超时**都会重发；`EP.claim` 复用了默认值。网关 502 或边缘超时但上游已受理时，会二次提交领取。 | 3479 / 3703 | 🔍 |
| 14 | 豆包领取回查窗口过短（固定 1s × 2），上游落账慢于 2s 就被判 `confirming`：当天不再重试，`lastOkDate`/`totalCredit`/`totalSigned` 全部漏记。 | 3730 | 🔍 |
| 15 | 豆包连续天数取的是**领取前**的探测值，成功后显示比实际少 1。⚠️ 需真实上游确认连续天数是否在 claim 后立即 +1。 | 3746 | ⚠️ |
| 16 | 豆包 `/api/add` 去重用 `Promise.all` 全量解密，任意一条记录解不开（换过 MASTER_KEY）会让整个接口 500。 | 3794 | 🔍 |
| 17 | 豆包更新分支（命中同 sessionid）不重新探测，`lastState` 可能还留着 `token_dead`，列表继续显示“Cookie 已失效”。 | 3802 | 🔍 |
| 18 | 撞锁返回的 `{state:'skipped'}` 被 `STATE_DONE`/`STAT_OK` 算作成功，并发撞锁的结果会记进当日统计、通知里显示成“已签”。 | 8592 | 🔍 |
| 19 | 豆包非 `checked` 结果不带 `points`，当天首轮就是“已在手机端签过”时统计页当天积分被记 0。**[复核修订]** 这与 README“已签但没有新增到账记 0”的口径一致，属于设计取舍而非确定性 bug；若要统计“当天额度”，需要单独标记来源。 | 3741 | 🔍 |
| 20 | 豆包 `credits` 是**历史累计值**却被 `recordStats` 当余额写进统计第 3 列；账户信息弹窗又把 `totalCredit` 当“余额/积分”展示。**[复核修订]** 统计排行表当前并未渲染 `balance` 字段，“排行里显示为余额”不准确；语义问题存在，但展示位置是统计记录和账户信息弹窗。 | 3750 / 5303 / 6417 | 🔍 |
| 21 | 通知摘要条件漏了 `t.avail`：`suffix` 只在 `extra.length > 1 \|\| t.skip \|\| t.pending \|\| t.bad` 时拼接。平台只有“可领取”账号时，`extra` 只有一项且其它条件为 0，于是平台行只剩 `⏳ 0/1 · 成功率 0%`，没有任何解释；总体行也不含 avail。 | 5095 | 🔍 |
| 22 | `readStatMonth` 吞掉所有异常，KV 抖动时整月被当成 `{}`，统计页无声掉一个台阶。 | 5208 | 🔍 |
| 23 | `actionRank` / `typeTag` 用大小写敏感的 `indexOf`/`!==`，而 `hasBenefitRow` 用 `/CLAIM_BENEFIT/i`，小写 `actionType` 会被排到最后却仍算权益行。 | 2953 / 3078 | 🔍 |
| **A-6** | **Qoder claim 对非 JSON 的 200 响应假成功**。`qoderFetch` 解析失败返回 `json = {}` 且状态仍 200；`claimCampaign` 拿到空对象后 `body.status` 为 undefined，走 `claim.status === 200` 分支，直接记 `checked` + `lastOkDate`，金额 0。WAF/网关返回 HTML 时会被伪装成成功。 | 2573–2580 / 3133–3151 | 🔍 |
| **A-7** | **Trae refresh 的任何异常都被标记 `token_dead`**。`refreshTokens` 的 DNS/超时/5xx 重试失败都走 `token_dead`，与 WB 的 `e.fatal` 区分不一致；临时网络故障会提示用户重新扫码。 | 1159–1171 | 🔍 |
| **A-8** | **WorkBuddy 没有 429/冷却处理**。`doCheckin` 对非 0 code 直接 `error`，没有 `cooldownUntil`；限流后会每次运行继续打上游。 | 2148–2159 | 🔍 |

---

### 3.3 并发与可靠性

| # | 问题 | 位置 | 状态 |
|---|---|---|---|
| 24 | **单账号 KV 锁在 undici 运行时下静默失效**。`fwd = new Request(request, {headers})` 之后 `request.clone()` 抛 `unusable`（已实测），被 `catch {}` 吞掉 → `id` 为空 → 锁被跳过。workerd 的 `Request` 代理行为可能不同，需在生产验证，但这是防御性代码的典型踩坑。**若 workerd 同样行为，P1-3/P1-4 的并发触发概率会显著上升。** | 8581 / 8586 | ✅（Node）/⚠️（workerd） |
| 25 | **整条账号记录 read-modify-write，无 CAS / 无写前重读**。WB 2203/2220/2244/2281、Qoder 3015/3035/3056/3096/3173、Trae 1158/1200/1283 全部把内存快照整体写回；`handleRename`、豆包 `handleCookie`/`handleMode`、Qoder `handleMachineSave` 也没有账号锁。后写者会用已作废的令牌覆盖先写者的新令牌。锁 TTL 45s 也短于单账号最坏耗时。 | 见左 | 🔍 |
| 26 | **`/api/info`、`/api/inspect` 会轮换令牌但不在锁内**（网关锁只匹配 `/api/run-one`）。这两个接口刷新令牌后用旧快照 `putAccount`（2377、3255），与正在跑的签到并发时同样会烧掉/覆盖令牌；写盘抛错时新令牌直接丢失、只回 502，账号静默报废。`handleInspect` 还是一个会改状态的 GET。 | 2377 / 3255 | 🔍 |
| 27 | **自请求 30s 超时短于单账号最坏耗时，超时后降级会二次执行同一账号**。`selfRunOne` 30s 上限，但单账号最坏可远超（refresh 40s + 列表 40s + 再 refresh 40s + 领取 40s）。超时后 `handleRun` 立刻在本地重跑一遍，绕过网关 KV 锁；该账号被处理两次（重复领取尝试、令牌轮换冲突、统计重复）。 | 432 / 457 | 🔍 |
| 28 | **缺少整体时间预算**。Trae `signinOne` 串行链最坏约 22 次子请求 / ~160s；`runPool` 用 `Promise.all` 无总 deadline，一条慢账号即拖死整批。 | 1122 / 457 | 🔍 |
| 29 | `handleRunOne`/`handleRename` 对坏记录返回友好的 400，但 `handleInfo` 的 `getAccount` 未加 try/catch，记录损坏时返回 500（Trae 1303、WB 2355、Qoder inspect 3241、Doubao inspect 3918）。 | 1303 / 2355 | 🔍 |
| **A-9** | **删除账号与运行中的签到竞态，账号可能“复活”**。`handleRemove` 只 `delete`（575–581）；签到结束无条件 `putAccount`（1283 等）。用户或 Cron 删除后，正在跑的签到会把记录重新创建。 | 575 / 1283 | 🔍 |
| **A-10** | **纯 UI 登录不会学习 `SELF_ORIGIN`**。记录 origin 只认请求头里的 ADMIN_TOKEN（8310–8326）；UI 登录把密码放 body（8383–8403），后续只带会话 Cookie，所以 `__self_origin__` 永远不写。未配 `WORKER_URL` 时 Cron 走 `http://internal`，自请求失败 → 降级本地执行，失去独立子请求配额。 | 8310 / 8611 | 🔍 |
| **A-11** | **`recordStats` 两次抢锁失败就静默丢弃本次统计**。统计是旁路，但会导致当天数据缺一段；建议记录一次轻量重试/日志。 | 405–416 | 🔍 |
| **A-12** | **`withKvLock` TTL 45s 短于最坏单账号耗时**，锁会提前过期；KV 锁本身也非原子。 | 194–219 | 🔍 |

---

### 3.4 UI / 前端

| # | 问题 | 位置 | 状态 |
|---|---|---|---|
| 30 | **从“设备身份”弹窗弹出的确认框被完全遮住**。所有 `.nv-mask` 共用 `z-index:60`，而 `#uiModal`（8164）在 DOM 中早于 `#qdMachineModal`（8241），确认框渲染在设备身份弹窗**下方**。点“清除”后界面毫无反应，但 `setTimeout` 已把焦点移到“确定”按钮 —— **用户回车即执行破坏性清除**。 | 7743 / 5762 | 🔍 |
| 31 | `logout()` 不关闭任何已打开的弹窗。所有 `.nv-mask` 都在 `#mainView` 之外，401 触发登出时通知设置弹窗仍盖在登录页上，密码框点不到，只能按 Esc 脱困。 | 6010 | 🔍 |
| 32 | `runAll()` 的失败明细写进 `#err-trae/wb/qoder/doubao`，这些节点分别在各面板内；toast 只报“新签 N 个”。在“统计”标签页点“全部签到”，即使有账号令牌失效也只看到“全部签到完成”。 | 6959 | 🔍 |
| 33 | 打开“详细设置”会静默勾上渠道开关（`cb.checked = true` 但不保存）；关闭后 `nvPayload()` 读到的就是被改过的值，下次保存就把从未配置过的渠道置为启用。 | 7465 | 🔍 |
| 34 | 统计页图例（裸 `<span>`）与排行表头只有 `onclick`，键盘不可达；账号列表表头反而做了 `tabindex` + `keydown`，两处不一致。 | 6838 / 6779 | 🔍 |
| 35 | 右键菜单无 `role="menu"`/`role="menuitem"`，Esc 关不掉（`initA11y` 的 Escape 只处理 `.nv-mask`），打开时不移动焦点，菜单又在 body 末尾，键盘用户要 Tab 完整页才够得到。 | 7756 | 🔍 |
| 36 | `renderWb` 用**客户端时钟**重算 `signedToday`/`ranToday`，覆盖服务端已算好的同名字段，与“前端不自行推测”的注释相悖；客户端时钟偏差会显示错状态。 | 6117 | 🔍 |
| **A-13** | **通知配置是整包覆盖，部分保存会清空非密钥字段**。服务端只对 `token/secret/key/apiToken` 做空值回退；`chatId/appId/openid/from/to/accountId/group/server` 和 `enabled` 直接覆盖。配置 GET 失败或未加载完就点“详细设置 → 保存”，会清空其它渠道标识并禁用渠道；直接 POST `{}` 也会。 | 7415–7453 / 8480–8530 | 🔍 |
| **A-14** | **Trae 扫码窗口在异步请求后打开，容易被浏览器拦截**。`window.open(d.authUrl)` 发生在 `await api(...)` 之后；WorkBuddy/Qoder 已预开 `about:blank`，Trae 没有。fallback 链接可用，但主路径体验受损。 | 7092–7097 | 🔍 |
| **A-15** | **`msgQoder` 跨天仍显示昨天的 `wait` 说明**。`tagQoder` 判断了 `ranToday`，`msgQoder` 没有；跨天后标签是“今日未签”，下方却仍是昨天的“没有可领取的活动”。 | 5908–5914 | 🔍 |
| **A-16** | **统计页按平台筛选只影响图表/占比/排行，不影响 KPI 和 CSV**；快速切换 7/30/90 天时响应可能乱序，旧范围覆盖新范围。 | 6798–6826 / 6587–6601 | 🔍 |
| **A-17** | **Bark/邮箱详情弹窗的“发测试”实际测试所有已配置渠道**，可能消耗 QQ 每日配额；详情弹窗保存/测试按钮也没有 disabled 保护，可重复提交。 | 7485–7494 | 🔍 |
| **A-18** | **`logout()` 只重置 `state.tab`，不重置 tab 的 `.on`/`aria-selected` 与 `#panel-*`**；下次登录后 UI 可能停在上次的统计页，而 `state.tab` 是 `trae`。 | 6010–6033 | 🔍 |

---

### 3.5 文档 / 工程

| # | 问题 | 位置 | 状态 |
|---|---|---|---|
| 37 | README 图注说通知“密钥明文回显”，实现是脱敏的（只回 `'已配置'` + `*Set` 布尔），文档与实现**相反**，误导读者对控制台安全性的判断。 | README:238 vs 4831 | 🔍 |
| 38 | **19 个通知环境变量代码在读、README 一个都没写**（`TG_*`/`QQ_*`/`BARK_*`/`CF_EMAIL_*`）。整条“环境变量配通知”通路无文档。 | 4665 | 🔍 |
| 39 | **缺生产级部署配置**：无 `wrangler.toml`/`wrangler.jsonc`、无 `wrangler` 依赖、无 `dev`/`deploy` 脚本、无 CI、无 `.dev.vars.example`。KV 绑定、5 个 Secret、2 条 cron、20+ 可选变量全靠控制台手工点，线上配置无法版本化/评审/回滚；README:369 “改完版本号后重新部署”实际意味着把 8,645 行重新粘贴一遍。 | 仓库根 | 🔍 |
| 40 | 路由文档缺口：README 未覆盖 `/api/session`、`/api/stats`、`/api/run-all`、`/api/notify`(GET/POST)、`/api/notify/test`、`/{p}/api/run-one`、静态资源与全部模块子路由；且 Trae 删除路由是 `/trae/api/accounts/remove`，与另三平台的 `/api/remove` 不一致，README:327 却统一写成 `/api/remove`。 | README vs 1857/2402/3355/3961 | 🔍 |
| 41 | 统计 KV key 文档不准：README:144 写 `stat:YYYY-MM`，实际落成 `trae:stat:YYYY-MM`。 | README:144 | 🔍 |
| 42 | `.gitignore` 只有 3 行；`.workbuddy-ai/memory/2026-12-02.md`（agent 记忆产物）**已被 git 跟踪**，`.dev.vars`、`.wrangler/` 未忽略。`.screenshots/` 目前实际为空目录，风险较低。 | `.gitignore` | ✅ |
| **A-19** | **WorkBuddy UA 未使用 `UPSTREAM_VERSIONS.wb.ua`**。`/api/version` 返回常量，但 `wbFetch` 仍硬编码 `workbuddy-signin-worker/1.0`（1956）；改常量不会影响实际请求，版本集中管理名不副实。 | 117 / 138 / 1956 | 🔍 |
| **A-20** | **前端 85KB JS 是模板字符串，ESLint 与单测完全看不到**。`PAGE_JS`（5838–7856）不在 `eslint.config.mjs` 的解析范围；测试只检查字符串长度和 `<style>/<script>` 不存在，没有 `new Function(PAGE_JS)` 语法断言。历史提交已多次出现 `const` 重赋值导致 UI 白屏。 | 5838 / eslint 1–36 / tests 150–159 | 🔍 |
| **A-21** | **README 截图仍是旧版**：通知截图展示“密钥明文回显”和 `node openid-helper.mjs AppID AppSecret` 的不安全用法（截图内是 Demo 值，未泄露真实密钥）；控制台截图无豆包/统计标签、旧操作列，且含账号备注和余额。公开仓库建议重新截图并脱敏。 | `screenshot-*.png` | 🔍 |
| **A-22** | **`BUILD` 手工维护**：仍为 `2026-12-09d`，没有自动生成机制；`/api/version` 的构建号可能滞后于实际部署。 | 5380 | 🔍 |
| **A-23** | **Qoder 登录轮询版本号硬编码**：`Cosy-Version: 1.0.1` / `Cosy-ClientType: 5` 未纳入 `UPSTREAM_VERSIONS`，与 Trae/豆包/Qoder 活动请求的集中管理不一致。 | 2804 | 🔍 |

### 3.6 第三份报告补充（C 系列，P2）

| 编号 | 问题 | 位置 | 状态 |
|---|---|---|---|
| **C-1** | **豆包 `burnGuard` 把所有 `noClaimDate` 原因折叠成 `official`（需客户端）**。`noClaimDate` 会在 710010702、业务错误、`confirming`、回执未 `checked_in` 时被设置；当天后续轮次统一返回“今天已经提交过领取（或需要电脑版）”，用户无法区分“网页端限制”“待确认”“业务错误”。仅限当天，次日会重新探测。 | 3674 / 3698–3701 | 🔍 |
| **C-2** | **重新扫码/重新授权/更新 Cookie 后不重置 `lastState/lastMsg`**。Trae 只改 `lastMsg`，WB/Qoder 只更新令牌，豆包重复添加只改 Cookie；UI 仍可能显示“令牌失效/Cookie 失效”，直到下一次运行。 | 1615–1638 / 2094–2117 / 2837–2851 / 3802–3810 | 🔍 |
| **C-3** | **顶部“全部签到”不检查豆包 `autoClaim`**。单平台“立即运行”会弹确认（7499–7514），`#runAll` 直接 `POST /api/run-all`（7497），会绕过豆包自动领取的风险确认。 | 6939–6985 / 7497 | 🔍 |
| **C-4** | **运行摘要不完整**。`runAll` 顶层 `{error}` 只写到 `#err-trae`，其它平台无提示；不显示 `notifyError`；单平台 toast 只统计 `checked/skipped/available`，漏掉 `pending/cooldown/already`（`error` 走 `showErr`，`available` 有单独提示）。 | 6959–6967 / 6900–6911 | 🔍 |
| **C-5** | **`sessionFloor` 在 KV 读失败时 fail-open**。读失败返回 0 并缓存 60 秒；已吊销会话在该窗口内仍可通过验签。安全上应 fail-closed，或至少记录告警/缩短缓存。 | 4265–4272 | 🔍 |
| **C-6** | **通知正文没有按渠道截断**。`summarizeResult` 在多账号/多失败时可能超过 Telegram 4096 字符、QQ 主动消息上限；发送失败只进 `notifyError`，用户可能看不到。建议按渠道截断并追加“另有 N 条”。 | 5033–5128 / 4881 / 4928 | 🔍 |
| **C-7** | **`regionOf` 对 `__proto__`/`constructor` 返回非 region 对象**。`REGIONS[key] \|\| REGIONS.cn` 没有 `Object.hasOwn` 保护；`__proto__` 返回 `Object.prototype`，`constructor` 返回 `Object` 构造函数，二者都没有 `key/web/api`。`body.region` 传 `__proto__` 时 Qoder 会生成 `undefined/device/selectAccounts?...`，`machine:undefined`；WB 会用 `undefined/v2/...` 请求。 | 1902 / 2455 | ✅ |
| **C-8** | **Qoder `BLOCKED` 没有冷却**。`blocked` 只写状态，不写 `cooldownUntil`；当天后续轮次仍会请求 claim，浪费配额并可能加重风控。 | 3122–3134 | 🔍 |
| **C-9** | **Trae/Qoder 的 `handleInfo`/`handleInspect` 没有“刷新失败后重读最新令牌再试”**。并发轮换时可能用旧 refreshToken 刷新失败并返回 502，而 KV 里已有新令牌；WB 有该重试，Trae/Qoder 没有。 | 1299–1330 / 3237–3265 | 🔍 |
| **C-10** | **Qoder 登录轮询把 404 当 pending**。404 可能是授权会话不存在/已过期，但被当成“还没确认”；前端会一直轮询到 TTL（约 14 分钟）。 | 2807 | 🔍 |
| **C-11** | **邮件 `from/to` 未校验**。`fromName` 只去换行，`from` 未做邮箱格式/控制字符/多地址校验；虽然不是原始 SMTP 头注入，但可能被 Cloudflare API 拒绝或产生意外地址解析。 | 4994–5006 | 🔍 |

---

## 四、P3 问题（择要）

### 4.1 死代码

- `kit.scheduledRun` + 四个模块的 `__mod.scheduled`（604、1870 等）完全不可达，外壳 `scheduled` 只走 `runAll`。
- 模块 `makeModuleFetch` 的 `/cron` 路由（1855 等）经 `/trae/cron` 等形式在管理员鉴权后**可达**，但没有调用方，且语义与外壳 `/cron` 不同，属于误导性残留，不是严格意义的死代码。
- `env.SELF_ORIGIN` 全文件从未赋值；其功能影响已提升为 P2 A-10。
- `checkAdmin` 的 `allowPassword` 参数无人传（`via: 'password'` 永不出现，8577 行分支恒真）。
- `bjHour()`（5858）从未调用。
- Trae `handleLoginPoll`（1791–1804）路由存在但前端不使用（Trae 走粘贴回调 URL 的流程）；属于未使用代码。
- `parseCallbackParams` 的 `error` 字段解析后从未使用，带 `?error=access_denied` 的回调会得到误导性的“没找到 authCodeInfo”。
- `/api/ping` 中 `if (!env.ADMIN_TOKEN) return 500`（8398）不可达（前面必然已返回 401 或内部密钥成功）。

### 4.2 时间格式

服务端输出 `"2026-12-10T07:44:58.415 +08:00"` 这种**非标准 ISO**（空格分隔偏移），`new Date()` 解析返回 `Invalid Date`（已实测）。当前前端只做字符串切片所以没暴露，但任何消费者（含通知正文里的 `at`）一旦用 `new Date()` 就炸。建议改成标准 `+08:00` 无空格格式。

### 4.3 协议健壮性

- Trae `refreshTokens` 只认 `r.json.Result.RefreshToken` 精确键名（1012），服务端换键名时会静默沿用已作废的旧 RT（`exchangeAuthCode` 为此专门用了 `deepFind`，这里没有）。
- `AUTH_FAIL_CODES` 只匹配响应体 `code`，不看 HTTP 状态，401/403 无 `code` 字段时不会触发刷新。
- `traeUidFromJwt` 不验签却用作“同一账号”判据（1598），随后覆盖该账号的 refreshToken 与设备密钥。
- WB `wbFetch` 对 POST `/daily-checkin` 在 5xx/超时后重试；若首次其实已成功，重试返回 10001 → 记为 `already`，`points:0`、`totalSigned` 不增，统计偏低。
- **A-24**：Qoder claim 响应是否用 `data` 包一层（3118）。其它端点都做了 `r.json.data` 解包（2804、2904），唯独领取用原样判断。若上游返回 `{"data":{...}}`，则 `BLOCKED` 与 `pending` 都判不出，会被记成 `checked` 并用 `target` 行金额累加 `totalCredit` —— 假成功 + 统计虚高。需用 `/qoder/api/inspect` 拿真实 claim 响应确认。
- **A-25**：WB cn/intl 去重忽略 region（2094–2118）。若两个版本返回相同 `sub`/`uid`，国际版登录会顶掉国内版记录；Qoder 版本（2845）正确比较了 region。需真实数据确认 uid 是否相同。
- **WB `persistAccount` 对坏记录不宽容**：去重循环直接 `await getAccount(env, meta.id)`（2104–2108），没有逐条 catch；一条记录解不开会让重新扫码登录失败。Trae/Qoder 都有逐条 catch。
- **Trae `LOGIN_LATEST` 是全局单键**：同时发起两次登录时，后一次会覆盖前一次；粘贴第一次 URL 若缺少 `trace/state`，会回退到第二次 session，verifier 不匹配导致兑换失败。建议缺少 trace 时直接拒绝，而不是回退全局 latest。
- **Trae `CALLBACK_LOCAL` 固定 17388 端口**：如果本机该端口被其它程序占用，回调可能被别的程序接收；这是 Trae 限制，但文档应提示。
- **WB `persistAccount` 在 accessToken 无 uid 且 refreshToken 不同时可能创建重复账号**：`accountUid` 为空时只靠 refreshToken 判重；建议用 email/sub 兜底或提示用户。

### 4.4 QQ helper 脚本

- 注释与 README 声称“只依赖 Node 18+”，但全局 `WebSocket` 客户端到 **Node 22.0.0** 才默认启用（Node 20.10/21 需要 `--experimental-websocket`），Node 18/20 上直接 `ReferenceError`，页面引导的 `curl -O` + `node openid-helper.mjs` 流程走不通。
- 心跳间隔写死 40000ms，没用 op 10 Hello 里的 `heartbeat_interval`；官方默认值可能不同，存在被判超时断连的风险（⚠️ 需实测）。
- 无 `ws.onclose` 与 op 7/op 6 处理，网关断连后脚本会静默挂到 60s 定时器才退出。

### 4.5 可访问性

- `.nv-mask` 只有 `role`/`aria-modal` 缺 `aria-labelledby`，且 role 挂在全屏遮罩而非 `.nv-card` 上。
- 标签页缺 `aria-controls`、面板缺 `aria-labelledby`、无左右方向键切换。
- `.nv-x` 关闭按钮只有“×”文本，无 `aria-label`。
- `<th>` 上同时设 `role="button"` 与 `aria-sort` 会破坏 columnheader 语义。
- `#traeQrUrl`、通知弹窗所有 `.nv-row > span` + input、`#qdMachine*` 均无 label 关联。

### 4.6 前端细节

- `renderStats` 在 `!rows.length` 时提前 return，`#cntStats` 保留旧值。
- `refreshAccountInfo` 只更新弹窗不回写 `state.data[p]`，点完“实时查询最新”后表格仍是旧值。
- 保存后用（通常为空的）输入框判断状态，把已配置渠道显示成“未配置”。
- `login()` 的 Enter 路径不检查 `btn.disabled`，长按回车连发 `/api/ping`。
- `logout()` 只重置 `state.tab`，不重置 tab 的 `.on`/`aria-selected` 与 `#panel-*`（已列 A-18）。
- 切标签页不停 `wbTimer`/`qoderTimer`/`traeWatch`；`traeWatch` 的窗口引用是局部变量，`logout()` 关不掉 Trae 登录弹窗。
- 单次 poll 失败（非 2xx）即 `stopQr()` 终止整个登录流程；2.5s 间隔在慢请求下会叠加多个在途 poll。
- `hideCtx` 的 130ms 定时器与 `openMenu` 竞争，130ms 内连续右键会“闪一下然后消失”。
- `statChart` 在 `max < 1` 时 `Math.round(top*g/3)` 输出重复的 0 刻度。
- Bark/邮箱详细弹窗的保存与测试按钮没有 `disabled` 保护，可重复提交。
- 直接显示原始 `lastRun` / `fetchedAt`（`2026-12-10T07:40:00.000 +08:00`），未格式化。
- **A-26**：`#uiModal` 没有点击遮罩关闭，和 `nvModal`/`infoModal` 行为不一致；`#qdMachineModal` 也没有遮罩关闭。
- **A-27**：`ctxMenu` 没有 Esc 关闭和焦点转移（已列 P2-35）。
- **A-28**：统计页 KPI/CSV 不受平台筛选影响（已列 A-16）。

### 4.7 eslint 配置

`process`、`Buffer` 被声明为 `worker.js` 的全局，但二者只出现在 `QQ_OPENID_HELPER` 模板字符串里，Worker 运行时并无这两个全局 —— 会让误用 Node API 的 bug 逃过 `no-undef`。建议按文件拆分 globals。

### 4.8 第二轮补充（A 系列，P3）

| 编号 | 问题 | 位置 |
|---|---|---|
| A-29 | `sessionFloor` 的 isolate 缓存 60 秒，登出不是立即全局生效；README 已说明，但可缩短 TTL 或在登出响应中提示。 | 4262–4271 |
| A-30 | `handleMachineSave` 对 token/type/code/id 没有长度上限，管理员可写入超大值。 | 3192–3212 |
| A-31 | Cookie 未使用 `__Host-` 前缀；响应未设置 COOP/CORP；CSP 未显式 `object-src 'none'`。 | 4228 / 4171 |
| A-32 | Cron 的 `runAll` 结果未落日志；未配通知时，签到失败在 Worker 日志里几乎不可见。 | 8607–8625 |

### 4.9 第三份报告补充（C 系列，P3）

| 编号 | 问题 | 位置 |
|---|---|---|
| C-12 | 豆包 `handleCookie` 更新 Cookie 后不写 `lastRun`，UI“上次运行”仍是旧时间。 | 3853–3889 |
| C-13 | 豆包 `clientVersion` 覆盖是死功能：`effectiveVersions` 声明 `perAccountOverride: true`，但 `handleAdd` 固定写默认值，UI/API 无法修改。 | 146–147 / 3462 / 3820 |
| C-14 | Qoder `handleMachineSave` 的账号路径忽略 `body.region`，可能把不同地区的机器身份存到账号。 | 3192–3212 |
| C-15 | 豆包 `handleInspect` 的 `fetchedAt` 只有日期（`bjDay()`），前端“查询时间”不精确。 | 3915–3953 |
| C-16 | 豆包 `probeAccount` 把“活动详情结构不识别”归为“没有每日签到任务”，诊断信息不够准确。 | 3616–3658 |
| C-17 | Qoder `persistAccount` 在 `userId` 为空时不去重，可能创建重复记录；建议用 accessToken 的 `sub`/`email` 兜底。 | 2837–2853 |

---

## 五、性能专项

| 问题 | 位置 | 影响 |
|---|---|---|
| `runAll` 四个平台**串行**执行，平台内部已限并发 4，跨平台再串行让全量签到墙钟时间约 ×4 | 4428 | 高 |
| 未配置 `INTERNAL_SECRET`（README 标为可选）时，`selfRunOne` 每次都抛错，所有账号退化为**同一次调用内 4 路并发执行**（不是串行），共享同一份子请求配额，免费版 50 次容易触顶 | 433 / 457 | 高 |
| `assetResponse` 每次请求都对整个 `/app.js`（约 80KB）重算一遍 FNV 哈希生成 ETag，未按资源缓存 | 4156 | 中 |
| `recordStats` 每次平台运行都“读整月 JSON → 合并所有账号 → 写回”；账号多时单次写入可达数百 KB，KV 写放大/序列化 CPU/写配额压力明显 | 375–417 | 中 |
| `buildStats` 最多读 7 个月 × 4 平台 = 28 个 key，再加 4 次账号 list；可加缓存/预取 | 5219–5256 | 低 |
| `riskHeaders` 每次调用都重做 KV get + HKDF + AES-GCM 解密；`?probe=1` 时共 4 次 | 2713 | 中 |
| `persistAccount` / `saveScannedAccount` 去重是**串行**全量解密 N 条记录；`/api/add` 是 `Promise.all` **并行**解密，但一条坏记录会让整个接口失败 | 2104 / 2843 / 3794 | 中 |
| Trae `signinOne` 中 `statusOf` 与 `creditsOf` 可并行却串行 await | 1255 / 1274 | 中 |
| `bindSort` 的 `getVal` 在**每次比较**里都 `querySelectorAll('td')` + 读 `textContent`，n·log n 次 DOM 查询 | 6302 | 中 |
| resize / 图例 / 指标 / 排序每次都整块重建 `statBody`（90 天 × 4 平台 SVG + 两张表），resize 只需重画图表 | 7056 / 6757 | 中 |
| `body::before` / `body::after` 两张全屏 `position:fixed` 图层 + `mask-image` 径向渐变，低端机滚动合成成本偏高 | 5472 | 中 |
| `button:hover` 与 `tbody tr:hover` 都在 transition `box-shadow`，hover 触发重绘 | 5508 / 5571 | 低 |
| 鉴权通过时若 origin 变化则每次请求都写一次 KV（`SELF_ORIGIN_KEY`），多域名交替访问会烧写配额；且纯 UI 登录根本不会写（A-10） | 8310 | 低 |
| 页面资源：JS 84,927 字符、CSS 28,508 字符、HTML 23,918 字符；单文件 worker 约 399KB，冷启动解析成本高于拆分模块 | 5838 / 5444 / 7858 | 中 |

---

## 六、测试与工具链

**当前状态**：`npm test` 为**偶发不稳定**（本轮 20 次：19 次全绿、1 次失败），`npx eslint worker.js tests` 0 error / 0 warning。

### 6.1 失败用例根因（已定位并实测）

用例：`会话令牌：签名/验签/篡改/过期`（`tests/worker.test.mjs:69`）。

HMAC-SHA256 签名 32 字节 → base64url 43 字符，末字符只用高 4 bit，低 2 bit 是填充位；`b64urlDecode` 直接补 `=` 交给 `atob`，不校验这 2 bit。实测把末字符替换成 `x` 后约有 **5%~6.25%** 概率验签通过（取决于原始末字符的高 4 bit 是否与 `x` 相同）。本轮 20 次测试复跑出现 1 次失败，与理论值一致。

**定性：仅是正确性/测试问题，不是安全漏洞。** 没有 HMAC 密钥就无法构造出解码后等于正确 32 字节的签名，4 个等价 token 全部对应同一个合法会话；本项目用全局水位吊销、不按 token 值黑名单，因此无实际影响。

**修复**：`verifySession` 中加规范化断言 `b64urlEncode(b64urlDecode(parts[1])) === parts[1]`，测试即稳定。

### 6.2 安全关键路径零覆盖

- `requireCron` 的 500 / 401 两分支
- `checkAdmin` 走 Cookie 的路径（所有 handler 测试都用 `X-Admin-Token` 头）
- “ADMIN_TOKEN 不能用于 `/api/*` 管理接口”这条核心断言（只测了空口令/错口令）
- run-one 网关 KV 锁路径（8584–8597）
- `handleRun` 自请求与降级（432–470）：handler 级测试用空账号列表，`runPool` / 自请求 / 降级路径未被覆盖（`runPool` 函数本身有独立单测，但未与 `handleRun` 串起来）
- `/api/logout` 端点本身
- `isPublicHttpsUrl` 的 IPv6 / 169.254 / 十进制 IP / DNS rebinding
- 限流分支从未被执行（测试请求不带 `CF-Connecting-IP`，`checkLoginRate` 直接短路）

### 6.3 断言脆弱

- `tests/worker.test.mjs:134` `assert.equal(max <= 3, true)` 只证“不超过 3”，串行执行（max=1）同样通过。
- `tests/worker.test.mjs:332-335` 把 `1.107.1`/`0.4.8`/`2.33.5` 硬编码进断言，而 README §9 明确说这些值“客户端一升级就可能失效”、应改 `UPSTREAM_VERSIONS` —— 改版本号会连带把测试改红。

### 6.4 本轮补充

- 页面 JS 是模板字符串，**不在 ESLint 解析范围**；测试也没有 `new Function(PAGE_JS)` 语法断言。本次审查手动执行 `new Function(PAGE_JS)` 通过（84,927 字符），但这不是持续保障。
- 无覆盖率、无 CI、无 Miniflare/浏览器 E2E；`package.json` 只有 `lint`/`test` 两个脚本。
- 建议最小补充：
  1. `pageAssets().js` 语法断言；
  2. `/api/ping` + Cookie + `/api/session` + `/api/logout` 鉴权测试；
  3. `/api/notify` 合并语义测试（空字段保留旧值）；
  4. `guardAdmin` 限流/失败计数测试；
  5. 一个 Miniflare 冒烟测试，覆盖四平台 run-one 的降级路径；
  6. GitHub Actions 跑 `npm ci && npm test && npm run lint`。

---

## 七、已核实无问题（排除项）

- **通知配置脱敏正确**：`notifyConfigForUi` 只回 `'已配置'` + `*Set` 布尔；前端 `nvOpen` 把密钥框清空只用 placeholder，`nvPayload` 不会把掩码值回写；`/api/notify` POST 的 `pick` 回落逻辑对密钥类字段安全（但非密钥字段存在 A-13 的整包覆盖问题；目前**无法从 UI 清除**一个已配置的密钥，只能禁用渠道）。
- **`/qq/openid-helper.mjs` 公开服务安全**：脚本内无任何密钥，AppSecret 只从 `QQ_APP_SECRET` 或终端不回显输入读取，模板串内无 `${` 插值。
- **豆包 Cookie 无回显路径**：只进加密记录和上游 `cookie` 头，`publicAccount`/`fields` 不含 cookie，`parseCookie` 用 `k in pairs` 挡掉了 `__proto__` 之类的键。
- **`kvScope`**：前缀拼接、metadata 透传、游标分页、`kvRetry` 白名单重试都正确，无前缀逃逸。
- **时区与日期边界**：`bjDay` 与 `dayRange` 都是 UTC 算术 + 固定 +8h，无 DST 风险；`dayRange` 跨月/跨年正确；`buildStats` 按 `d.slice(0,7)` 归月，无月份长度假设。
- **加密设计**：HKDF + AES-GCM + 随机 salt/iv + AAD 绑定 KV key（v2），v1 兼容读取；`_masterKeyCache` / `_sessionKeyCache` 均有大小上限。
- **ECDSA 实现**：DER INTEGER 前导零与高位补 0、长度 <128 单字节、低 s 归一化、canonical 串构造均正确。
- **PKCE**：verifier 64 hex / S256 正确。
- **CSP**：全文件无 `eval`/`new Function`，`PAGE_HTML` 无任何内联 `on*=` 属性，133 个 id 全部唯一，`[hidden]{display:none!important}` 正确压过 `.nv-mask{display:flex}`。
- **无昂贵 CSS**：无 `backdrop-filter`、无 `filter:drop-shadow`、无 `will-change`；`filter` 仅 4 处 `brightness()`。
- **无监听器泄漏**：所有 render 内的绑定都用 `.onclick=` 覆盖，`bindSort` 的 `addEventListener` 绑在每次重建的 `th` 上；列表没有周期性轮询重绘。
- **`esc()` 不转义 `'` 不可利用**：所有属性插值均用双引号；但 `fmt()` 对 WB `streak/total` 的裸拼接是例外（P2-3）。
- **CSV 导出**只含日期与数字，无公式注入面。
- **选择器注入**：`querySelector('[data-one="' + id + '"]')` 中的 id 为 base64url 或 UUID，不会抛 `SyntaxError`。
- **`collectTasks` 递归**有 `depth > 8` 上界，不存在无限递归。
- **通知失败不影响签到**：`notifyRun` 每个渠道自带 `.then(ok, err)`，`Promise.all` 不会 reject；`runAll` 外层还有 try/catch。
- **平台模块域名固定**：`regionOf()` 白名单固定域名；唯一进入 fetch 的用户可控值是 `?version=`（进 header）和 `campaignId`（已 `encodeURIComponent`）；Trae 的 `host` 是例外（P2-1）。

**复核修正**：
- `safeEqual` 不是“前 1024 字节相同即判等”，而是“任一输入 >1024 即返回 false”；这是一个配置限制，不是绕过。
- `isPublicHttpsUrl` 的 `[::1]` 判断有效，死的是 `fc/fd/fe80` 正则。
- 统计排行没有余额列；`balance` 字段当前未被渲染。

---

## 八、⚠️ 需真实上游/生产环境确认的项

1. **Qoder claim 响应是否用 `data` 包一层**（3118）。**已做兼容**：claim 同时接受顶层与 `{data:{...}}` 两种形状，`CLAIMED/BLOCKED/ALREADY_CLAIMED` 都能正确判定；仍建议用真实账号留一份响应样本复核。
2. **国际版营销行的 `claimStatus` 实际取值**是否落入 `isClaimable` 的 5 个枚举。**已做兜底**：未知枚举只在 `CLAIM_BENEFIT/DAILY_CHECKIN/SIGN_IN` 上尝试，营销卡永不领取；真实枚举值仍需样本确认。
3. **WB cn/intl 的 access token `sub`/`uid` 是否会相同**（2094）。**已修复**：重复扫码去重同时比较 region，即使 uid/refreshToken 相同也不会互相覆盖。
4. **Trae 是否存在无 `code` 字段的 401 响应**。**已修复**：HTTP 401/403 与业务 code 任一命中都会刷新令牌重试，不再漏判。
5. **Trae 服务端日界是否按北京时间**（1124）。**仍未验证**：需要真实账号在北京时间 02:00 手动签一次，比对 `checked_in` 与 `bjDay()`；代码侧暂不做猜测。
6. **workerd 下 `new Request(r, {headers})` 后 `r.clone()` 的行为**。**已修复**：网关先 clone 解析 id，再构造转发 Request；新增“同一账号并发 run-one 只执行一次”集成断言。
7. **QQ 网关 op 10 `heartbeat_interval` 的实际值**。**已缓解**：helper 改为读取网关下发值（夹在 5~60 秒），不再写死 40 秒；真实网关断线/重连仍需线上验证。

---

## 九、建议修复顺序

### 第一批（安全与数据丢失，建议立即）

1. `/api/logout` 加 `guardAdmin`；前端 401 时不再自动调用服务端登出（P1-1）。
2. `guardAdmin` 区分密码错误与会话缺失，只对 `POST /api/ping` 的非空密码失败计数；阻断跨站图片锁定向量（P1-2）。
3. Qoder/Trae/WB 的令牌轮换写盘失败路径改为“写盘成功后再赋值 / 写盘失败重试”，冲突比较用 `rtBefore`（P1-3）。
4. `signinOne` 返回实际使用的账号对象，或调用方在 `trackFailStreak` 前重读（P1-4）。

### 第二批（并发与可靠性）

5. 账号记录写盘前重读 + 按 `refreshToken` 做 compare-and-set；把 `/api/info`、`/api/inspect` 纳入同一把账号锁；锁 TTL 提到最坏耗时之上（P2-25/26）。
6. 修 `request.clone()` 的锁失效（P2-24）；若 workerd 同样行为，改为先 clone/解析再构造转发 Request。
7. Trae `host` 白名单化；`isPublicHttpsUrl` 剥方括号 + `redirect:'manual'`；WB `streak`/`total` 数值归一化 + 前端 `esc()`（P2-1/2/3）。
8. Trae 5xx 与 9074 拆分支；`claim` 单独 try 不落 `token_dead`（P2-10/11）。
9. 豆包 claim 关重试、`inactive`/`wait` 回写状态、回查窗口加长（P2-12/13/14）。
10. 通知配置改为 PATCH 语义；前端配置加载完成前禁用保存/测试（A-13）。
11. 删除账号加 tombstone/锁，避免复活（A-9）。
12. Trae 登录窗口预开；`SELF_ORIGIN` 在 `/api/ping` 成功时记录（A-14/A-10）。

### 第三批（状态一致性与错误体验）

13. 豆包 `burnGuard` 保存真实 `noClaimState/noClaimMsg`；重新登录/扫码/更新 Cookie 后重置 `lastState/lastMsg/failStreak/cooldownUntil`（C-1/C-2）。
14. 顶部“全部签到”增加豆包 `autoClaim` 确认；`runAll` 汇总顶层错误与 `notifyError`，单平台 toast 补 `pending/cooldown/already`（C-3/C-4）。
15. `sessionFloor` 读失败改 fail-closed 或告警；通知按渠道截断；`regionOf` 用 `Object.hasOwn` + region 白名单（C-5~C-7）。
16. Qoder `blocked` 加冷却；Trae/Qoder `handleInfo` 加重读重试；Qoder 404 判过期；邮件 `from/to` 校验（C-8~C-11）。

### 第四批（UI 与工程）

17. `#uiModal` z-index 递增或 `appendChild` 到 body 末尾；`logout()` 关所有 `.nv-mask`；`runAll` 失败汇总到顶栏（P2-30/31/32）。
18. 补 `wrangler.toml` + `.dev.vars.example` + `dev`/`deploy` 脚本；README 补 19 个通知环境变量、修正“明文回显”图注与路由表（P2-37~42）。
19. 补安全关键路径测试（Cookie 鉴权、run-one 锁、`/api/logout`、限流、`requireCron`）；`verifySession` 加 base64 规范化断言消除 flake。
20. `PAGE_JS` 语法测试 + 浏览器 E2E + CI；更新旧截图并脱敏。

---

## 十、验证边界声明

本次审查基于代码走查 + Node 运行时实测复现 + 页面 JS 语法冒烟。

> 以下是初次审查时的验证边界，保留用于说明当时的证据强度；修复后的单元/集成测试、真实视口浏览器回归与截图见第十二节。

- ❌ **未在真实浏览器中操作 UI** —— 前端结论来自代码走查。
- ❌ **未连接任何真实上游平台接口** —— 标记为 ⚠️ 的项需真实数据确认。
- ❌ **未在 Cloudflare 生产环境验证** `new Request()` 的 body 代理行为（P2-24）与 workerd 的 KV 一致性表现。
- ❌ **未做真实邮件/QQ/Bark 发送测试**。

### 本次实测复现（✅）清单

| 结论 | 复现方式 |
|---|---|
| `worker.js` 8,645 行 / 361,105 字符 | `node -e "fs.readFileSync(...).split(/\r?\n/).length"` |
| `npm test` 偶发失败 | 连续 20 次：19 次全绿、1 次失败；失败率约 5% |
| 会话签名末字符篡改约 5%~6.25% 概率仍验签通过 | 2000 次随机签名统计，实测约 5.45%，理论 6.25% |
| `new Request(r, {headers})` 后 `r.clone()` 抛 `unusable` | Node/undici 最小复现 |
| `"… +08:00"` 格式 `new Date()` 返回 `Invalid Date` | Node 最小复现 |
| `isPublicHttpsUrl` 放行 `[fc00::1]` `[fd00::1]` `[fe80::1]` `[::ffff:a9fe:a9fe]`，拦截 `[::1]` | Node 最小复现 |
| `safeEqual` 对 >1024 字节的相同字符串返回 `false` | Node 最小复现 |
| `node --check worker.js` 通过 | 实跑，exit 0 |
| 内嵌 `ICON_180_B64` 完整 | 27 段拼接，base64 26,156 字符，解码 19,616 字节，PNG 签名 + IHDR 180×180 + IEND 完整 |
| `isPublicHttpsUrl` 放行 `localhost.` / `127.0.0.1.nip.io` / `metadata.google.internal` / `[::ffff:127.0.0.1]` | Node 最小复现 |
| `regionOf('__proto__')` 返回 `Object.prototype`，`region.key` 为 undefined | Node 最小复现（用同构 REGIONS/regionOf 复刻） |
| HTML 133 个 id 全部唯一、0 个内联 `on*=` 属性 | `pageAssets().html` 正则扫描 |
| `PAGE_JS` 语法通过，84,927 字符 | `new Function(pageAssets().js)` |
| `.workbuddy-ai/memory/2026-12-02.md` 已被 git 跟踪 | `git ls-files` |
| `npx eslint worker.js tests` 0 error / 0 warning | 实跑 |
| 页面 JS 语法通过 | `new Function(pageAssets().js)`，84,927 字符 |

### 参考

- Node.js Global Objects — `WebSocket` 版本历史：v21.0.0 / v20.10.0 加入，v22.0.0 默认启用，v22.4.0 稳定。  
  https://nodejs.org/api/globals.html
- Node.js v22 Release Announcement（WebSocket 默认启用）：  
  https://nodejs.org/en/blog/announcements/v22-release-announce
- Node.js v21 Release Announcement（`--experimental-websocket`）：  
  https://nodejs.org/en/blog/announcements/v21-release-announce/

---

## 十二、修复落地状态（2026-12-10）

### 12.1 已修复并有测试/实测证据

| 范围 | 状态 | 证据 |
|---|---|---|
| **P1-1** `/api/logout` 无鉴权 | ✅ 已修复 | 必须有效会话；401 时前端不再自动调用服务端登出；集成测试 `auth.test.mjs` |
| **P1-2** 未鉴权请求累计登录失败 | ✅ 已修复 | 只统计 `POST /api/ping` 的非空密码失败；GET/会话失败不计入；集成测试覆盖 GET 5 次后仍可登录 |
| **P1-3** 令牌轮换写盘失败 | ✅ 已修复 | Trae/Qoder 用 `rtBefore` 比较并发冲突；WB 保留二次写；账号锁；单账号/批量/Cron 共用 `runSigninLocked` |
| **P1-4** 递归重试旧快照覆盖 | ✅ 已修复 | `trackFailStreak` 重读最新账号，只合并 `failStreak`；删除后 tombstone 拒绝复活 |
| **P2-1** Trae `host` SSRF | ✅ 已修复 | 只接受 `127.0.0.1:17388` 回调；固定官方兑换 host；拒绝 URL `refreshToken`；测试 `security.test.mjs` |
| **P2-2** `isPublicHttpsUrl` IPv6/绕过域名 | ✅ 已修复 | 覆盖 IPv6 ULA/链路本地、IPv4-mapped、`localhost.`、`nip.io`、`metadata.google.internal`；单元测试 |
| **P2-3** 上游字符串 HTML 注入 | ✅ 已修复 | WB `streak/total`、Trae `points` 数值归一化；`fmt`/连签/本次到账全部转义 |
| **P2-5** `safeEqual` 超长 secret | ✅ 已修复 | 完整长度固定时间比较；单元测试 1100 字节 |
| **P2-6** 畸形 Cookie 500 | ✅ 已修复 | `cookieValue` try/catch；测试返回 401 |
| **P2-7** `/cron` query 口令/任意方法 | ✅ 已修复 | 只接受 `POST` + `X-Cron-Secret`；测试 |
| **P2-8** Content-Length 绕过 | ✅ 已修复 | `readBody` 按实际 UTF-8 字节限制 1MB |
| **P2-9** Qoder 营销卡假成功 | ✅ 已修复 | `VIEW_DETAILS/MARKETING` 不作为签到目标；claim 必须明确 `CLAIMED/SUCCESS`；测试 |
| **P2-10** Trae 刷新后 claim 网络误判 | ✅ 已修复 | 仅鉴权类错误标 `token_dead`；网络/5xx 保留可重试错误 |
| **P2-11** Trae 5xx 当 9074 冷却 55 分钟 | ✅ 已修复 | 5xx 单独记 `error` + 10 分钟；仅 9074/429 长冷却；测试改为 `error` |
| **P2-12** 豆包 inactive/wait 不落盘 | ✅ 已修复 | 状态与消息写回账号；测试列表 |
| **P2-13** 豆包 claim 自动重试 | ✅ 已修复 | claim 使用 `retries: 0` |
| **P2-14** 豆包确认窗口过短 | ✅ 已修复 | 3 次 ×1s，并用确认结果更新连续天数 |
| **P2-16** 豆包 add `Promise.all` 坏记录 | ✅ 已修复 | 逐条 `.catch(() => null)` |
| **P2-17** 豆包重复添加不重新探测 | ✅ 已修复 | 重复分支更新 Cookie 后 probe 并回写状态 |
| **P2-18** 撞锁 skipped 计入成功 | ✅ 已修复 | 网关与账号锁统一返回 `busy`，统计归入待处理 |
| **P2-21** 通知摘要漏 avail | ✅ 已修复 | suffix 条件与总体行都输出“可领取”；单元测试 |
| **P2-23** `actionRank` 大小写 | ✅ 已修复 | 统一 lowercase 匹配 |
| **P2-25/26** 账号 RMW / info 轮换竞态 | ✅ 已修复 | 账号级锁 + 锁内重读；Trae/WB/Qoder inspect 全部纳入 |
| **P2-27** 自请求 30s 超时 | ✅ 已修复 | 提升到 60s，并保留降级 |
| **P2-29** `handleInfo` 坏记录 500 | ✅ 已修复 | 四个平台均返回 400/404 友好错误 |
| **P2-30** `#uiModal` 被设备身份弹窗遮住 | ✅ 已修复 | `z-index:70`；焦点/遮罩关闭/监听清理 |
| **P2-31** logout 不关弹窗 | ✅ 已修复 | 关闭全部 `.nv-mask` 并重置标签 |
| **P2-32** runAll 失败隐藏在面板 | ✅ 已修复 | toast 汇总失败数/通知失败，面板保留明细 |
| **P2-33** 打开详情静默勾选渠道 | ✅ 已修复 | 只打开弹窗，不修改开关 |
| **P2-34/35** 统计图例/右键菜单键盘 | ✅ 已修复 | `tabindex`/Enter/Space、Esc、焦点转移 |
| **P2-36** `renderWb` 客户端时钟 | ✅ 已修复 | 删除前端重算，完全信任服务端字段 |
| **P2-37~42** 文档/部署/忽略项 | ✅ 已修复 | README 更新、wrangler.jsonc、.dev.vars.example、.gitignore、路由表、19 个通知变量 |
| **A-1** INTERNAL_SECRET 全权限 | ✅ 已修复 | 只允许 `/<platform>/api/run-one`；测试 list/stats 401 |
| **A-4** 反向标签页劫持 | ✅ 已修复 | Trae/WB/Qoder 窗口 `opener=null` |
| **A-5** 会话密钥空回退 | ✅ 已修复 | 无任何密钥时显式抛错，verify 返回 false |
| **A-6** Qoder 非 JSON 200 | ✅ 已修复 | `qoderFetch` 解析失败返回 `json:null`；claim 不再假成功 |
| **A-7** Trae 网络错误 token_dead | ✅ 已修复 | `isAuthRefreshError` 分类 |
| **A-8** WB 无 429 冷却 | ✅ 已修复 | `doCheckin` 返回 rate，30 分钟冷却；测试 |
| **A-9** 删除后复活 | ✅ 已修复 | tombstone + `putAccount` 检查；并发测试 |
| **A-10** SELF_ORIGIN 不学习 | ✅ 已修复 | `/api/ping`、`/api/session` 成功后写入 |
| **A-13** 通知整包覆盖 | ✅ 已修复 | 非密钥字段 fallback + enabled 保留；部分保存测试 |
| **A-14** Trae 异步弹窗被拦截 | ✅ 已修复 | 同步预开 `about:blank` 再导航 |
| **A-15** Qoder 跨天旧提示 | ✅ 已修复 | `msgQoder` 增加 `ranToday` 判断 |
| **A-16** 统计筛选/竞态 | ✅ 已修复 | KPI 跟随筛选；`statsSeq` 丢弃过期响应 |
| **A-17** 详情测试所有渠道 | ✅ 已修复 | `/api/notify/test?channel=` 只测指定渠道；测试 |
| **A-18** logout 标签未重置 | ✅ 已修复 | 重置 tab/panel/aria |
| **A-19** WB UA 未集中 | ✅ 已修复 | 改用 `UPSTREAM_VERSIONS.wb.ua` |
| **A-20** 前端 JS 不可测 | ✅ 已修复（部分） | 新增 `new Function(PAGE_JS)`、id 唯一、无内联事件测试；仍需独立构建才能进 ESLint |
| **A-22** BUILD 手工滞后 | ✅ 已更新 | `2026-12-10a` |
| **A-23** Qoder 轮询版本硬编码 | ✅ 已修复 | 纳入 `UPSTREAM_VERSIONS.qoder.poll` |
| **C-1** burnGuard 原因折叠 | ✅ 已修复 | 保存 `noClaimState/noClaimMsg`；测试 |
| **C-2** 重新登录不重置状态 | ✅ 已修复 | Trae/WB/Qoder 更新时置 `new`，清 failStreak/cooldown |
| **C-3** runAll 绕过豆包确认 | ✅ 已修复 | 有 autoClaim 账号时先确认 |
| **C-4** 运行摘要不完整 | ✅ 已修复 | 顶层失败/通知失败/单平台 toast 补齐 |
| **C-5** sessionFloor fail-open | ✅ 已修复 | KV 读失败返回 `Date.now()`，不缓存失败值 |
| **C-6** 通知不截断 | ✅ 已修复 | Telegram/QQ/Bark/邮件分别截断；单元测试 |
| **C-7** regionOf 原型对象 | ✅ 已修复 | `Object.hasOwn` + 手动 region 白名单；测试 |
| **C-8** Qoder BLOCKED 无冷却 | ✅ 已修复 | 6 小时冷却 |
| **C-10** Qoder 404 无限 pending | ✅ 已修复 | 20 次 404 后判过期 |
| **C-11** 邮件地址未校验 | ✅ 已修复 | 严格单地址校验；测试 |
| **C-12** 豆包 Cookie 不写 lastRun | ✅ 已修复 | 更新 Cookie 时写 `lastRun` |
| **C-13** 豆包 clientVersion 死功能 | ✅ 已修复 | `perAccountOverride:false`，不再宣称可覆盖 |
| **C-14** Qoder 机器身份地区不校验 | ✅ 已修复 | 账号路径拒绝地区不一致 |
| **C-15** 豆包 inspect 只有日期 | ✅ 已修复 | 返回完整时间 |
| **C-16** probe 结构不识别误报无任务 | ✅ 已修复 | 区分 campaign 结构与无任务 |
| **C-17** Qoder userId 为空不去重 | ✅ 已修复 | accessToken `sub/uid` 兜底 |
| **P3** cookie 解析、CSP `object-src`、COOP/CORP、静态 ETag 缓存、登录 Enter 防重复、Trae 窗口关闭、统计键盘/空数据计数、右键菜单 Esc/焦点、Qoder 轮询版本、BUILD 等 | ✅ 已修复 | 对应代码与测试 |

### 12.2 仍需真实上游/架构级确认（代码侧能做的已做完）

| 项 | 状态 | 说明 |
|---|---|---|
| **P2-19** 豆包非 checked 结果 points=0 | 🟡 设计取舍 | 与“已签但无新增到账记 0”口径一致，不改成估算值 |
| **Trae 日界** 服务端是否按北京时间 | ⚠️ 未验证 | 需真实账号在北京时间 02:00 手动签到一次；本地无法伪造服务端日界 |
| **P3** stats 整月 JSON 写放大 | 🟢 已评估保留 | 读统计仍保持每月每平台 1 个键；为避免读取放大十几倍，不做按日分片；锁冲突已用 delta 兜底 |
| **P3** QQ helper 真实网关断线/重连 | ⚠️ 未验证 | 心跳已读取 `heartbeat_interval`；真实 QQ 网关的断线重连仍需线上跑一次 |
| **端到端** 真实四平台账号签到 | ⚠️ 未验证 | 需要真实 Trae/WorkBuddy/Qoder/豆包账号，本地只有 mock 上游 |
| **端到端** 真实通知渠道发送 | ⚠️ 未验证 | 需要真实 Telegram/QQ/Bark/邮件凭据；代码路径已由 outbound mock 覆盖 |
| **端到端** Cloudflare 生产 KV 一致性/子请求配额/墙钟 | ⚠️ 未验证 | Miniflare 无法模拟生产边缘；已加运行预算与 delta 兜底，仍需部署验证 |

### 12.3 第二轮追加完成（2026-12-10）

| 项 | 状态 | 落地方式 |
|---|---|---|
| Qoder claim `data` 包裹 | ✅ 已修复 | claim 同时识别顶层与 `{data:{...}}`，成功/已领/BLOCKED 均正确；新增包装成功、包装 BLOCKED 用例 |
| Qoder 国际版未知 `claimStatus` | ✅ 已兜底 | `isClaimableRow`：营销卡永不领取；未知枚举仅在权益类动作上尝试；新增权益/营销两条用例 |
| WB 国内/国际互相覆盖 | ✅ 已修复 | 去重同时比较 region；新增同 uid/refreshToken 双地区用例 |
| Trae 无业务 code 的 401 | ✅ 已修复 | HTTP 401/403 也触发刷新重试；新增无 code 401 用例 |
| C-9 账户信息并发令牌 | ✅ 已修复 | Trae/WB/Qoder 刷新失败时重读，只有令牌变化才采用；新增 Trae 并发写入用例 |
| P2-4 inspect 回显 raw | ✅ 已修复 | `sanitizeInspect` 去敏感键、截断字符串/数组/层级；新增 Qoder 裁剪断言 |
| P2-20 余额/积分混用 | ✅ 已修复 | 豆包信息弹窗改为「累计领取」+ 可选「活动余额」 |
| P2-22 统计吞异常 | ✅ 已修复 | 保留空对象兜底，同时输出 `[stats]` 告警日志 |
| P2-28 无整体时间预算 | ✅ 已修复 | `RUN_BUDGET_MS`（默认 240s，5s~840s）；到点返回 `busy`，不计失败、不写统计 |
| A-2 自请求外传内部口令 | ✅ 已修复 | 改为 60 秒 HMAC 令牌，绑定方法+路径；明文 INTERNAL_SECRET 直接 401 |
| A-3 登录限流跨边缘 | ✅ 已修复 | 可选 `LOGIN_LIMITER` Rate Limiting 绑定，默认 10 次/60 秒；未配置自动退回 KV |
| A-11 recordStats 并发丢统计 | ✅ 已修复 | 抢锁失败写按天 delta（8 天 TTL），统计读取时合并；新增 delta 用例 |
| `__Host-` Cookie | ✅ 已修复 | HTTPS 用 `__Host-sid`，本地 http 降级 `sid`；旧会话升级后需重新登录 |
| 统计 CSV 不跟随筛选 | ✅ 已修复 | 列与文件名按图例筛选生成，全隐藏时回退全量 |
| P2-24 workerd clone / run-one 锁 | ✅ 已验证 | 先 clone 解析 id 再构造 Request；新增同账号并发 run-one 只执行一次断言 |
| P2-39 无 CI | ✅ 已修复 | `.github/workflows/test.yml`，Node 22/24 跑 check/lint/test |
| A-20 页面 JS 不可 lint | ✅ 已修复 | `scripts/lint-page.mjs` 落盘后独立 ESLint，拦截重复声明/const 重赋值/重复键 |
| A-21 旧截图未重拍 | ✅ 已修复 | 用 Miniflare 演示数据重拍 4 张截图，通知弹窗显示占位/掩码，README 图注同步 |
| QQ helper 心跳 | ✅ 已改进 | 读取网关 `heartbeat_interval`（5~60 秒），不再写死 40 秒；真实网关断线仍未线上验证 |
| **部署报 Too many subrequests** | ✅ 已修复 | 批量改为每 6 个账号一片的 `/api/run-batch` 自请求，父调用每片只花 1 个子请求；自请求签名在未配 `INTERNAL_SECRET` 时回退 `SESSION_SECRET`/`ADMIN_TOKEN`；本地兜底最多跑一个分片，其余标记 `busy` 留到下一轮 |
| **WorkBuddy 连签/本期显示“-”** | ✅ 已修复 | 签到后状态回查失败时保留账号原有 `streak/total`，不再用 `null` 覆盖；新增回归用例 |
| **窄桌面表格压住右侧卡片** | ✅ 已修复 | `.card{min-width:0}` + `.list{overflow-x:auto}`；≤1400px 操作按钮换行，表格不再溢出到登录卡片下方 |
| **手动签到要点两次才变灰** | ✅ 已修复 | 单账号结果先本地回写 `signedToday/lastState/lastCredit` 并立即重绘；`recentSign` 记住 10 分钟，KV 列表最终一致返回旧数据时自动补回「已签」，不再需要第二次点击 |
| **Trae「本次」全为“—”、余额口径错误** | ✅ 已修复 | 按真实接口契约拆分：`本次 = status.credits + status.extra_credits`（每日奖励额度），`余额 = usage_summary.total_amount - consumed_amount`（`pay/ide_user_ent_usage`，失败回退 entitlement 包求和）；`claim` 成功响应只有 `code/message`，不再读不存在的 `data.points`。老记录（`lastOkDate=今天`、`lastCredit` 为空）在跳过分支补查一次并落盘，余额按 `balanceAt` 每 6 小时校准；页面加载时对这类记录自动补查一次（只读 status/余额，不会重复 claim） |
| stats 整月 JSON 写放大 | 🟢 设计保留 | 月键聚合保证统计读取不放大；锁冲突已用 delta 兜底，分片留作大规模账号的后续优化 |

### 12.4 其他模块同类问题复查（2026-12-10）

按 Trae「本次/余额」同一口径复查 WorkBuddy / Qoder / 豆包 / 共用前端，确认并修复：

| 模块 | 同类问题 | 状态 | 落地方式 |
|---|---|---|---|
| WorkBuddy | `daily-checkin` 没回 `data.credit` 时被 `Number(...) || 0` 记成「+0 积分」 | ✅ 已修复 | 缺失解析为 `null`，提示「签到成功（上游未返回到账金额）」；`lastCredit` 不被 0 覆盖；`/wb/api/info` 补返 `streak/total` |
| Qoder | claim 与活动行都没给额度时记「领取成功 +0 credits」 | ✅ 已修复 | 缺失解析为 `null`，累计领取不增加；`/qoder/api/inspect` 新增 `checkedToday`（与签到同口径，营销卡不算） |
| 豆包 | 活动/回执都没有 `reward_amount` 时按「+0 额度」 | ✅ 已修复 | `collectTasks` 与 claim 都区分「缺失」与「0」；未开自动领取时弹窗显示「待领额度」而非「本次到账」 |
| 共用 UI | 账户信息弹窗把 Qoder 累计领取 / WB 本期累计写成「余额/积分」 | ✅ 已修复 | 按平台拆标签：Trae 余额、WB 本期累计、Qoder 累计领取、豆包 活动余额 + 累计领取 |
| 共用 UI | 运行结果把累计/本期写进 `a.credits`，列表与弹窗短暂错位 | ✅ 已修复 | `applyLiveNumbers` 只让 Trae 的 `credits` 进 `a.credits`；Qoder/豆包改用 `totalCredit` |
| 统计 | `recordStats` 第 3 列叫「余额」，但 WB/Qoder/豆包上报的是本期/累计 | ✅ 已修复 | 运行结果不再把累计当余额上报；该列现在只有 Trae 有值（统计页本来就没有渲染这一列） |
| 保留 | Trae `claim` 仍兼容读 `data.points` | 🟢 保留 | 仅作为旧版本 fallback，优先用 `status.reward` |
| 保留 | 豆包 `available` 会把待领额度写进 `lastCredit` | 🟢 保留 | UI 已按「待领额度」标注，不当作已到账 |

### 12.5 列表列与信息弹窗补全（2026-12-10）

| 项 | 状态 | 落地方式 |
|---|---|---|
| 列表统一展示「本次 / 累计 / 余额」 | ✅ 已完成 | Trae 增加累计；WB 把「本期」改名为累计并补本次/余额；Qoder/豆包补余额列；没有余额接口的平台在余额列显示「无接口」并带 title 说明 |
| 行内「查余额」按钮 | ✅ 已完成 | 每个账号的操作列新增按钮，只读调用 `/<platform>/api/info` 或 `inspect`，刷新余额/累计/连签后重绘该平台列表；Trae 余额、WB 累计/连签、豆包活动余额会写回记录，刷新页面仍是新值；WB/Qoder 没有余额接口，按钮文案改为「刷新」并在 toast 里说明 |
| 按钮图标未约束导致错位 | ✅ 已修复 | `data-bal` 的 SVG 没有尺寸规则，默认 300×150 会把按钮撑歪；补齐 `[data-bal] svg{13px}` 与配色，≤1400px 改为 flex 换行保证同一行顶部对齐 |
| 本次一直显示「—」 | ✅ 已修复 | 根因是旧版本 metadata 没有 `lastCredit` 而列表优先用 metadata；新增 `META_VER`，版本不一致时退回解密，不再少显示字段 |
| WB 活动若带余额字段 | ✅ 已支持 | `liveBalance()` 识别 `credits/balance/credit_balance/...`，有则写回并显示在余额列；没有就保持「无接口」，绝不拿累计冒充 |
| 信息弹窗大量「-」 | ✅ 已完成 | 状态码中文化、说明为空时用状态说明兜底、连签天数在没有平台连签字段时从 `stat:YYYY-MM` 统计键计算（Trae/Qoder/豆包），WB 补回「本次到账」并把「本期累计」改为「累计」 |
| 表头排序三态图标 | ✅ 已完成 | 升序只显示向上箭头、降序只显示向下箭头、还原显示双箭头；点击顺序仍是 升序 → 降序 → 还原，排序后重新渲染会恢复上次状态 |
| 连签来源 | ✅ 已完成 | `makePlatformKit` 新增 `statStreaks()`，读当前及前两个月的统计键，按 `checked/already/skipped` 计算连续天数，失败不影响列表 |
| **Trae「本次」把会员额度当成免费到账** | ✅ 已修复 | 根因：`status.credits + extra_credits`（150+50=200）是活动展示值，实测不随套餐变化，免费号实际只到账 100。改为**签到前后余额差额**（`ide_user_ent_usage`）计算实际到账，差额异常时不猜数字、显示「待核对」 |
| **区分会员/免费** | ✅ 已支持 | 按最近一次实际到账推断：≥200 记 `plan=member`，100/150 记 `plan=free`，列表账号名后显示「会员 / 免费」小标（title 注明是推断）；信息弹窗同步显示「账户类型」 |
| **旧版本推算的 200 作废** | ✅ 已修复 | 记录新增 `creditSource`（`balance`/`claim`/`unknown`）；没有凭证的旧值在列表显示「待核对」，页面打开时自动触发一次迁移（回退 `lastCredit`，并从 `totalCredit` 扣掉多加的那笔），不再继续显示错数 |

### 12.6 失败通知与自动重试（2026-12-10）

| 项 | 状态 | 说明 |
|---|---|---|
| 手动签到失败不发 Bark/邮件 | ✅ 已修复 | 根因：只有 `/api/run-all` 和 Cron 会调 `notifyRun`；单平台「立即签到」、单账号「签到/重签」走的是 `/api/<platform>/api/run|run-one`，旧代码注释明确写着“不再额外推送通知” |
| 推送入口补齐 | ✅ 已修复 | 外壳代理层对 `POST /<platform>/api/run` 和 `/api/run-one` 的响应做失败检测（`error / token_dead`），通过 `notifyManualFailure` 复用同一套渠道与汇总文本；`run-batch` 是内部分片，不重复推送 |
| 推送去重 | ✅ 已修复 | `markFreshFailures` 按「平台 + 账号 + 当天」记 KV 标记（3 天 TTL），同一账号同一天只推一次；`runAll` 与手动入口共用；平台级错误用 `__platform__` 键去重，避免 08:40 补跑轮次重复推送 |
| 自动重试（轮次） | ✅ 已增强 | `wrangler.jsonc` 增加 `40 0 * * *`（北京 08:40）补跑一轮：失败/待确认账号重试，已签账号跳过；Qoder 仍保留 10:20 单独一轮 |
| 自动重试（请求级） | 🟢 已有 | 四个平台上游请求遇网络错误/5xx 自动重试 1 次；鉴权类错误刷新令牌后重提 1 次；5xx 冷却 10 分钟、限流 55 分钟、待确认 12 分钟，由下一轮 cron 接手 |
| 防重复提交 | 🟢 已有 | 今日已签直接跳过、Qoder/Doubao claim 不盲重试、KV 账号锁串行化单账号写入、批量分片每片 6 个账号控制在子请求上限内 |

### 12.7 最终验证结果

- `npm run test:unit`：**29 passed / 0 failed**。
- `npm run test:integration`：**67 passed / 0 failed**（Miniflare 5 + workerd 真 KV + outbound mock；串行执行避免多 workerd 并发资源耗尽）。
- `npm run lint`：**0 error / 0 warning**，并包含页面 JS 独立 ESLint（100,130 字符通过）。
- `node --check worker.js`：通过。
- `wrangler deploy --dry-run`：配置解析通过，输出 413.24 KiB / gzip 115.39 KiB，识别 `KV` 与 `LOGIN_LIMITER` 绑定。
- `npm test` 全量约 100s 完成；新增用例覆盖 Qoder 包装响应/未知枚举、WB 跨地区与元数据保留、Trae 无 code 401、并发令牌、HMAC 自请求、7 账号分片、无 INTERNAL_SECRET 兜底、边缘限流、统计 delta、run-one 并发锁、Trae 真实积分契约（claim 无 points / status 为每日额度 / balance 取 usage_summary）、WB/Qoder/豆包「上游未返回到账额度」不记成 +0、Qoder inspect 已领判定、列表连签来自统计键、info 查询写回余额/连签、手动单账号/单平台/cron 失败均触发 Bark 且同账号当天只推一次、旧 metadata 缺 `lastCredit` 时解密补全、WB 活动带余额字段时写回。
- 真机浏览器验证（`http://127.0.0.1:8799`，Miniflare 预览 + 预置演示账号）：
  1. 登录、四平台列表、Tab 切换：PASS，控制台无错误。
  2. 统计页 KPI/图表/排行、通知弹窗掩码与 Esc 关闭：PASS，控制台无错误。
  3. 移动端真实 390×844 视口（Chrome CDP `Emulation.setDeviceMetricsOverride`，非 CSS 注入模拟）：
     `innerWidth=390`、`matchMedia('(max-width:640px)')=true`、`document.documentElement.scrollWidth=390`（无横向溢出）；
     4 行账号全部变为卡片（`tr` 计算样式 `display:block`、`border-radius:14px`、`tbody` 为 `grid`）；
     Tab 切到 Qoder 正常且仍无横向溢出；卡片「⋯」打开账号菜单、Esc 关闭；打开通知弹窗后点退出并确认，`nvModal`/`uiModal` 均关闭且回到登录页；登录后控制台无 error。
  4. 窄桌面 1280×800 与 1024×768：Qoder 列表与右侧登录卡 `overlapX=-18px`（1280 双栏）/ 单栏堆叠（1024），`#list-qoder` 宽度等于列宽、无溢出；操作按钮自动换行，不再压住列表或卡片。
  5. 截图已用演示数据重拍：控制台、Qoder 标签、Trae 扫码卡片、通知弹窗；页面不出现令牌或密钥明文。
  6. 手动签到真机验证：新账号「WB 待签」首次点击后 150ms 内按钮即 `disabled`、行状态变「已签 +100 积分」、连签/本期更新为 13 天/1300；等待列表刷新后仍保持 2/2，无需第二次点击。
  7. Trae「本次/余额」真机验证（Miniflare 预览 + mock 上游走真实契约：status `150+50`、claim 只回 `code/message`、balance `1100-800=300`）：
     - 老记录（今天已签、`lastCredit` 为空、余额残留旧值 449.29）：打开页面即自动补查，行显示「已签 / +200 / 300」，按钮保持灰色不再重复签到。
     - 新账号「Trae 待签」：点击签到后 150ms 内按钮变灰，状态「已签 +200 积分」，「本次 +200」「余额 300」，列表刷新后保持一致。
  8. 四平台账户信息弹窗字段口径真机验证（同一预览环境）：
     - Trae：「余额 300 / 本次到账 200」，不再出现「余额/积分」混称。
     - WorkBuddy：「本期累计 66 / 连签 5 天」；点「实时查询最新」后更新为「本期累计 1200 / 连签 12 天」，页脚显示已刷新时间。
     - Qoder：「累计领取 600 / 本次到账 100」，不再把累计写成余额。
     - 豆包（未开自动领取）：「累计领取 88 / 待领额度 20」，不再写成「本次到账」。
  9. 列表与弹窗二次验证（同一预览环境）：
     - 四个平台表头均出现「本次 / 累计 / 余额」；Trae 行显示 `+200 / 1200 / 449.29`。
     - 点 Trae 行「查余额」后余额变 `300`、toast「已更新 余额 300」；刷新页面后仍是 `300`（已写回记录），且「已签 / +200」状态不受影响。
     - WB 行 `连签 5 天 / +100 / 66 / —`，Qoder 行 `+100 / 600 / —`，豆包行 `+20 待领 / 88 / —`。
     - 表头排序三态：升序时 `.si-dn` 为 `display:none`、降序时 `.si-up` 为 `none`、还原时双箭头都在，行序在升序/降序之间正确翻转。
     - 信息弹窗：Trae「余额 300 / 本次 200 / 连签 7 天」、WB「本期累计 66 / 本次 100 / 连签 5 天」、Qoder「累计领取 600 / 连签 7 天」、豆包「累计领取 88 / 待领额度 20 / 连签 7 天」，说明与状态均为中文，不再出现孤立的「-」。
  10. 失败推送真机验证（Miniflare 预览 + 页面上真实点击）：
     - 在页面保存 Bark 配置（只在失败时发），点击失败账号「签到」后 2 秒内收到 Bark：
       `⚠️ 签到完成 · 0/1 · 成功率 0%`，正文列出「Trae 失败号 刷新令牌失败…」。
     - 同一账号再点一次「签到」，Bark 命中数仍为 1（当天去重生效）。
     - 自动化用例同时覆盖：单账号失败、平台「立即签到」失败、`/cron` 失败三条路径。
  11. WorkBuddy 列表与按钮对齐真机验证（1024 视口，模拟旧 metadata）：
     - 旧 metadata 没有 `lastCredit`，列表退回解密后「本次」显示 `+100`，不再显示 `—`。
     - 余额列显示「无接口」而不是裸破折号；按钮文案为「刷新」。
     - 点击「刷新」后 `累计 66 → 1200`、`连签 5 → 12 天`，toast 为
       「WorkBuddy：已更新 累计 1200 / 连签 12 天（该平台没有余额接口）」。
     - 操作列按钮高度统一 32px、同一行 `top` 完全一致（400/400/400、437/437/437），SVG 不再把按钮撑歪。
     - 信息弹窗显示「累计 1200 / 本次到账 100 / 连签 12 天」，不再出现「本期累计」。
  12. Trae 到账金额与会员标识真机验证（1440 视口）：
     - mock 上游签到前余额 300、签到后 400；点击新账号「签到」后行显示「本次 +100 / 累计 100 / 余额 400」，
       账号名后出现「免费」小标（按实际到账推断），toast「+100 积分」。
     - 旧记录（`lastCredit=200` 且无 `creditSource`）显示「待核对」，页面打开时自动迁移：
       `lastCredit` 清空、累计从 1200 回退到 1000（扣掉多加的 200）、余额校准为 300。
- 未验证：真实 Trae/WorkBuddy/Qoder/豆包账号的签到兼容性、真实 Telegram/QQ/Bark/邮件发送、Cloudflare 生产 KV 最终一致性/子请求配额/15 分钟墙钟限制、Trae 服务端日界、QQ 真实网关断线重连。仍以报告第八节“需真实上游确认”为准。
