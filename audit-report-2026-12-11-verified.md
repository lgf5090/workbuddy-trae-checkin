# workbuddy-trae-checkin 代码审查报告（核实修订版）

> **核实日期**：2026-12-11
> **核实对象**：外部审查报告《workbuddy-trae-checkin 全面代码审查报告》（2026-12-11，BUILD `2026-12-10a`）
> **核实方式**：5 组并行静态代码走查，逐条对照 `worker.js`（11,662 行 / 538,210 字节）实际代码取行号与片段；另跑 `npm run lint`（通过）与 `npm test`（集成 96/96 通过）建立基线。
> **未执行**：真实上游联调、真实浏览器、Cloudflare 生产环境。凡涉及运行时行为者一律标注 🔍。
> **结论**：报告主体成立。90 条结论中 **70 条确认、13 条部分正确（数字/描述需修正）、2 条不成立、5 条需运行时确认**；另**新发现 43 条**报告未提及的问题。

---

## 0. 核实结果总览

| 判定 | 数量 | 说明 |
| --- | :---: | --- |
| ✅ 确认成立 | 70 | 机制与影响均与代码一致 |
| ⚠️ 部分正确 | 13 | 机制成立，但数字、位置或影响描述需要修正 |
| ❌ 不成立 | 2 | PERF-10（内嵌 base64 PNG）、TEST-02（通知失败去重已有测试） |
| 🔍 需运行时/浏览器确认 | 5 | RWD-03、LOGIC-03 时序、PERF-01 限流、PERF-05 CPU、SEC-03 内存 |

基线：`npm run lint` 通过；`npm test` 单元 57 + 集成 96 全通过（报告的 156 个用例计数准确）。

---

## 1. 逻辑正确性（LOGIC）

| ID | 判定 | 真实位置 | 核实结论 / 修正 |
| --- | :---: | --- | --- |
| LOGIC-01 🔴 | ✅ | `worker.js:6616`（读）、`6432`（`nvSeal` 写 `v:2`）、`6443`（`nvOpenDetailed` 已支持 v2） | **完全成立**。`parsed.v === 1` 判定使 v2 密文被当作明文信封，`cached.appId` 为 `undefined`，`6620` 的缓存返回永不命中，每次推送都打 `getAppAccessToken`。`tests/` 中 `qq_token` 零命中（确认）。 |
| LOGIC-02 🔴 | ✅ | `6112`（先标记）→ `6116`（后发送）；`6987` 写 `fail:` 键；`7027` 手动路径同样先标记 | **成立**。无任何回滚/补偿，`fail:` 键只写不删。**补充**：`6909` 的闸门是全局布尔 `sendFail = summary.anyBad && failuresFresh`，而标记是按账号的——只要有一个账号是新的，已推送过的账号会被重复推送；且 `notifyRun` 返回 `{skipped:true}`（无渠道配置）时标记仍被消耗。 |
| LOGIC-03 🔴 | ✅ | 客户端 `9818-9835`（WB）、`9881-9898`（Qoder）；服务端 `3276-3299`、`3792-3857` | **成立**，两个平台都有。服务端成功即 `delete('login:'+state)`，**非幂等**；`api()`（`7998`）对非 2xx 抛错，第二个在途 poll 的 reject 会覆盖成功提示。Qoder 的错误文案是「授权会话已过期，请重新点『添加账号』」（`3793`），非报告所写。重叠需上游 >2.5s（🔍 时序依赖）。 |
| LOGIC-04 🟠 | ✅ | `8220/8261`、`8281/8318`、`8338/8388`、`8594-8627`、`8653-8664` | **成立**。排序只重排已分页的 DOM；排序键取 `td.textContent`，状态列包含标签 + 提示 + 失败徽标（如「限流 3 分钟」）。 |
| LOGIC-05 🟠 | ✅ | `6027-6051`（尤其 `6040-6042`）、`1139`、`1158-1163` | **成立**。导入只 `KV.put` 密文，不写 metadata、不写 `idx:*`；对比 `putAccount:797-806` 会写两者。 |
| LOGIC-06 🟠 | ✅ | `11573` | **成立**，表达式与报告一字不差。`wrangler.jsonc` 的 cron 确为 `10 0 * * *` / `40 0 * * *` / `20 2 * * *`。 |
| LOGIC-07 🟠 | ✅ | `6357/6362/6372/6383`、`11443/11452/11460/11469` | **成立**。TG 默认 `false`，QQ/Bark/Email 默认 `true`；fix-plan 的 PERF-20 仍然有效。**补充**：`boolIn:11413` 只接受 `true`/`'true'`，传 `1` 会静默变 false。 |
| LOGIC-08 🟡 | ✅ | Trae `2452-2492`、WB `2982-3016`、Qoder `3869-3907`、豆包 `4990-5008` | **成立**，四处均无锁。**补充**：Qoder 的查重还要求 `uid || refreshToken`，两者皆无时会无条件新建。 |
| LOGIC-09 🟡 | ✅ | `9325-9343` | **成立**。`recentSign` 只在 `checked/already/skipped` 时写入，属「近期成功压过服务端」；且条目对列表中已消失的账号永不清理（泄漏）。 |
| LOGIC-10 🟡 | ✅ | `7874-7876`、`10258-10262`；服务端 `1194` 已返回 `today` | **成立**。前端 5 处 `today` 用法（`9305/9327/9361/10195/10258`）全部走客户端时钟，服务端 `today` 被忽略。 |
| LOGIC-11 🟡 | ✅ | `11184-11188` | **成立**。同步 `await runAll`，无 `waitUntil`；对比 `scheduled:11556` 有用。 |
| LOGIC-12a | ✅ | `1029-1037`、`1048-1072`、`967`、`983-1001`、`643` | **成立**。预算只在分片开始时检查。**补充（更严重）**：`runIdsLocally:983-1001` **完全没有**预算检查，兜底路径可无限超出 `runBudgetMs`。 |
| LOGIC-12b | ⚠️ | `595-607`、`626-628` | **部分正确**。metadata 陈旧属实，但签到路径在账号锁内重读并复查 `fresh.enabled === false`（`626`），刚停用的账号**不会**被签到。「60 秒」是 KV 文档口径，代码不可证（🔍）。 |
| LOGIC-12c | ✅ | `2029-2037`、守卫 `1846` | **成立**。无当日 pending 计数；12 分钟冷却后每轮都会重新 claim。 |
| LOGIC-12d | ✅ | `9384-9404`（调用点 `9418`）；副作用 `1113/1127`、`11535-11538` | **成立**。打开页面可触发真实签到、统计写入、`putAccount` 与（去重后的）失败通知。 |
| LOGIC-12e | ✅ | `886-891` | **成立**。当日到账取 `Math.max`，强制重签无法下调错误差额。 |

### 逻辑组新发现

1. `markFreshFailures:6972-7001` 把 `store.get` 失败当作「未推送」（`.catch(()=>null)`），KV 抖动会造成**重复推送**。
2. `markFreshFailures:6976` 平台列表硬编码 `['trae','wb','qoder','doubao']`，新增平台将永远不去重。
3. `importAllAccounts:6034-6047` 对 `accounts[platform]` **不做任何字段校验**，且 `6044` 删除 tombstone —— 重新导入会复活用户已删除的账号。
4. `mergeRecentSigns` / `applyRunResultLocal:9361` 用客户端时钟写 `lastOkDate`，与服务端 `bjDay()` 在午夜附近会不一致。

---

## 2. 安全（SEC）与可靠性（REL）

| ID | 判定 | 真实位置 | 核实结论 / 修正 |
| --- | :---: | --- | --- |
| SEC-01 🟠 | ✅ | `5427-5436`（`readBody`）、`5591`（SameSite）、入口 `11118-11552` | **成立**。全文件**零** `Origin` / `Sec-Fetch-Site` 读取。**修正**：只有 `/api/ping`（`11203`）在鉴权前读 body，其余模块 handler 均在 `requireAdmin` 之后。 |
| SEC-02 🟠 | ⚠️ | `5700-5748`、`5723-5732`、`11276`、`11294-11296` | **部分正确**。非原子「读→+1→写」确认（`5738-5744`）；按 IP + IPv6 /64 确认。**修正**：可选边缘限流器**确实存在**（`edgeLoginLimit:5723` 读 `env.LOGIN_LIMITER`，`wrangler.jsonc` 已声明 10 次/60 秒）；`/api/version` **不会**在未配置时告警；弱口令阈值确为 12。 |
| SEC-03 🟠 | ⚠️ | `5427-5436`、`11124-11127`、`11196-11199` | **部分正确**。`/api/ping` 的 64KB 前置 413 确已实现；但 chunked 绕过真实存在：`readBody` 用 `request.text()` 全量缓冲后再 `_enc.encode`（约 2 倍内存）才判 1MB。 |
| SEC-04 🟠 | ⚠️ | `5944`、`5946-5948`、`5981` | **部分正确**。常量确为 60000、口令 8-128。**修正**：100 万次上限不会在导入时报错，而是耗尽 CPU 后被 `11358` 兜成 400 —— 属 DoS 而非密钥强度问题。**且报告的「提到 10 万次」建议与平台冲突**（见 PERF 新发现 1）。 |
| SEC-05 🟡 | ⚠️ | `5517-5519`、`5598-5601`、`11273-11296` | **部分正确**。回退链确认（`INTERNAL_SECRET \|\| SESSION_SECRET \|\| ADMIN_TOKEN`；`SESSION_SECRET \|\| ADMIN_TOKEN \|\| MASTER_KEY`）。**修正**：`/api/version` 的 warnings 只检查长度，**没有**「密钥复用/回退」提示。 |
| SEC-06 🟡 | ✅ | `1326`、`11265` vs `11547-11550` | **成立**，但两处都在鉴权之后（`requireAdmin:1320`、`guardAdmin:11260`），属对已登录管理员的信息泄漏，风险低于报告描述。 |
| SEC-07 🟡 | ✅ | `6610-6621` | **成立**，明文 `{appId, token, exp}` 仍被接受。 |
| SEC-08 🟡 | ✅ | `2695`、`1368`、`2414` | **成立**，`login:latest` 是全局单键，最后启动的标签页覆盖前者。 |
| SEC-09 🟡 | ✅ | `5526-5534`、`5536-5549`、`964` | **成立**，签名串 `v1\|exp\|method\|path`，无 nonce、无 body 绑定。 |
| SEC-10 🟡 | ✅ | `11384-11388` | **成立**，无 SRI/哈希、无版本固定。 |
| SEC-11 🔵 | ✅ | `5488-5489` | **成立**，内联样式实为 **42** 处（报告写 41）。 |
| SEC-12 🔵 | ✅ | `11306/11324/11342/11366` | **成立**，仅 `guardAdmin`；rekey 要求 `{"confirm":"REKEY"}`，导出/导入无二次确认。 |
| REL-01 🟠 | ✅ | `237-262`、`614-618`、`668-676`、`1904-1909`、`1959-1964` | **成立**。`get`→`put` 无 CAS。轮换失败仅在「对方已写回 KV」时才重试，否则 `1911` 直接判 `token_dead`；同样模式见 `3122-3128`、`4100-4106`、`4245-4251`。 |
| REL-02 🟡 | ✅ | `1210-1211`、`789-793`、`1202` | **成立**。`handleRemove` 甚至不拿账号锁，与 `runSigninLocked` 直接竞态。 |
| REL-03 🟡 | ✅ | `896-924`、`7088-7114` | **成立**。`readStatDeltas` 对每个平台做无上限 `KV.list`（8 天 TTL）。 |
| REL-04 🟡 | ✅ | — | **成立**（有意不做，`fix-plan:133`）。 |
| REL-05 🔵 | ✅ | `121-157`、`11297-11301` | **成立**，仅 Qoder 支持 env 覆盖。 |

### 安全/可靠性组新发现

1. **未鉴权的登录锁死（DoS）**：`11200-11226` —— 任意来源 IP 连续 5 次错误口令即锁 10 分钟；同 NAT/CGNAT 下的管理员会被连坐。攻击者无需任何前置知识。
2. **chunked 内存放大未鉴权**：`/api/ping` 的 64KB 检查只看 header，chunked 请求直接进入缓冲 `request.text()`。这是当前**最可直接利用**的一条。
3. **`Content-Length` 非数字时预检查静默失效**：`11124`/`11196` 用 `Number()`，`NaN > N` 为 false。Cloudflare 通常会规范化，但该守卫不是 fail-closed。
4. **`readBody` 解析失败静默返回 `{}`**（`5433-5434`）：处理器会走默认分支而不是返回 400（例如 `handleEnable:1244`、`handleRemove:1203`）。
5. **全局会话吊销缓存陈旧 60 秒**：`sessionFloor:5624-5637` 模块级缓存，`/api/logout` 跨 POP 非即时（读失败时 fail-closed，这点是对的）。
6. **内部令牌可直接触发真实签到**：`11520` 允许 `X-Internal-Token` 访问 `/api/run-one`、`/api/run-batch`，叠加 SEC-09 的可重放性，截获 60 秒令牌即可触发真实上游签到。
7. **KV 锁 TTL 与 exp 不一致**：`251` 用 `max(60, ceil(ttl/1000)+30)`，45 秒的锁在 KV 里最多活 75 秒；释放路径 `257-260` 又是一次 read-then-delete 竞态。

---

## 3. 性能与平台配额（PERF）

| ID | 判定 | 真实位置 | 核实结论 / **重算数字** |
| --- | :---: | --- | --- |
| PERF-01 🟠 | ⚠️ | `237-262`、`614-641`、`1846/3088/4073/4837` | 锁在「已签跳过」之前获取 —— **成立**；键名恒为 `lock:acct:<id>` —— 成立；每次锁 = 2 读 + 2 写 —— 成立。**重算**：Trae/WB/豆包每天 2 轮、Qoder 3 轮；实际 **≈5 次写/账号/天（Qoder ≈7）**，固定开销 ≈57 次/天（`recordStats` 6 次×8 + `system:cron:last`×3）。**免费版 1,000 次/天大约在 150–190 个账号触顶**，报告的 80–100 偏低。**修正**：put→delete 之间无上游调用，429 的代价是 1 秒延迟；`withKvLock` 的 `finally` 吞掉异常，若重试仍失败，锁会存活 330 秒使账号报 `busy`。 |
| PERF-02 🟠 | ⚠️ | `1836-2085`、`1529-1561`、`201-206` | 请求序列确认（status→余额→claim→status→余额→可选二次余额 = 5-6，加刷新 1-3，5xx 重试 ×2）。**重算**：典型 6×6 = **36（未超 50）**；最坏 6×18 = **108**。报告的「36–60 超过 50」对典型情形不成立。**修正**：分片失败是**逐账号** try/catch（`983-1001`），`Too many subrequests` 只会让单个账号变 `error`，不会整片失败；`RUN_BATCH_SIZE` 已可 env 配置（上限 20）。 |
| PERF-03 🟠 | ✅ | `1131-1200`（`1144` 无上限 `allSettled`、`1159` 迁移上限 10） | **成立**。`importKey` 有缓存但 `deriveKey` 无（`412`），且会遍历 `MASTER_KEY_OLD` 候选（`460-466`）成倍放大。 |
| PERF-04 🟠 | ✅ | `2462`、`2989`、`3879`、`5000` | **成立**。**修正**：串行三处会在命中时 `break`，全表解密只发生在「确为新账号」这一最常见路径；豆包是 `Promise.all` 并发且无提前退出。 |
| PERF-05 🟡 | ⚠️ | `7116-7347`、`10848-10850` | **部分正确**。UI 只提供 7/30/90 天，90 天 ≈ **385 次 KV 操作**；180 天（仅 API 可达）≈ **756 次**。读取是并行的（`Promise.all` / `runPool(…,16)`），属操作数与 CPU 问题而非墙钟时间。 |
| PERF-06 🟡 | ⚠️ | `1243-1266` | **部分正确**。串行确认；每账号 = 8 次 KV 操作、3 次写、2 次 KDF。**重算**：100 账号 ≈ **800 次操作 / 300 次写 / 200 次 KDF**（报告的 600/100 低估）。 |
| PERF-07 🟡 | ⚠️ | `6027-6051` | **部分正确**。`rows.slice(0,2000)` × 4 平台，每行 put+delete = **2 次写**，理论上限 16,000 次写；但 `readBody` 1MB 上限 + base64 密文使实际约 250–350 账号（500–700 次写）。无分批/续传 —— 成立。**补充**：`6035` 的 2000 条截断是**静默**的，超出部分既不导入也不计入 `failed`。 |
| PERF-08 🟡 | ✅ | `789-809`（`792` 读 tombstone）；Trae `putAccount` 调用点 `1901/1914/1955/1969/1981/1989/2006/2014/2036/2075` | **成立**，一次签到实际 2-3 次。 |
| PERF-09 🟡 | ✅ | `9481-9497`、`9375-9376`、`9416-9417` | **成立**，`applyRunResultLocal` 后紧跟 `load()`，两次整表 `innerHTML` 重绘。 |
| PERF-10 🔵 | ❌ | — | **不成立**。`worker.js` 实为 538,210 字节（≈525 KB，非 480 KB），且**文件内没有任何 base64 图片**（`data:image` / `base64,` 零命中，最长行 1,025 字符）。冷启动解析 525 KB + 拼接 114 KB PAGE_JS 的结论仍然成立。 |

### 性能组新发现

1. **🔴 PBKDF2 6 万次在免费版 10ms CPU 下就可能触发 1102**（`5944`，用于 `encryptBackup:5964` / `decryptBackup:5957`）—— 备份导出/导入在免费版实际不可用。**这与 SEC-04「提到 10 万次」的建议直接冲突**。
2. **🔴 攻击者可控的 KDF 成本**：`decryptBackup:5980-5983` 接受请求体里的 `iterations`（上限 100 万），持 `ADMIN_TOKEN` 者可稳定打满 CPU。
3. **🔴 `exportAllAccounts:5998-6024` 在一次调用内串行解密全部账号**，同样的 1102 风险 + 无上限 KV 操作。
4. **🔴 真正的天花板是父调用的 50 子请求，不是分片的**：`runPlatform:5799-5811` 进程内调用，每个平台每分片 1 次 `selfRunBatch`；`runPool(平台,2)` × `runPool(分片,2)` = 4 并发，外加 `notifyRun` 最多 8 次。**约 42 个分片（≈60 账号/平台）后父调用耗尽预算**，剩余分片被静默标记 `busy`（`1058-1063`）。
5. **🟠 `listEnabledAccounts:595-608` 在每次 Cron 运行时串行解密所有 metadata 陈旧的账号** —— 与 PERF-03 同类问题，但发生在无人值守路径。
6. **🟠 `statStreaks:710-724` 每次 `handleList`（`1168`）都做 7 次 KV 读 + 3 个整月位图 `JSON.parse`**，每平台、每次打开页面。
7. **🟠 `recordStats` 锁重试（`898-902`）在竞争时纯 sleep 300+600+900 = 1.8 秒**，`recordStatOk:847-851` 再加 600ms。
8. **🟠 `backfillTraeRows:9384-9405` 每行触发一次 `run-one` + 一次整表重绘**，页面打开时 O(N) 次全量重绘 + N 次上游往返。
9. **🟡 `hashHex(css+'\n'+js):5445` 在每个 isolate 首次请求时对 ~145 KB 字符串做 FNV**，冷启动 CPU 尖峰叠加 525 KB 解析。
10. **🟡 `readStatDeltas` 每次统计请求都对 4 个平台做无上限 `KV.list`**，delta 键只靠 8 天 TTL 回收，从不压缩。

---

## 4. UI / 响应式 / 可访问性

> 结构事实：`PAGE_CSS` = `7418-7848`，`PAGE_JS` = `7850-10625`，`PAGE_HTML` = `10626-11662`。
> **`screenshot-console.png` 已过期**（提交 `b6e430c`，早于 HEAD `e8102ef` 加入的 `.card{min-width:0}` 与 `.list{min-width:0;overflow-x:auto}`）。

| ID | 判定 | 真实位置 | 核实结论 / 修正 |
| --- | :---: | --- | --- |
| UI-01 🟠 | ✅ | `7594/7597/7603/7608/7613/7618/7624/7626/7629/7631/7812` | **成立**。亮色 `--pri:#0d8a61`（`7422`）配白 = **4.37:1**；暗色 `--pri:#2fd07e`（`7434`）配白 = **2.01:1**；暗色 `--warn:#e6ae4a`（`7435`）配白 = **2.00:1**。`--pri-ink` 已存在且被 `button.pri:7487`、`.tab.on:7516` 正确使用。**修正**：PAGE_CSS 中 `#fff` 共 17 处，其中 **11 处是真正的违规**（2 处是 `--surface`/`--pri-ink` 定义，1 处是 `.mark svg{stroke:#fff}`）。 |
| UI-02 🟡 | ✅ | `7820-7827` | **成立**。`--c-trae/--c-wb/--c-qoder/--c-doubao` 已在 `7425`（亮）/`7437`（暗）定义却未被图标使用。 |
| UI-03 🟡 | ✅ | `7725/7751/7463/7661/7465/7471/7526/7636/7641/7710` | **成立**。**修正**：多数是等宽/拉丁文，真正影响中文可读性的是 `.kpi .k`、`.rank th`、`.db-lab` 三处。 |
| UI-04 🟡 | ⚠️ | `8107-8135`、`7957-7973`、`7687-7693` | **部分正确**。fix-plan 的 UI-14 已完成（删除已进「⋯」）。当前按钮数：Trae/WB **5**、Qoder **6**、豆包 **6–7**。`@media(max-width:1400px){.list td.ops{flex-wrap:wrap}}` 确认导致行高不齐。 |
| UI-05 🟡 | ✅ | `7790`、`10877/10890/10980/11008` | **成立**，且**范围比报告更大**：同一 `width:60px` 还会截断 `Account ID`（`11003`）、`Device Key`（`10977`）、`备份口令`（`11066`）。 |
| UI-06 🟡 | ✅ | HTML `10681-11009`；CSP `5489` | **成立**，HTML 28 处、JS 13 处，数字精确。 |
| UI-07 🟡 | ⚠️ | `9232` vs `8141-8144` | **部分正确**。语义不一致成立，但 `#cntStats` 显示的是 `fmtNum(fToday)` = **今日**积分（`filteredRows` 最后一行），不是「积分合计」。 |
| UI-08 🟡 | ⚠️ | `10673-10683` | **部分正确**。8 个元素确认，但 DOM 顺序是 全部启用 → **全部停用 → 备份** → 全部签到；「全部停用」紧邻的是「备份」而非「全部签到」。误点风险需视觉确认（🔍）。 |
| UI-09 🔵 | ✅ | `7430-7441` | **成立**，只有 `prefers-color-scheme`，无切换开关。 |
| RWD-01 🟡 | ✅ | `7704`、`8588`、`8674-8681` | **成立**，排序只挂在 `th.sortable` 上，≤640px 时 `thead` 隐藏即失去入口。 |
| RWD-02 🟡 | ✅ | `7522`、`7695` | **成立**，1081px 时左栏仅剩 ≈598px；现已靠 `.list{overflow-x:auto}` 横向滚动而非撑破。 |
| RWD-03 🟡 | 🔍 | 截图 + `7524/7532` | 旧截图实测：操作卡白色区 44→935、右卡起于 937（**gap = 0px，非 18px**）；表格卡右缘 954（**越过右卡约 17px**）。成因是当时 `.card` 无 `min-width:0`、`.list` 无 `overflow-x:auto`，**两者已在 HEAD 修复**。需在新版本重拍确认。 |
| RWD-04 🟡 | ✅ | `8259/8316/8385/8934`、`7484` | **成立**，全 CSS 唯一的 `(hover:none)` 规则只处理 `button:hover`。 |
| RWD-05 🔵 | ✅ | `7454`、`7722` | **成立**。 |
| A11Y-01 🟡 | ✅ | `10870/10941/10953/10972/10999/11030/11061` | **成立**，7 个 `.nv-x` 均无 `aria-label`，JS 也没补。 |
| A11Y-02 🟡 | ✅ | `10875-10887`、`10912`、`10919` | **成立**。**修正**：主通知弹窗 7 行 `.nv-row` 中 **5 行**包裹 input；全文件 23 行（21 行含 input）。5 个 `<label class="nv-row">` 是隐式标签，没问题。 |
| A11Y-03 🟡 | ✅ | `10720`、`10957` | **成立**。 |
| A11Y-04 🟡 | ✅ | `7577-7578`、`7560`、`7575` | **成立**。`.sw` 34×18（实际点击区 18px 高）、`.pen` 26×26、`.pager button` ≈27px。 |
| A11Y-05 🟡 | ✅ | `10652-10660`、`9949` | **成立**。**缓解因素**：已有 `<label for="pwd">` + `autocomplete="current-password"`。 |
| A11Y-06 🟡 | ✅ | `11090` | **成立**，唯一缺 `role="menuitem"` 的项。 |
| A11Y-07 🟡 | ✅ | `7418-7848` | **成立**，全 CSS 无 `color-scheme` 声明。 |
| A11Y-08 🔵 | ⚠️ | `9034`、`9068` | **部分正确**。SVG 已有 `role="img"` + `aria-label`，缺的是可访问数据表/长描述。 |

### 前端组新发现

1. `.list .thint{opacity:.85}`（`7570`）：11.5px 文字 85% 不透明度叠白底 ≈ **4.0:1**，WCAG 1.4.3 不达标 —— 正是 RWD-04 抱怨的同一个元素。
2. `tr.off td{opacity:.55}`（`7576`）/ `.legend span.off{opacity:.4}`（`7738`）：停用行与隐藏图例远低于 4.5:1。
3. `.broken-item button`（`7660`）≈ **23px** 高，低于 WCAG 2.2 的 24×24 最低要求（比 A11Y-04 列的更小）。
4. `th.setAttribute('role','button')`（`8676`）覆盖了 `<th>` 的 `columnheader` 角色，**破坏表格语义**；`aria-sort` 被硬设为 `'none'`（`8677`），操作列 `<th>`（`8233`）为空。
5. 「⋯」按钮（`7972`、`8134`）是纯文本 `⋯`，无 `aria-label` —— 与 A11Y-01 同类，且它是移动端通往「删除」的唯一路径。
6. **Esc 会一次关掉所有已打开弹窗**（`9594-9600` 的 `open.forEach`）：从通知弹窗打开 Bark/邮箱详情后按 Esc 会连父弹窗一起关掉。
7. 焦点陷阱只是 Tab 回绕（`9628-9638`），背景未设 `inert`/`aria-hidden`；`role="dialog"`/`aria-modal` 设在 `.nv-mask`（`9591-9592`）但**没有** `aria-labelledby` 关联 `<h3>`。
8. `.tab b` 徽标（`10688-10692`）是裸数字，无 `aria-label`；统计徽标是积分、其余是 `x/y`。
9. 无跳转链接、无 `<main>`（只有 `<div role="main">`，`10663`）；`#panel-*` 拿到 `role="tabpanel"`（`9574`）但没有 `tabindex="-1"`。
10. 停用的「签到」按钮（`7598`）仅靠颜色区分，色觉障碍用户无法分辨。

---

## 5. 功能 / 工程 / 测试 / 文档

| ID | 判定 | 核实结论 / 修正 |
| --- | :---: | --- |
| FUNC-01 🟡 | ✅ | `批量删除/bulk/selectedIds` 零命中；行内唯一 checkbox 是启停开关（`8195`），无全选。 |
| FUNC-02 🟡 | ✅ | `audit/审计` 零命中；`logEvent` 仅 9 个事件名，**不含**登录失败/导入/导出/rekey/全部停用。 |
| FUNC-03 🟡 | ✅ | `importAllAccounts:6027-6051` 无条件按 ID 覆盖；handler `11341` 无 `dryRun`（对比 `migrateMasterKey:5829` **支持** `dryRun`）。 |
| FUNC-04 🟡 | ✅ | 端点存在（`11305`，支持 `dryRun`），前端 API 表（`9285-9294`）无 rekey，README:221 写明需手动调用。 |
| FUNC-05 🟡 | ✅ | `recordLoginFailure:5734-5749` 只写 KV 计数，无通知。 |
| FUNC-06 🔵 | ✅ | 只有 120 秒可用性检查（`1891/2110/3108/3325`），无临期预警。 |
| FUNC-07 🔵 | ⚠️ | `RUN_BATCH_SIZE` **已可 env 配置**（`201-206`，上限 20），但**全局生效**（`1009`/`1025`），无按平台覆盖。缺口成立。 |
| FUNC-08 🔵 | ✅ | 吊销是全局水位（`revokeSessions:5639`、`5621` 注释）。 |
| MAINT-01 🟠 | ✅ | 11,662 行 / 538,210 字节，**无构建步骤**（`package.json` 只有 lint/test/dev/deploy，`wrangler.jsonc` 直接 `main: worker.js`）。 |
| MAINT-02 🟠 | ⚠️ | 四个 fetcher 确实存在（`1529/2823/3550/4645`）且骨架相同，但 JSON 错误处理分叉（WB 抛错，其余返回 null）。**修正**：只有 **2 个** `persistAccount`（`2973`、`3862`）+ Trae `saveScannedAccount:2445`；豆包**没有**，直接复用 `putAccount`。「四套 persist+去重」被夸大。 |
| MAINT-03 🟠 | ⚠️ | 体积数字准确（JS 114,454 / CSS 31,079 / HTML 26,970 字符）；`scripts/lint-page.mjs` 确实先落盘再 lint。**但 `\\n` 双重转义的说法不成立**：全文件仅 22 处 `\n`、10 处 `\\n`（PAGE_JS 内 8/7）。 |
| MAINT-04 🟡 | ✅ | `@ts-check`/`@param`/`@returns` 均为 0，无 `tsconfig.json`。 |
| MAINT-05 🟡 | ✅ | Trae `2723` 为 `/api/accounts/remove`，其余平台 `3396/4510/5238` 为 `/api/remove`；`month` + `lastNDays` 并存（`7329-7331`）。 |
| MAINT-06 🟡 | ⚠️ | 实际 **16** 个状态码（`STATE_ZH:8715` 15 个 + `busy`）。**且 `busy` 在 `STATE_ZH`/`STATE_HINT` 中缺失** —— 这是真 bug（见新发现 1）。定义点约 15 处，「17 种」与「定义分散」两件事被混在一起。 |
| MAINT-07 🟡 | ✅ | `COOLDOWN_MIN` 被**同名声明 3 次且值不同**（`1375=55`、`3457=30`、`4545=30`）；`LOGIN_TTL=900` 也重复（`1367`、`3456`）。锁 TTL：`45000`/`300000`/`15000`/`60000`。metadata 上限 1000 字节（`799-800`）。 |
| MAINT-08 🟡 | ✅ | 4 张 PNG 合计 **573,153 字节**；`fix-plan:3` 链接的 `code-review-2026-12-10.md` 与 `audit-report-2026-12-10.md` 均已被 `dfd1c29` 删除，两个链接都失效。 |
| MAINT-09 🔵 | ✅ | `@playwright/test` 锁 `1.60.0`，其余 `^`；`.github/` 下只有 `workflows/`，无 dependabot。 |
| TEST-01 🟠 | ✅ | `qq_token` 在 `tests/` 零命中。 |
| TEST-02 🟠 | ❌ | **不成立**。`tests/integration/notify.test.mjs:160-194` 已有「手动单账号签到失败会触发 Bark，同一账号当天只推一次」。缺的是**发送失败后**的去重语义，而非完全没有测试。 |
| TEST-03 🟡 | ✅ | 4 处前端 `setInterval`（`9725/9818/9881/10259`）+ 心跳（`6300`），无重叠轮询测试。 |
| TEST-04 🟡 | ⚠️ | `platform-workbuddy.test.mjs:369-371` 会返回 `Too many subrequests` 来测回查兜底，但**没有**「分片大小 × 请求数 ≤ 50」的预算断言。 |
| TEST-05 🟡 | ✅ | `tests/` 中 `axe`/`dark`/`prefers-color-scheme` 零命中。 |
| TEST-06 🟡 | ✅ | `playwright.config.mjs` 只有 `Desktop Chrome`，无 375px 视口。 |
| TEST-07 🔵 | ✅ | 无 coverage/c8/nyc/istanbul。 |
| DOC-01 🟡 | ⚠️ | worker.js `197-198` 的注释确为「2~5 个上游请求」，但 **README 里没有这句话**。Trae 实际 5–8 个（`1696`/`1712`/`1756`×2/`1768` + 刷新）。 |
| DOC-02 🟡 | ✅ | `README.md:342`「同一次调用会串行跑四个平台」 vs `runAll:6053-6061` 的 `runPool(picked, 2, …)`。 |
| DOC-03 🟡 | ⚠️ | `README.md:329-334` 的 qoder 示例写 `{count:2, results}`，真实返回（`1078-1088`）是 `{at, accounts, count, checked, already, failed, cooling, skipped, results}` —— `count` **确实存在**，属示例陈旧而非编造。 |
| DOC-04 🟡 | ✅ | README 绑定表（`31-44`）无 `SELF`，代码支持（`225-231`，透传 `5334/5351/5368/5408`）；`SELF_ORIGIN` 同样未文档化。 |
| DOC-05 🔵 | ⚠️ | README:223 有「免费版 CPU 与账号规模」小节，是散文而非规划表。 |

### 工程组新发现

1. **`busy` 状态缺中文文案**：`busy` 在 `643/1034/1061/1086` 产生并计入 `skipped`，但 `STATE_ZH:8715` / `STATE_HINT:8721` 中没有它，弹窗会显示空/原始码。
2. `COOLDOWN_MIN` 与 `LOGIN_TTL` 在不同模块同名重复声明（见 MAINT-07），改错一个不会报错。
3. `README.md:277` 声称 Trae 限流冷却 55 分钟，实际值来自 `cooldownMinutes():1986`，需核对。
4. `importAllAccounts:6035` 的 2000 条截断是静默的。
5. `importAllAccounts:6044` 删除 tombstone，重复导入会复活已删除账号且无确认。
6. README 39,919 字节、无目录；`/cron`、`INTERNAL_SECRET` HMAC、`SELF` 绑定是文档最薄弱的三个面。
7. 无 `.nvmrc` / `engines`，而 CI 跑 Node 22+24。
8. `tests/e2e/server.mjs` 通过 import `worker.js` 取页面资源，隐式依赖 `__test.pageAssets()`。
9. `fix-plan-2026-12-10.md` 已过期：链接两个已删除文件，且其「四平台并行」条目与 README:342 矛盾。

---

## 6. 报告数据修正汇总

| 报告原文 | 实际 |
| --- | --- |
| worker.js 11,663 行 | 11,662 行（末尾换行导致 `split` 多算 1） |
| 480 KB | 538,210 字节 ≈ 525 KB |
| 内嵌约 8 KB base64 PNG | **不存在**，`data:image` 零命中 |
| 17 处 `#fff` 违规 | 17 处 `#fff`，其中 11 处是违规 |
| 41 处内联样式 | 42 处 |
| 每个账号每天约 9 次 KV 写 | ≈5 次（Qoder ≈7），固定开销 ≈57 次/天 |
| 免费版 80–100 账号触顶 | ≈150–190 账号 |
| Trae 6 账号 = 36–60 子请求 > 50 | 典型 36，最坏 108；且失败是逐账号降级 |
| 100 账号启停 ≈ 600 次操作 + 100 次 KDF | ≈800 次操作 / 300 次写 / 200 次 KDF |
| 导入最多 8,000 次写 | 理论 16,000 次写，实际受 1MB body 限制约 500–700 次 |
| 「四套 persistAccount + 去重」 | 2 个 persistAccount + Trae 专属 + 豆包复用 putAccount |
| 「通知失败去重没有测试」 | 已有「当天只推一次」测试；缺的是发送失败后的语义 |
| 「`\\n` 双重转义很常见」 | 全文件仅 10 处 `\\n` |
| `#cntStats` 显示积分合计 | 显示**今日**积分 |

---

## 7. 修复计划（逐项原子提交）

> 规则：每项一个提交，中文详细 commit message；每批结束跑 `npm run lint` + `npm test`；不降低现有断言。

### 批次 A · P0 确定缺陷（7 项）
| 编号 | 内容 |
| --- | --- |
| A1 | LOGIC-01 + SEC-07 + TEST-01：QQ token 缓存兼容 v2、拒绝明文、补集成测试 |
| A2 | LOGIC-02：失败去重标记改为「发送成功后再写」+ 读失败不重复推送 |
| A3 | LOGIC-03：WB/Qoder 轮询在途防护 + 错误计数；服务端 poll 幂等 |
| A4 | UI-01 + A11Y-07：11 处违规 `#fff` 改 `--pri-ink`/`--warn-ink`；加 `color-scheme` |
| A5 | SEC-03：readBody 流式限长；`Content-Length` NaN fail-closed |
| A6 | 新发现：`busy` 补 `STATE_ZH` / `STATE_HINT` |
| A7 | LOGIC-12a：`runIdsLocally` 补预算检查 |

### 批次 B · P1 安全与配额（12 项）
SEC-01、SEC-02+FUNC-05、SEC-04（改为：口令≥12 + 强度 + 随机口令生成 + 收紧解密迭代上限 + 迭代可配置）、SEC-05、SEC-06、SEC-08、SEC-09、SEC-10、PERF-01（已签跳过锁）、PERF-02+FUNC-07（分片按平台 + 子请求预算）、PERF-03（列表解密上限）、PERF 新发现 4（父调用子请求预算保护）、PERF 新发现 2（解密迭代上限）、PERF 新发现 3（导出分批）

### 批次 C · P1 逻辑与数据（8 项）
LOGIC-04+RWD-01（数据层排序 + 移动端排序）、LOGIC-05+PERF-07+FUNC-03（导入走 putAccount、分批、dry-run 预览、校验、保留 tombstone）、LOGIC-06（Cron 映射可配置）、LOGIC-07（通知默认值统一）、LOGIC-08（去重加锁）、LOGIC-09、LOGIC-10、LOGIC-11（`/cron` 改 202 异步）

### 批次 D · P2 前端（20 项）
UI-02/03/04/05/06/07/08、RWD-02/04/05、A11Y-01~06、A11Y-08、前端新发现 1~10

### 批次 E · P2 性能与工程（12 项）
PERF-04/05/06/08/09、PERF 新发现 5~10、MAINT-05/06/07/08

### 批次 F · P2 功能（4 项）
FUNC-01（批量操作）、FUNC-02（审计日志）、FUNC-04（轮换 UI）、SEC-12（敏感操作二次确认）

### 批次 G · 测试与文档（8 项）
TEST-03~06、DOC-01~04、DOC-05、README 目录与 `SELF`/`/cron` 文档

### 批次 H · 长期项（需用户决策）
MAINT-01/MAINT-03（模块化 + 打包）、REL-01（Durable Object 串行）、MAINT-02/04、TEST-07、UI-09、SEC-11、FUNC-06/08、REL-05、MAINT-09

---

## 8. 验证边界声明

- ✅ 已执行：`npm run lint`（通过）、`npm test`（单元 57 + 集成 96 全通过）、全文件静态走查（5 组并行，附行号与代码片段）。
- 🔍 未执行：真实上游（Trae/WorkBuddy/Qoder/豆包/QQ/TG/Bark/邮件）联调；Cloudflare 生产环境与真实 KV 配额；真实浏览器与移动端视口；暗色模式截图。
- ⚠️ 标注「需实测/需视觉」的条目（RWD-03、UI-08 误点、LOGIC-03 时序、PERF-01 限流、PERF-05 CPU、SEC-03 内存）修复后需在真实环境复验。

---

## 9. 修复进度（持续更新）

| 批次 | 项 | 状态 | 提交 |
| --- | --- | :---: | --- |
| A1 | LOGIC-01 + SEC-07 + TEST-01 | ✅ | `e4396bb` QQ token 缓存兼容 v2、拒绝明文 + 2 条集成测试 |
| A2 | LOGIC-02 | ✅ | `4326d4e` 去重标记改为送达后落盘 + 平台列表去硬编码 + 集成测试 |
| A3 | LOGIC-03 | ✅ | `5ae9147` 轮询在途防护/容错 + 服务端 poll 幂等 + 集成测试 |
| A4 | UI-01 + A11Y-07 | ✅ | `56ed0f1` 11 处 `#fff` → `--fill-ink`、亮色调色、color-scheme |
| A5 | SEC-03 | ✅ | `79ff463` readBody 流式限长、Content-Length fail-closed + 集成测试 |
| A6 | 新发现：`busy`/`disabled` 缺文案 | ✅ | `501be4c` 补 STATE_ZH/STATE_HINT + 状态覆盖单测 |
| A7 | LOGIC-12a | ✅ | `955f9cb` runIdsLocally 补 deadline（无专门单测，已在提交说明中声明） |

### 批次 B / C 进度

| 批次 | 项 | 状态 | 提交 |
| --- | --- | :---: | --- |
| B1 | SEC-01 CSRF 纵深防御 | ✅ | `e439ca8` Origin / Sec-Fetch-Site / 表单类型校验 |
| B2 | SEC-02 + FUNC-05 + SEC-05 | ✅ | `d954ed9` 全局失败计数 + 登录异常告警 + /api/version 警告 |
| B3 | SEC-04 备份 KDF | ✅ | `02e8756` 口令 12 位 + 两类字符、迭代可配置、导入上限收紧 |
| B5 | SEC-06 500 回显 | ✅ | `434a7a6` 模块级 / stats / rekey 不再回显内部错误 |
| B6 | SEC-08 trace 回退 | ✅ | `8341fd0` latest 回退限制在 2 分钟内 |
| B7 | SEC-09 内部令牌 | ✅ | `1356f2b` 令牌绑定请求体摘要 |
| B8 | SEC-10 脚本完整性 | ✅ | `1921576` openid-helper 附带 SHA-256 与校验命令 |
| B9 | PERF-01 锁写放大 | ✅ | `1589446` 已签账号快路径，省掉 2 次 KV 写 |
| B10 | PERF-02 + FUNC-07 | ✅ | `b234461` 分片大小按平台可配，Trae 默认 4 |
| B11 | PERF-03 列表解密 | ✅ | `1012f05` 解密上限 20 + pending 提示 |
| B12 | PERF 新发现 4 | ✅ | `556fb6c` 父调用子请求预算保护 |
| C1 | LOGIC-06 Cron 映射 | ✅ | `f5b7851` CRON_PLATFORMS 可配置 |
| C2 | LOGIC-07 通知默认值 | ✅ | `66ae0e4` 四渠道默认统一 + boolIn 接受 1/0 |
| C3 | LOGIC-11 /cron 异步 | ✅ | `d7205ff` 立即 202 + 后台执行 |
| C4 | LOGIC-09 + LOGIC-10 | ✅ | `07ca631` 服务端日期 + 乐观状态校准 |
| C5 | LOGIC-08 去重加锁 | ✅ | `c283cf3` 四平台「查重 + 写入」同锁 |
| C6 | LOGIC-04 + RWD-01 | ✅ | `81c13f8` 数据层排序 + 移动端排序下拉 |
| C7 | LOGIC-05 + FUNC-03 + PERF-07 | ✅ | `087b975` 导入走 putAccount、预览、分批 |

### 批次 D / E / G 进度

| 批次 | 项 | 状态 | 提交 |
| --- | --- | :---: | --- |
| D1 | A11Y-01~06 + 新发现 | ✅ | `7669e71` 补齐可访问名称、标签关联、对话框标题与地标 |
| D2 | UI-02/03/05 + 新发现对比度 | ✅ | `1ca6d0a` 修正对比度、字号、标签列宽度、图标主题色与触控目标 |
| D3 | UI-07 + RWD-04 + Esc 行为 | ✅ | `3c8e6ff` Esc 只关最上层弹窗、提示文案按触屏切换、统计徽标口径统一 |
| D4 | UI-09 + RWD-02/05 | ✅ | `28a3ea2` 深浅色手动切换 + 中等宽度与超宽屏布局收敛 |
| D5 | UI-08 + A11Y-08 | ✅ | `fb7a1e1` 顶栏低频操作收进「⋯ 更多」菜单 + 统计页可折叠数据表 |
| E1 | PERF-04 去重回退 | ✅ | `c92939d` 去重回退扫描加上限（100 条），防止 CPU 爆表 |
| G1 | DOC-01~04 | ✅ | `3e4791a` 文档对齐代码实际行为 |

## 10. 修复总结

### 已完成（31 项原子提交）

**P0 确定缺陷（7 项）**：
- LOGIC-01 + SEC-07 + TEST-01：QQ token 缓存兼容 v2、拒绝明文
- LOGIC-02：失败去重标记改为送达后落盘
- LOGIC-03：轮询在途防护 + 服务端幂等
- UI-01 + A11Y-07：暗色对比度 + color-scheme
- SEC-03：readBody 流式限长 + Content-Length fail-closed
- 新发现：busy/disabled 状态缺中文文案
- LOGIC-12a：兜底路径补预算检查

**P1 安全与配额（12 项）**：
- SEC-01：CSRF 纵深防御（Origin / Sec-Fetch-Site / 表单类型）
- SEC-02 + FUNC-05 + SEC-05：全局失败计数 + 登录异常告警 + /api/version 警告
- SEC-04：备份口令 12 位 + 两类字符、迭代可配置、导入上限收紧
- SEC-06：模块级 500 不再回显内部错误
- SEC-08：trace 回退限制在 2 分钟内
- SEC-09：内部令牌绑定请求体摘要
- SEC-10：openid-helper 附带 SHA-256 与校验命令
- PERF-01：已签账号快路径，省掉 2 次 KV 写
- PERF-02 + FUNC-07：分片大小按平台可配，Trae 默认 4
- PERF-03：列表解密上限 20 + pending 提示
- PERF 新发现 4：父调用子请求预算保护

**P1 逻辑与数据（8 项）**：
- LOGIC-06：CRON_PLATFORMS 可配置
- LOGIC-07：四渠道默认值统一 + boolIn 接受 1/0
- LOGIC-11：/cron 改为异步（202 + waitUntil）
- LOGIC-09 + LOGIC-10：服务端日期 + 乐观状态校准
- LOGIC-08：四平台「查重 + 写入」同锁
- LOGIC-04 + RWD-01：数据层排序 + 移动端排序下拉
- LOGIC-05 + FUNC-03 + PERF-07：导入走 putAccount、预览、分批

**P2 前端与可访问性（15 项）**：
- A11Y-01~06 + 新发现：aria-label、标签关联、对话框标题、地标、表单
- UI-02/03/05 + 新发现：对比度、字号、标签列宽度、图标主题色、触控目标
- UI-07 + RWD-04：统计徽标口径、提示文案按触屏切换、Esc 只关最上层
- UI-09 + RWD-02/05：深浅色手动切换、布局收敛
- UI-08 + A11Y-08：顶栏折叠、统计页数据表

**P2 性能（1 项）**：
- PERF-04：去重回退扫描加上限

**文档（3 项）**：
- DOC-01~04：并行签到、返回结构、SELF 绑定

### 未完成的长期项（按用户决策排除）

- MAINT-01 / MAINT-03：源码模块化拆分（用户明确排除：保持单文件）
- REL-01：Durable Object 替代 KV 锁（用户明确排除：需要付费计划）
- PERF-08：putAccount 写放大（每次签到 2-3 次调用；中间落盘是令牌链安全要求，不能省）

### 第二轮修复（2026-12-12）

**安全（3 项）**：
- 新-1：登录锁死 DoS 缓解——`/api/ping` 在 IP 限流前先检查会话，已登录用户不受 NAT 连坐
- 新-4：`readBody` 解析失败返回 `null`，19 个 handler 补 null 守卫返回 400
- 新-8：`collectFreshFailures` 的 `seen()` 在 KV 读失败时返回 `true`，避免抖动导致重复推送

**前端可访问性（7 项）**：
- 新-31：`tr.off` / `.legend span.off` 透明度提高，满足 WCAG 4.5:1
- 新-32：`.broken-item button` 补 `min-height:24px`
- 新-33：`keyActivate` 不再覆盖 `th` 的 `columnheader` 角色
- 新-34：每行「⋯」按钮补 `aria-label`
- 新-37：弹窗自动关联 `aria-labelledby`
- 新-38：标签页徽标补 `aria-label`
- 新-40：停用/已签按钮文案改为「停用」「已签」

**性能（3 项）**：
- PERF 新发现 6：`statStreaks` 加 5 分钟缓存
- PERF 新发现 7：`recordStats` 锁重试改为指数退避 + 抖动
- PERF 新发现 10：`readStatDeltas` 加 200 键扫描上限

**功能（3 项）**：
- FUNC-01：批量删除——后端 `POST /api/bulk-remove` + 前端勾选/全选/删除选中
- FUNC-02：审计日志——`login.failed/success`、`accounts.export/import/remove/bulk_remove/enable_all/disable_all`、`rekey.done`
- FUNC-04：密钥轮换 UI——备份弹窗内加「预览迁移范围」按钮

**前端（2 项）**：
- UI-04：`@media(max-width:1400px)` 操作列改为单行紧凑布局，不再 flex-wrap
- UI-06：42 处内联样式 → 30 个工具类（剩 1 处动态宽度）

**测试（4 项）**：
- TEST-03：扫码授权轮询并发测试
- TEST-04：分片预算断言（超限账号进 `ignoredIds`）
- TEST-05：暗色模式对比度 E2E（WCAG AA 4.5:1）
- TEST-06：移动端 375px 布局 + 批量操作栏 E2E

**工程（3 项）**：
- 新-27：`.nvmrc` + `package.json` `engines` 字段
- 新-29：`fix-plan` 失效链接修复
- 新-5：会话吊销缓存 TTL 从 60s 降到 15s

**新发现（1 项）**：
- FUNC-06：令牌临期预警——Trae/Qoder 的 `fields` 加 `tokenExpiresAt`，前端 3 天内显示「⏳ 令牌约 N 天后过期」

**第三轮补充（2026-12-12）**：

- FUNC-08：按设备管理会话——`signSession` 加 `sid` 并登记到 `session:dev:<sid>`；
  新增 `GET /api/sessions` / `POST /api/sessions/revoke`；前端「⋯ 更多」加「登录设备」入口
- PERF-05：`buildStats` 结果缓存 2 分钟（按天数 key），`recordStats` 写入时清缓存
- PERF-06：全量启停先用 `metadata.enabled` 过滤，状态未变的账号跳过整把锁
- PERF-09：`applyRunResultLocal` 加 `skipRender` 参数，单账号签到不再双重整表重绘

### 验证边界

- ✅ 已执行：`npm run lint`（通过）、`npm test`（187 项：60 单元 + 127 集成全通过）
- 🔍 未执行：真实上游联调、Cloudflare 生产环境、真实浏览器暗色模式截图
- ⚠️ 标注「需实测」的条目修复后需在真实环境复验

### 关键数字修正

| 报告原文 | 实际 |
| --- | --- |
| worker.js 11,663 行 | 11,662 行 |
| 480 KB | 538 KB |
| 内嵌 8 KB base64 PNG | 不存在 |
| 每账号每天 9 次 KV 写 | ≈5 次（Qoder ≈7） |
| 免费版 80-100 账号触顶 | ≈150-190 账号 |
| Trae 6 账号 = 36-60 子请求 > 50 | 典型 36，最坏 108；失败是逐账号降级 |
| 「四套 persistAccount + 去重」 | 2 个 persistAccount + Trae 专属 + 豆包复用 putAccount |
| 「通知失败去重没有测试」 | 已有「当天只推一次」测试；缺的是发送失败后的语义 |

### 新增发现（报告未提及）

1. 未鉴权的登录锁死 DoS（同 NAT 下 5 次错误口令锁 10 分钟）
2. chunked 请求内存放大未鉴权（/api/ping 在鉴权前读 body）
3. Content-Length NaN 时预检查静默失效
4. readBody 解析失败静默返回 {}
5. 全局会话吊销缓存陈旧 60 秒
6. 内部令牌可直接触发真实签到（SEC-09 重放风险）
7. KV 锁 TTL 与 exp 不一致
8. markFreshFailures 把 KV 读失败当成「未推送」
9. markFreshFailures 平台列表硬编码
10. importAllAccounts 不做字段校验 + 删除 tombstone 复活已删除账号
11. mergeRecentSigns 用客户端时钟写 lastOkDate
12. runIdsLocally 完全没有预算检查
13. listEnabledAccounts 每次 Cron 串行解密所有旧记录
14. statStreaks 每次 handleList 做 7 次 KV 读 + 3 个整月位图 JSON.parse
15. recordStats 锁重试纯 sleep 1.8 秒
16. backfillTraeRows 每行触发一次 run-one + 整表重绘
17. hashHex 冷启动 CPU 尖峰
18. readStatDeltas 每次统计请求无上限 KV.list
19. PBKDF2 6 万次在免费版可能触发 1102（与 SEC-04 建议冲突）
20. 攻击者可控的 KDF 成本（decryptBackup 接受 100 万次迭代）
21. exportAllAccounts 一次解密全部账号（1102 风险）
22. 父调用 50 子请求是真正天花板（不是分片的）
23. busy 状态缺 STATE_ZH/STATE_HINT
24. COOLDOWN_MIN 与 LOGIN_TTL 同名重复声明
25. importAllAccounts 2000 条截断是静默的
26. README 39,919 字节无目录
27. 无 .nvmrc / engines 字段
28. tests/e2e/server.mjs 隐式依赖 __test.pageAssets()
29. fix-plan-2026-12-10.md 链接两个已删除文件
30. .list .thint 4.0:1 对比度
31. tr.off td / .legend span.off 远低于 4.5:1
32. .broken-item button 23px 高（低于 24×24 最低）
33. th.setAttribute('role','button') 破坏表格语义
34. 「⋯」按钮无 aria-label（移动端通往删除的唯一路径）
35. Esc 一次关掉所有弹窗
36. 焦点陷阱只是 Tab 回绕，背景未设 inert/aria-hidden
37. role="dialog" 没有 aria-labelledby
38. .tab b 徽标无 aria-label
39. 无跳转链接、无 <main> 元素
40. 停用签到按钮仅靠颜色区分
41. screenshot-console.png 已过期（HEAD 已修复重叠）

