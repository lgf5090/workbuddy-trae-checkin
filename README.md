# Trae + WorkBuddy + Qoder + 豆包 + MiniMax Code 每日签到 · Cloudflare Worker

把五个平台的每日签到搬到云端：**不用开电脑、不用装客户端、不用守时间**。各登录一次把账号托管进去，之后 Worker 自己续期令牌、按时签到。

全部运行时代码在 `worker.js` 一个文件里，运行时零依赖，粘进 Cloudflare 网页控制台就能跑（仓库里的 `devDependencies` 只用于本地 lint / 测试 / 部署脚本）。

|        | Trae          | WorkBuddy        | Qoder                 | 豆包 / 豆包工作              | MiniMax Code              |
| ------ | ------------- | ---------------- | --------------------- | ---------------------- | ------------------------- |
| 版本     | 国内版           | 国内版 / 国际版（v5.12.5 签到）        | 国内版 / 国际版（实验）         | 豆包 / 豆包工作（2.36.x 签到） | 国内版 / 国际版                 |
| 加账号    | 抖音扫码          | 扫码登录 / 国际版令牌导入             | 官网设备授权                | 手机号验证码 / 手机豆包扫码 / 粘贴 Cookie | 官方 OAuth 设备码 + PKCE       |
| 签到内容   | 每日积分领取        | 每日签到（国际版含累签加赠）             | 每日活动领取（credits）        | 活动查询 / 可选领取额度          | 每日签到积分（7 天周期）              |
| 列表额外信息 | 本次 / 累计 / 余额（行内可查最新余额） | 连签 / 本次 / 累计 / 余额（国际版显示总余额与最早过期） | 本次 / 累计 / 余额 | 本次 / 累计 / 余额 | 连签 / 本次 / 累计              |

五个平台共用一套部署、一个 KV，数据按 `trae:` / `wb:` / `qoder:` / `doubao:` / `mm:` 前缀隔离。

> Trae 国际版（trae.ai）**没有每日签到领积分活动**，所以只做国内版——这不是漏做，是接进去也没有可领的东西。
> WorkBuddy 国际版已适配 v5.12.5 签到领积分（支持扫码与 `X-User-Id` + `X-Refresh-Token` 令牌导入，含余额与最早过期查询）；Qoder 国际版走 `qoder.com` + `openapi.qoder.sh`，标为实验性；MiniMax Code 走官方 OAuth 设备码 + PKCE，支持国内版与国际版，签到请求带 MD5 签名。

## 目录

- [一、部署](#一部署)
  - [轮换 MASTER_KEY（多版本迁移）](#轮换-master_key多版本迁移)
- [二、添加账号](#二添加账号)
  - [Trae：抖音扫码](#trae抖音扫码)
  - [WorkBuddy：扫码 / 国际版令牌导入](#workbuddy扫码--国际版令牌导入)
  - [Qoder：设备授权（国内版 / 国际版）](#qoder设备授权国内版--国际版)
  - [MiniMax Code：官方 OAuth 设备码](#minimax-code官方-oauth-设备码)
  - [豆包 / 豆包工作：短信验证码 / 扫码登录 / Cookie 查询，默认只读](#豆包--豆包工作短信验证码--扫码登录--cookie-查询默认只读)
- [三、控制台](#三控制台)
  - [签到策略：已签就跳过](#签到策略已签就跳过)
  - [状态含义](#状态含义)
  - [账号启停（三个层级）](#账号启停三个层级)
  - [搜索与分页](#搜索与分页)
  - [备份与恢复](#备份与恢复)
  - [积分统计](#积分统计)
  - [数据与安全边界（需要知晓）](#数据与安全边界需要知晓)
  - [免费版 CPU 与账号规模](#免费版-cpu-与账号规模)
  - [运行日志](#运行日志)
  - [运行指标（可选）](#运行指标可选)
- [四、定时任务](#四定时任务)
- [五、签到结果通知](#五签到结果通知)
- [六、常见问题](#六常见问题)
- [七、说明](#七说明)
- [八、开发与测试](#八开发与测试)
- [九、上游版本号与兼容性核对](#九上游版本号与兼容性核对)

---

## 一、部署

全程在 Cloudflare 网页控制台完成，不用装工具、不用命令行。

1. [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create**，起个名字（如 `signin-all`）
2. 点 **Edit code**，把 `worker.js` 全文粘进去 → **Deploy**
3. 回 Worker 设置页，加这几个绑定：

| 类型              | 名称            | 值                                            |
| --------------- | ------------- | -------------------------------------------- |
| KV Namespace 绑定 | `KV`          | 先到 **Storage & Databases → KV** 建一个命名空间，回来选中 |
| Secret          | `MASTER_KEY`  | 32 字节随机值的 base64，用来加密所有令牌                    |
| Secret          | `MASTER_KEY_OLD` | （仅轮换期）旧主密钥，可逗号/空白分隔多个；**只用于解密**，迁移完成后删除 |
| Secret          | `ADMIN_TOKEN` | 你自己定的**页面登录密码**；只在 `/api/ping` 接受，登录后改用 HttpOnly 会话 Cookie |
| Secret          | `CRON_SECRET` | `/cron` 专用口令，**必填**（不再回退 `ADMIN_TOKEN`）        |
| Secret          | `INTERNAL_SECRET` | （建议配置）内部自请求口令，用于签发 `/<platform>/api/run-one`、`/api/run-batch` 以及 `/api/jobs/<id>/advance` 的短时 HMAC 令牌（绑定方法/路径/目标 origin/请求体摘要，分片令牌 TTL 30 秒），网络上不再传口令明文。不配时自动改用 `SESSION_SECRET` / `ADMIN_TOKEN` 签名 |
| Secret          | `SESSION_SECRET` | （可选）会话 Cookie 签名密钥；不配时用 `ADMIN_TOKEN`，换密码即让所有旧会话失效 |
| Variable        | `WORKER_URL`  | （可选）部署后的完整地址，如 `https://signin-all.xxx.workers.dev`；用于 Cron 续跑和通知。已绑定 `SELF` 时不再是必需项（登录控制台后也会自动记住站点 origin 并每天续期） |
| Service Binding | `SELF`        | **（远程必配，wrangler.jsonc 已内置）** 指向自身的 Service Binding。Cloudflare 默认禁止 Worker 用公网 `fetch()` 访问自身（1042），批量签到的分片自请求必须走 `SELF` 绑定；配了之后自请求不经过公网、不受同 zone 路由 / WAF / Access 影响，但**仍计入 Worker 子请求配额与调用次数上限（单请求最多 32 次 Worker 调用）**，消耗的不是公网出网回环流量。分步任务本身由驱动循环 + 恢复型 Cron 推进，不再通过自请求接力。`wrangler.jsonc` 已写 `"services": [{"binding": "SELF", "service": "workbuddy-trae-checkin"}]`，改了 Worker `name` 要同步改这里；`/api/version` 的 `selfRequest.binding` 可确认是否生效 |
| Variable        | `QQ_DAILY_LIMIT` | （可选）QQ 主动消息每日上限，默认 3 |
| Variable        | `RUN_BUDGET_MS` | （可选）单次批量运行的时间预算，默认 240000（4 分钟），到点后剩余账号留到下一轮；分步任务每步的预算由 `JOB_STEP_BUDGET_MS` 控制 |
| Variable        | `JOB_STEP_BUDGET_MS` | （可选）分步任务每一步的时间预算，默认 20000（20 秒），可设 5000~25000；Cloudflare 在 HTTP 响应后的 `waitUntil` 只有约 30 秒，单步不宜过大，账号很多时会自动多走几步 |
| Variable        | `RUN_BATCH_SIZE` | （可选）每个分片自请求处理几个账号，默认 6（Trae 默认 4，因为它每账号要打 5~8 个上游请求）；账号重试多、上游慢时可调小，避免单次调用子请求触顶 |
| Variable        | `CRON_PLATFORMS` | （可选）Cron → 平台映射，JSON 形如 `{"20 2 * * *":["qoder"]}`；只有列出的 Cron 才限定平台，没列到的跑全部平台。不配置时回退到「`20 2 * * *` 只跑 Qoder」的历史规则，改了 Cron 表达式却没配它会导致所有平台全跑。**恢复型 Cron `*/2 * * * *` 由代码单独识别（只推进未完成任务，不建新任务），不要写进这个映射**。`/api/version` 会回显当前映射 |
| Variable        | `MINIMAX_DESKTOP_VERSION` | （可选）MiniMax Code 客户端版本号，参与签到请求的查询串与签到签名；默认 `3.1.19`，客户端升级导致接口不认时改这里 |
| Variable        | `RUN_BATCH_SIZE_BY_PLATFORM` | （可选）按平台覆盖分片大小，JSON 形如 `{"trae":4,"wb":8}`，优先于 `RUN_BATCH_SIZE` |
| Variable        | `LOG_LEVEL` | （可选）结构化日志级别：`debug` / `info` / `warn` / `error` / `silent`，默认 `info`；`silent` 关闭 |
| Variable        | `BACKUP_KDF_ITERATIONS` | （可选）加密备份导出的 PBKDF2 迭代次数，默认 60,000，钳制在 10,000–100,000（免费版 10ms CPU 下再高易 1102）；导入端兼容最高 2,000,000 次的备份（属已登录可信入口） |
| Variable        | `KDF_ITERATIONS` | （可选）`SESSION_SECRET`/`INTERNAL_SECRET` 未配置而回退到 `ADMIN_TOKEN` 时，isolate 内派生回退密钥的 PBKDF2-SHA256 迭代次数；默认 100,000，钳制在 10,000–200,000。免费版 10ms CPU 下建议设 `KDF_ITERATIONS=30000` 降低 1102 风险；`/api/version` 会对长度不足、可猜测或复用同一值的 `ADMIN_TOKEN`/`CRON_SECRET`/`INTERNAL_SECRET`/`SESSION_SECRET` 以及越界的 `KDF_ITERATIONS` 返回 `warnings` |
| Analytics Engine 绑定 | `METRICS` | （可选）运行指标数据集；不绑定自动关闭，见「运行指标」 |
| Rate Limiting 绑定 | `LOGIN_LIMITER` | （可选，推荐）登录边缘限流，按 IP 计数；`wrangler.jsonc` 已给出 10 次/60 秒示例，不配时自动退回 KV 限流 |

> 安全提示：`wrangler.jsonc` 里的 `LOGIN_LIMITER` 边缘限流**生产环境请保留并绑定**；仅靠 KV 最终一致计数无法完全阻止跨边缘并发猜密码。需要第二因子时，可以在 Cloudflare 控制台给该 Worker 域名套一层 **Cloudflare Access**（零代码改动），或只在可信网络中暴露控制台；套了 Access 后批量签到的分片自请求必须绑定 `SELF`（`global_fetch_strictly_public` 只放行公网回环，绕不过 Access）。

> 当前仓库还提供 `wrangler.jsonc` / `.dev.vars.example`：本地开发执行 `cp .dev.vars.example .dev.vars`（Windows 用 `Copy-Item`），把 `wrangler.jsonc` 里的 KV `id` 换成自己的命名空间 ID，然后 `npm run dev`。生产密钥仍建议用 `wrangler secret put` 或控制台 Secret。
>
> HTTPS 下会话 Cookie 名为 `__Host-sid`（Secure、Path=/、无 Domain），子域无法覆盖；从旧版本升级时旧 `sid` 会话会立即失效，需要重新输入 `ADMIN_TOKEN` 登录一次。本地 http 预览会自动退回 `sid`。

生成主密钥：浏览器 F12 → Console 里跑

```js
btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
```

> 结果一定是 **44 个字符、以 `=` 结尾**。`MASTER_KEY` 丢了 = KV 里的令牌全解不开，只能重新扫码，**存进密码管理器**。

### 轮换 `MASTER_KEY`（多版本迁移）

1. 生成新密钥（同上），先只加一个 Secret：`MASTER_KEY_OLD = 旧密钥`（多个旧密钥用逗号分隔）。
2. 把 `MASTER_KEY` 更新为新密钥并部署。此时旧记录仍能读（解密会依次尝试新→旧），新写入已用新密钥。
3. 登录控制台，在浏览器 DevTools Console 里先预览：
   ```js
   fetch('/api/maintenance/rekey', {
     method: 'POST',
     headers: { 'content-type': 'application/json' },
     body: JSON.stringify({ confirm: 'REKEY' })
   }).then(r => r.json()).then(console.log)
   ```
   默认 `dryRun:true`，只返回各平台会迁移多少条，不写 KV。
4. 确认数量无误后真正执行：
   ```js
   fetch('/api/maintenance/rekey', {
     method: 'POST',
     headers: { 'content-type': 'application/json' },
     body: JSON.stringify({ confirm: 'REKEY', dryRun: false })
   }).then(r => r.json()).then(console.log)
   ```
   迁移会重写账号密文和通知配置（含 QQ token），与签到共用账号锁；返回里 `failed`/`errors` 应全为 0。
5. 打开五个平台列表各一次，让列表重建 metadata（迁移刻意不写旧 metadata，避免覆盖并发状态）。
6. 确认 `/api/version` 的 `keyRotation.oldKeys` 仍为 1、所有账号正常后，删除 `MASTER_KEY_OLD` 再部署。之后 `/api/version` 的 `oldKeys` 应为 0。

> 轮换期间请尽量不要同时跑「全部签到」。如果某条记录显示 `failed`，保留 `MASTER_KEY_OLD`，排查后再执行一次迁移即可（迁移是幂等的，已用新密钥的记录会跳过）。


> 命令行部署（推荐，配置可版本化）：`npm install` → `npx wrangler kv namespace create KV` → **把返回的 id 替换掉 `wrangler.jsonc` 里的全 0 占位符**（忘记替换会部署失败或绑不上命名空间）→ `npx wrangler secret put MASTER_KEY`（ADMIN_TOKEN / CRON_SECRET / INTERNAL_SECRET / SESSION_SECRET 同理）→ `npx wrangler deploy`。`wrangler.jsonc` 已内置指向自身的 `SELF` Service Binding；**全新账号首次部署**如果 wrangler 提示找不到 service `workbuddy-trae-checkin`，先临时删掉 `services` 段部署一次把 Worker 建出来，再恢复 `services` 重新部署。本地开发用 `.dev.vars.example` 复制成 `.dev.vars` 后 `npm run dev`（本地没有 `SELF` 绑定，会自动退回公网回环，Miniflare 支持这种自请求）。

> 控制面板粘贴代码部署（不走 wrangler，`wrangler.jsonc` 不生效）：把最新 `worker.js` 粘进 **Workers & Pages → 你的 Worker → 编辑代码 → 部署**，然后到 **设置（Settings）→ 绑定（Bindings）→ 添加 → 服务绑定（Service Binding）**：变量名（Variable name）填 `SELF`，服务（Service）选**当前这个 Worker 自己**，保存后点一次**部署**。面板的 Compatibility flags 是下拉白名单，搜不到 `global_fetch_strictly_public`，所以远程部署以 `SELF` 绑定为准。
> 如果服务绑定下拉里选不到自己：可以新建一个 4 行的中转 Worker（如 `self-relay`，代码 `export default { async fetch(request, env) { return env.MAIN.fetch(request); } };`）→ 给 `self-relay` 加服务绑定 `MAIN` 指向主 Worker → 回主 Worker 加服务绑定 `SELF` 指向 `self-relay`。注意中转会多一次 Worker 调用与子请求跳转（仍计入配额），且**必须关闭 `self-relay` 的公网路由 / 不要给它绑定自定义域名或 workers.dev 路由**，否则它的公网地址可能绕过主域名的 Access / WAF；能直连自身 Service Binding 时优先直连。
> 配好后刷新 `/api/version`，`selfRequest.binding` 应为 `true` 且 `warnings` 里没有未绑 `SELF` 的提示。

1. **Settings → Triggers → Cron Triggers** 加一条：`10 0 * * *`（北京 08:10）；建议再加 `40 0 * * *`（北京 08:40，失败账号自动补跑）；想给 Qoder 补一轮，再加 `20 2 * * *`（北京 10:20，只跑 Qoder）；建议再加恢复型 `*/2 * * * *`（每 2 分钟只把仍未 running 的分步任务继续推进，不会新建签到任务；`wrangler.jsonc` 已内置这 4 条，手动配置时需自行加上）

---

## 二、添加账号

打开 `https://signin-all.<你的子域>.workers.dev`，输入 `ADMIN_TOKEN` 作为登录密码，然后按平台添加。

### Trae：抖音扫码

点「添加账号」→ 抖音扫码确认 → 浏览器会跳到一个**打不开的** `127.0.0.1` 页面（正常）→ 复制地址栏整段链接，回控制台粘到右侧输入框（粘贴即生效，不用点按钮）。

![从浏览器地址栏复制 127.0.0.1 那整段链接，粘到控制台「扫码登录」卡片的输入框](docs/images/screenshot-console-trae.png)

要注意的是：**粘的是扫码之后那个 `127.0.0.1:17388/...` 的地址**，不是前面授权页的地址——图里输入框的提示文字写的也是这个。

### WorkBuddy：扫码 / 国际版令牌导入

WorkBuddy 分国内版（`copilot.tencent.com`）与国际版（`www.workbuddy.ai`），两个版本账号互不相通，列表里会用「国内版 / 国际版」小标区分。

#### 扫码登录（国内版 / 国际版）

先在右侧卡片的下拉框里选**国内版**或**国际版**，再点「添加账号」→ 新窗口打开对应官方登录页 → 扫码确认 → 账号自动出现，窗口自动关闭。二维码约 5–6 分钟有效。

> 官方登录页禁止被内嵌，所以是新窗口而不是弹窗内嵌。

#### 国际版签到规则（v5.12.5）

WorkBuddy 国际版从客户端 **v5.12.5** 起上线「签到领积分」，旧版本没有入口：

- **每日基础分**：按套餐档位发放，Free 25 / Pro 50 / Pro+ 100 / Ultra 200 积分；
- **当月累签加赠**：累计满 3 天 +50、满 7 天 +50、满 14 天 +100（断签不清零，按当月累计天数计算）；
- **有效期**：签到所得基础分与累签奖励仅当月有效，次月 1 日统一清零，建议及时使用；
- **脚本收益**：以 Free 免费版 30 天满勤为例，基础分 25 × 30 + 加赠 200 = **950 积分**（旧版需当天真实使用才送 30 分且短期过期）。

当状态接口返回 `active=false` 时，列表会标记为「无活动」，不会提交签到请求。

#### 国际版令牌导入（抓包）

除了扫码，国际版也可以直接导入客户端长期刷新令牌，适合不方便走扫码登录或多账号托管的场景。在控制台 WorkBuddy 面板右侧「国际版令牌导入」卡片填写：

| 字段 | 说明 |
| --- | --- |
| 备注 | 可选，留空自动生成 |
| `X-User-Id` | 账号唯一 UID，抓包请求头中的 `X-User-Id` |
| `X-Refresh-Token` | 长期离线刷新令牌，有效期约 300 天，请勿泄露 |
| 域名（可选） | 默认 `www.workbuddy.ai`；只接受官方域名后缀下的公网 HTTPS 主机名（`workbuddy.ai` / `workbuddy.cn` / `tencent.com` / `codebuddy.cn` / `codebuddy.ai`），填了会优先使用并保存 |

抓包步骤（ProxyPin / Charles / Fiddler 均适用）：

1. 抓包工具开启 HTTPS 解密（ProxyPin 默认端口 9099）；
2. 彻底退出 WorkBuddy 客户端（托盘右键退出，确保没有残留进程）；
3. WorkBuddy 的认证与签到请求由后台 Node 守护进程发出，默认不继承 Windows 系统代理，需要带代理环境变量启动客户端，例如 PowerShell：

```powershell
$env:HTTP_PROXY="http://127.0.0.1:9099"
$env:HTTPS_PROXY="http://127.0.0.1:9099"
$env:NODE_TLS_REJECT_UNAUTHORIZED="0"
& "C:\Program Files\WorkBuddyAI\versions\5.12.5\WorkBuddyAI-app.exe"
```

4. 在抓包工具里搜索 `token/refresh`，找到 `POST https://www.workbuddy.ai/v2/plugin/auth/token/refresh`；
5. 从 **Request Headers** 复制 `X-User-Id` 和 `X-Refresh-Token`（如果该请求返回 200，优先复制响应体 `data.refreshToken` 里最新的令牌更稳）；多账号切换后客户端有约 60 秒刷新冷却期，没抓到可等 1 分钟再重启抓取；
6. 回控制台粘贴并点「导入国际版账号」。

导入时 Worker 会先调用刷新接口验证凭证、拿回新的 `accessToken` 与轮换后的 `refreshToken`，再加密写入 KV。同一地区下 `uid` 相同的重复导入只更新原账号令牌，不会产生第二条记录。`X-Refresh-Token` 具备长期刷新登录态权限，只应保存在自己的 Worker / 抓包工具中，不要发到群聊或公开仓库。

多账号也可以用仓库里的 PowerShell 示例脚本批量调用导入接口 [scripts/import-workbuddy-intl.ps1](scripts/import-workbuddy-intl.ps1)：

```powershell
$env:ADMIN_TOKEN = '你的ADMIN_TOKEN'
# 单账号 uid&refreshToken；多账号用 # 分隔；可选第三段自定义域名
$env:WORKBUDDY_ACCOUNTS = 'uid1&refreshToken1#uid2&refreshToken2#uid3&refreshToken3&www.workbuddy.ai'
pwsh ./scripts/import-workbuddy-intl.ps1 -WorkerUrl https://signin-all.xxx.workers.dev -LabelPrefix 'WB-Intl'
```

脚本会先 `POST /api/ping` 登录拿会话 Cookie，再逐个 `POST /wb/api/import`；日志里的 uid 会做脱敏，失败账号不影响其它账号继续导入，最后以退出码 `0/1` 表示是否全部成功。

#### 国际版协议与字段适配

国际版请求统一由 Worker 自动补齐客户端请求头，无需手动配置：

- `X-Domain`：当前账号使用的域名（地区默认值 / 导入填写 / 刷新响应返回）；
- `X-User-Id`、`X-Request-ID`、`X-Client-Version: 5.12.5`、`X-Client-Platform: windows`、`X-Client-Product: workbuddy-ai`、`X-Product: SaaS`；
- `User-Agent: workbuddy-ai/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0`；
- 状态/签到/余额请求带 `Authorization: Bearer <accessToken>` 与 `Accept-Language: zh`。

接口对应关系：

| 用途 | 接口 | 读取字段 |
| --- | --- | --- |
| 刷新令牌 | `POST /v2/plugin/auth/token/refresh` | `data.accessToken`、`data.refreshToken`、`data.domain` |
| 活动状态 | `POST /v2/billing/meter/checkin-activity-status` | `active`、`today_checked_in`、`cumulative_days`、`today_credit`（兼容国内版 `checked_in_today` / `streak_days` / `total_credits`） |
| 提交签到 | `POST /v2/billing/meter/daily-checkin` | `credit`、`bonus_credit`、`cumulative_days`、`tomorrow_credit` |
| 余额汇总 | `POST /billing/meter/get-user-resource-summary` | `data.Packages[].CycleRemainCapacity`、`PackageCode` |
| 积分包明细 | `POST /billing/meter/get-user-resource-free-packages`、`POST /billing/meter/get-user-resource-paid-packages` | 逐包剩余额度与 `DeductionEndTime` / `ExpiredTime` / `CycleEndTime` |

- 领取成功消息会合并基础分与加赠，例如：`+75 积分（含加赠 50，本月累计 3 天，明日可领 25）`，「本次」与统计入账按合并后的实际到账计算；
- 刷新响应里的 `domain` 会覆盖账号保存的域名并用于后续请求；自定义域名只接受公网 HTTPS 主机名（内网 / IP / 非 HTTPS 会被拒绝）；
- 余额：国际版签到后与点行内「刷新」时会查询总剩余积分与**最近过期日期**，列表余额列显示总积分并在下方标注 `YYYY-MM-DD 过期 N`，账户信息弹窗也会展示「最近过期」；余额接口全部失败时保持原值或显示 `—`，不会拿累计值冒充余额；
- 国内版与原有行为保持一致：余额列显示「无接口」，仍可刷新累计 / 连签。

### Qoder：设备授权（国内版 / 国际版）

点「添加账号（国内版）」或「添加账号（国际版）」→ 在新窗口登录并确认授权 → Worker 轮询到结果后自动入库。

国内版走 `qoder.com.cn` + `openapi.qoder.com.cn`，国际版走 `qoder.com` + `openapi.qoder.sh`，两套账号各自授权、各自签到。国际版为**实验性支持**：授权页打不开时先用国内版。

> **国际版必须配设备身份**：活动接口只对带 `Cosy-MachineToken` + `Cosy-MachineType` 的请求下发「每天领 100 Credits」；缺了会返回 200 但只有一条营销卡（控制台显示「今日没有签到活动，只有营销活动」）。
>
> 这两个值由本机 Qoder 的 UMID 组件生成，Worker 造不出来，需要配到环境变量里：
>
> ```powershell
> '{"account":"probe"}' | & "$env:LOCALAPPDATA\Programs\Qoder\resources\umid\runtime-info.exe" 3 --account-stdin
> Get-Content "$env:APPDATA\com.qoder.app.stable\auth.machine-id" -Raw
> ```
>
> 把输出的 `machineToken` / `machineType` / `machineCode` 填到 `QODER_MACHINE_TOKEN_INTL` / `QODER_MACHINE_TYPE_INTL` / `QODER_MACHINE_CODE_INTL`，`auth.machine-id` 填到 `QODER_MACHINE_ID_INTL`（可选）。环境号 `3` 是国际版桌面端、`0` 是国内版桌面端，不能混用；客户端升级后活动仍不下发时，可用 `QODER_CLIENT_VERSION_INTL` 覆盖默认的 `0.4.8`。设备身份是机器级的，同一台机器每天只能有一个账号领取。
>
> 不想配环境变量也可以：Qoder 面板点「设备身份」，把同样的三个值粘进去保存（加密存 KV，优先于环境变量；点「清除」可回落到环境变量）。

### MiniMax Code：官方 OAuth 设备码

在 MiniMax Code 面板右侧选择**国内版**或**国际版**，点「设备码授权添加账号」→ 新窗口打开官方验证页（页面同时显示 `user_code`）→ 用要签到的 MiniMax 账号登录并确认授权 → Worker 轮询到令牌后自动保存账号。不需要本机安装客户端，也不用抓包。

- **站点**：国内版走 `account.minimax.cn` + `agent.minimax.cn`（旧域名 `agent.minimaxi.com` 自动兜底）；国际版走 `account.minimax.io` + `agent.minimax.io`。
- **OAuth**：设备码 + PKCE（`client_id=mcode-public`、`scope=agent.default`、`audience=agent-backend`）。`accessToken` 约 1 小时过期，`refreshToken` 单次轮换——每次签到前自动续期并立刻加密写回 KV；续期失败（如 `invalid_grant`）会标记「令牌失效」，删除后重新授权即可。
- **签到规则**：7 天一轮，每日 400 积分，连签第 4 / 7 天为 1000 积分（以签到面板实际下发为准）；列表显示连签天数、本次到账与累计领取。
- **请求签名**：状态与领取接口需要 `timezone_id=Asia/Shanghai` 与固定查询串，并携带 `x-timestamp` / `x-signature` / `yy` 三个 MD5 签名头；Worker 内置纯 JS MD5 实现，无需开启 `nodejs_compat`。如果签名版被上游拒绝，会自动降级为仅带 `Authorization` + `timezone_id` 的精简请求兜底。
- **注意**：社区反馈同一账号在桌面端与云端同时自动续期时可能互相顶掉授权；如果同时使用 MiniMax Code 桌面端，建议小心观察登录态是否互踢。

### 豆包 / 豆包工作：短信验证码 / 扫码登录 / Cookie 查询，桌面端参数对齐

1. **手机号验证码登录（纯 HTTP）**：控制台 → 豆包 → 选好备注 / 类型（豆包个人号 / 豆包工作）→ 输入 11 位手机号 → 点「发送验证码」→ 输入收到的短信验证码 → 点「验证码登录添加」→ Worker 自动完成登录并保存账号。
   - 协议走 `accounts.doubao.com` 官方 passport SDK：`GET /passport/safe/csrf_token/?aid=497858&account_sdk_source=web` 取 CSRF 与 Cookie → 签名 `POST /passport/web/send_code/`（body 里 `mobile` / `type` 做 XOR 混淆，query 带 `qs` / `sign`，`sign` 为 query + body + `app_key` 的 SHA-256）→ 签名 `POST /passport/web/sms_login/`（`code` / `mobile` 做 XOR 混淆）→ 跟随 `redirect_url` 逐跳收集 `Set-Cookie`（`sessionid` / `sessionid_ss` / `sid_tt`），再复用添加账号逻辑保存。
   - 发送验证码后前端会按上游 `retry_time` 做倒计时；验证码错误可保留会话重试，过期后重新发送即可。
   - 如果上游返回风控/图形滑块（`1104/1105/1402/4037/4038`、`captcha`、`verify_decision`）、零信任环境校验 `2156`、强制扫码 `2191` 或多子账号 `1454`，会明确提示改用下方扫码登录；Cloudflare 出口 IP 可能比家宽更容易触发风控。
2. **扫码登录（备选）**：选好备注 / 类型 → 点「扫码登录添加账号（备选）」→ 用手机「豆包」App 扫一扫并确认登录 → Worker 自动收集完整 Cookie 并保存账号。
   - 同样走官方 passport 协议：`GET /` 暖会话拿 `ttwid` → `GET /passport/safe/csrf_token/?aid=497858` 取 CSRF → `GET /passport/web/get_qrcode/?next=...&aid=497858` 出码 → 轮询 `GET /passport/web/check_qrconnect/` 状态（`new` / `scanning` / `confirmed` / `expired`）→ 确认后跟随 `redirect_url` 逐跳收集 `Set-Cookie`。
   - 二维码有效期约 2–3 分钟，过期后点「刷新二维码」重新获取即可。
3. **手动粘贴 Cookie**：也可以浏览器登录 `https://www.doubao.com/chat/`，F12 → Network 复制完整 Cookie（必须含 `sessionid` 或 `sessionid_ss`），粘贴后点「粘贴 Cookie 添加」。
4. 添加时会做一次只读探测，默认**只查询不领取**；要自动领取，点账号行的「自动领取」并确认风险。

> 豆包电脑版 2.36.x 的每日签到走 `pc_incentive_task_mvp_v3` 活动：Worker 直接调用 `/alice/ug/campaign/v3/detail/`（不再依赖经常返回空活动组的 `/alice/user/launch`），请求按抓包得到的桌面端参数对齐：`aid=582478`、`version_code=20800`、`pc_version=2.36.10`、`runtime_version=3.46.3`、`chromium_version=147.0.7727.149`、`SamanthaDoubao/2.36.10` UA，并按账号派生稳定的数字 `device_id` / `fp=verify_<device_id>`。
>
> 实测只带 Cookie 里的 `sessionid` 即可查询和领取每日签到（+200 额度，周一翻倍）；`/alice/ug/campaign/landing/checkin` 是幂等接口，重复提交返回 `idempotent=true` 不会重复累计。返回 `710010702` 多为每日开放窗口未到（开放时间逐日漂移，常在中午前后）或请求风控，Worker 会回读详情确认，未到账时只做 10 分钟节流后重试，不再锁死整天。飞书企业号可能不参与活动；Cloudflare 出口不在中国大陆时，活动可能不可见。

## 三、控制台

![签到控制台：可折叠侧边栏、账号数据表与扫码登录卡片](docs/images/screenshot-console.png)

左侧「平台」导航切换 Trae / WorkBuddy / Qoder / 豆包 / MiniMax Code / 积分统计，桌面端可以收成 64px 图标栏，移动端自动变成底部 tab 栏；「管理」里放通知、备份、登录设备与全局启停。顶栏「今日已签」是五个平台合计（豆包无活动等 inactive 账号不计入分母）；「全部签到」五个平台一起跑；侧边栏与底部导航上的数字是当日已签数。

界面零前端依赖、纯手写 CSS，支持深浅色（默认跟随系统，可用顶栏按钮手动切换）与三档响应式：桌面端侧边栏、≤900px 抽屉 + 底部导航、≤640px 弹窗改为底部弹层。

![Qoder 标签页：设备身份、地区标签、账号表与右侧添加卡片](docs/images/screenshot-console-qoder.png)

### 签到策略：已签就跳过

| 按钮        | 行为                                       |
| --------- | ---------------------------------------- |
| 立即签到 / 全部签到 | **智能模式**：今天已签、冷却中的账号直接跳过，不再请求平台          |
| 行内「签到」    | 只签这一个账号；今天已签会跳过（按钮置灰）                    |
| 行内「重签」    | **强制**：忽略「今日已签」，重新提交一次                    |
| 平台「强制重签」  | 同上，作用在这个平台的全部账号，会弹一次确认                   |

「智能模式」在服务端做两层判断：先看本地记录（`lastOkDate` 是不是今天），没记录再调一次**只读**的状态接口；状态确认已签就直接收工，不会去提交 claim。这样既不会重复签到，也不会因为重复提交把账号送进限流。

### 状态含义

| 标签      | 含义                       |
| ------- | ------------------------ |
| 已签      | 今天签上了，下方显示到账金额           |
| 今日未签    | 还没跑，或还没到定时时间             |
| 无可领     | 接口通了但没有可领项，下方一行写明接口返回了什么 |
| 限流 N 分钟 | 服务端限流，已按账号冷却，到点自动重试      |
| 待确认     | 提交成功但没收到回执，下一轮再查         |
| 待开放     | 豆包返回 `710010702`（开放窗口未到 / 风控），10 分钟后自动重试 |
| 无活动     | WorkBuddy 国际版状态接口返回 `active=false`，当前账号没有签到活动 |
| 签到失败    | 请求出错，下方显示原因              |
| 令牌失效    | 登录态失效（改过密码、在别处登出），删掉重新添加 |

### 账号启停（三个层级）

- **全部启用 / 全部停用**（侧边栏「管理」或移动端「更多」）：作用于五个平台的所有账号。
- **平台「全部启用 / 全部停用」**（每个平台操作栏）：只作用于该平台。
- **行内「启用」开关**：只作用于单个账号。

停用是持久化的账号字段；下一次批量签到、Cron、平台「立即签到」都会过滤掉它，手动单账号签到也会返回「账号已停用」。顶部的「今日已签」分母、侧边栏平台计数都不再包含停用账号。批量启停本质上是逐个更新 `enabled`，账号多时会慢一点，但之后签到不再产生额外开销。

### 搜索与分页

每个平台列表上方有搜索框，按备注、账号 ID、状态、错误信息、地区/类型过滤；列表每页 20 个，底部有上一页/下一页。搜索和页码按平台分别保存，切换平台不会丢。点表头可按备注 / 启用 / 状态 / 本次 / 累计 / 余额 / 上次运行排序，排序作用于**全量数据**（先排序再分页），排序键取原始字段而不是显示文案；窄屏表头被隐藏时，用搜索框旁边的「排序」下拉框。清空搜索即可恢复完整列表。

### 备份与恢复

顶栏「备份」打开加密备份窗口：

- **导出**：输入至少 12 个字符、且包含两类字符（字母 / 数字 / 符号）的备份口令，或点「随机生成」拿一个 24 位随机口令，下载 `signin-backup-YYYY-MM-DD.json`。文件包含完整账号凭据，但整体用 PBKDF2-SHA256 + AES-GCM 加密，响应里不会出现明文令牌/Cookie。
- **导入**：选择备份文件、输入同一口令（至少 6 个字符，历史 8 位口令备份仍可导入）。会先做一次**只读预览**（将新增 / 覆盖 / 跳过 / 失败各多少），确认后才分批写入；每批 20 条，前端按游标循环，避免单次调用超过 KV 操作数上限。首批解密后服务端会把明文包用服务端密钥加密暂存 15 分钟，后续批次只带 `importId`，不再重复上传整包与重复 PBKDF2。导入在**账号锁内合并**（`kit.importAccount`）：凭证字段以备份为准，本地较新的运行状态 / 积分 / 备注 / 启停状态默认保留，metadata 与去重索引一起写；**被删除（tombstone）的账号默认跳过不复活**，显式传 `allowRestoreDeleted:true` 才会清墓碑恢复；显式传 `overwriteMeta:true` 才用备份覆盖元信息。重复导入同一份备份是幂等的。备份不依赖 `MASTER_KEY`，可以导入到另一套部署。
- KDF 迭代次数：导出默认 60,000（免费版每次调用只有 10ms CPU，再高易 1102），可配置上限 100,000；导入端放宽到 2,000,000（兼容更高迭代次数的备份，超过仍拒绝；属已登录可信入口）。
- 口令丢了备份无法恢复；备份文件也不要在不受信任的地方保存。


> 备注名优先取账号昵称，取不到时是 `Trae-xxxx` 这类占位名。点名字或右边的铅笔可以就地改名。
>
> 「累计」通常是本工具自己记的领取量，不是官网余额（WorkBuddy 国际版的官方总余额单独显示在「余额」列）。
>
> 列表里「本次 / 累计 / 余额」三个数口径不同：本次是今天到账，累计是这个账号累计领到，余额是平台账户剩余额度。**Trae 与 WorkBuddy 国际版有余额接口**；WorkBuddy 国内版 / Qoder 的余额列显示「无接口」；豆包只有活动数据里带余额字段时才显示。每行操作里的「查余额」是只读查询，查到的新值会写回记录，刷新页面也还在；WorkBuddy / Qoder 这枚按钮叫「刷新」：WorkBuddy 国际版会同时刷新连签/累计、总积分余额与最近过期日期，国内版只刷新累计/连签。
>
> WorkBuddy 的 `total_credits` 是**累计获得**（连签天数 × 每日奖励，例如 24 天 × 100 = 2400），不是余额；国际版余额来自积分包汇总接口，显示在单独的「余额」列，并在下方标注最近一次过期日期与过期积分。
>
> Trae 的「本次」不是 `status.credits`（那是活动展示值，实测免费号也会返回 150+50=200），而是用**签到前后可用积分的差额**算出来的实际到账：免费号通常 100、会员 200。账号名后面的「免费 / 会员」小标就是按最近一次实际到账推断的（≥200 按会员，100/150 按免费）。旧版本按展示值推算的 200 会显示「待核对」并在下次运行作废，不再当真。余额仍是客户端同源的用量汇总（总额度 − 已用）。

### 积分统计

「积分统计」标签页把每次签到的结果按天记下来，纯前端 SVG 画图，不引任何图表库：

- **KPI**：今日、区间合计、日均、最佳单日、连续签到、成功率
- **趋势图**：近 7 / 15 / 30 天（后端强制钳制 1–30 天），按平台堆叠的柱状图，鼠标悬停看当天明细
- **平台占比**：环形图，区间内五个平台各占多少
- **账号排行**：谁领得最多、成功/失败天数
- **导出 CSV**：把逐日数据下载下来，自己再做透视；列跟随图例筛选，筛了哪个平台就只导出哪个平台

统计只读 KV 里的 `<platform>:stat:YYYY-MM-DD` 按天记录、跨平台月度聚合 `stat:all:YYYY-MM`（旧版的 `stat:all:YYYY-MM-DD` 日聚合键已不再写入；30 天查询最多读 2 个月度键，最近 3 天还会额外比对分平台日键按 `__at` 取新）、锁冲突 delta `<platform>:statd:*`（合并成功后清理）以及旧版 `<platform>:stat:YYYY-MM` 整月键（仅月份内存在未命中月度聚合的日期时惰性回读），**不会额外调用平台接口**，所以打开统计页不消耗签到配额，也不会触发风控。记录里只有状态、到账、余额、备注，不含任何令牌。部分键读取失败或月度聚合损坏时结果会标 `partial` 并附 `warning`，且不会写入 2 分钟缓存。

> 「已签但没有新增到账」记 0 分，所以趋势图反映的是**实际到手**，不是「签了几次」。

### 数据与安全边界（需要知晓）

- **账号令牌是加密的**（AES-GCM，密文与 KV key 绑定，包括国际版导入的 `X-Refresh-Token` 与轮换后的令牌）；但列表用的 KV metadata 里保存了备注、状态、余额、错误摘要等公开字段，方便免解密渲染。不要把令牌粘进备注，也不要把错误摘要当敏感信息处理。
- **旧版 v1 密文仍可读取**，打开列表时会在账号锁内把旧记录渐进迁移为带 AAD 的 v2，并补全 metadata：单次最多解密 20 条旧记录（配置了 `MASTER_KEY_OLD` 时自动降为 8 条），实际重写迁移每次最多 10 条（轮换期 5 条），超出部分先标记 pending 隐藏、下次打开列表继续。迁移在锁内重读后写回，不会覆盖并发签到刚更新的令牌。
- **退出登录是全局吊销**：所有设备/浏览器的会话都会失效；isolate 缓存 15 秒，叠加 KV 跨边缘传播最坏约 1 分钟内全边缘生效。
- **Bark 服务器只做字面量私网校验**，没有解析 DNS。公网域名解析到内网属于已知限制；Bark 地址只有管理员能配置。
- **更换 `MASTER_KEY` 必须走轮换流程**：先把旧密钥写入 `MASTER_KEY_OLD`，部署新密钥后用 `/api/maintenance/rekey` 迁移，确认全部成功再删除旧密钥；直接替换会导致旧账号记录无法解密。

### 免费版 CPU 与账号规模

Workers 免费版每次调用只有 **10ms CPU 时间**（网络等待不计），付费版默认 30 秒。本工具的 CPU 主要花在：Trae 设备签名的 ECDSA（私钥导入已缓存）、首次列表把旧 v1 记录迁移为 v2（每轮最多解密 20 条、重写 10 条，轮换期 8/5 条）、30 天统计聚合、以及账号/令牌的加解密。

账号少、只做日常签到时免费版通常够用；账号多、首次打开列表触发迁移、频繁强制重签或查看 30 天统计时更容易触顶。遇到 `1102 Worker exceeded CPU time limit` 时，可以升级 Workers Paid，或先把 `RUN_BATCH_SIZE` 调小（如 4）、统计只看 7 天、分几轮完成迁移。

#### 免费版 / 付费版 KDF 迭代次数对照

| 变量 | 默认值 | 允许范围 | 免费版（10ms CPU）建议 | 付费版（30s CPU）建议 |
| --- | :---: | :---: | --- | --- |
| `KDF_ITERATIONS` | 100,000 | 10,000–200,000 | 仅在未配置 `INTERNAL_SECRET` / `SESSION_SECRET`、回退使用 `ADMIN_TOKEN` 时参与冷启动派生；无法补齐独立密钥时先设 `KDF_ITERATIONS=30000` | 保持默认 100,000；补齐独立密钥后该回退路径不再使用 |
| `BACKUP_KDF_ITERATIONS` | 60,000 | 10,000–100,000（导入端兼容至 2,000,000） | 建议保持 60,000；导出/导入仍报 1102 时降到 30,000 | 可提高到 100,000 增强备份口令抗爆破强度 |

> `/api/version` 会对非法数字、越界值以及密钥缺失回退给出 `warnings`；改完变量后登录控制台点「版本/自检」即可确认当前生效值。

#### 账号规模与免费版配额对照

| 账号数（每平台） | 每日 KV 写（估算） | 每日 KV 读（估算） | 单次调用子请求峰值 | 免费版结论 |
| :---: | :---: | :---: | :---: | --- |
| ≤ 20 | ≈ 160–220 | ≈ 400–700 | ≈ 30–45 | ✅ 宽裕 |
| 21–50 | ≈ 350–500 | ≈ 1,000–1,600 | ≈ 50（分片） | ⚠️ 写配额接近一半，建议按需升级 |
| 51–100 | ≈ 700–950 | ≈ 2,000–3,000 | ≈ 50（分片） | ⚠️ 接近 1,000 写/天上限，建议 Workers Paid |
| 101–190 | ≈ 1,000+ | ≈ 3,500+ | ≈ 50（分片） | ❌ 超出免费版 KV 写配额 |
| > 190 | > 1,000 | > 4,000 | ≈ 50（分片） | ❌ 必须 Workers Paid |

说明：
- **KV 写**：每账号每天约 7 次（签到结果与令牌落盘 + 日统计桶 + 月度聚合 `stat:all:YYYY-MM` + 月度成功位图，Qoder 略多）；`recordStats` 已做幂等比对，无变化不写 KV。批量启停约 10 次 KV 操作/账号（一次性操作，已改为游标分批）。
- **固定开销**：每次分步任务每步都有锁、任务快照、统计与通知 pending 的读写，一个 10 步任务累计固定写可达数百次；`/api/jobs/<id>` 轮询只读快照。Cron 3 条 + 每 2 分钟恢复型 Cron 只在有未完成任务时才写 KV。
- **KV 读与其它每日配额**：每次列表加载（metadata 已就绪、无冷缓存）约 7 次读 + 1 次 `list`；统计页 30 天约 150–200 次操作（并发上限 5）。免费版每天还有 **1,000 次 `delete` 与 1,000 次 `list`** 上限，同一键 **每秒最多 1 次写**（超出会重试等待，账号锁与统计锁已尽量错开）。
- **子请求与调用次数**：单次 invocation 外部子请求 50 次、Worker 调用最多 32 次（`SELF` 分片也计入）；分片预算不足时剩余账号标 `busy` 留到下一轮，不靠 `ignoredIds`（`/api/run-batch` 只用它交还未处理的多余 ID）。本地兜底会按剩余外部子请求预算截断本分片账号数，超出部分同样留到下一轮。
- **免费版 KV 配额**：1,000 次写/天，100,000 次读/天。写配额是主要瓶颈。

### 运行日志

签到结果、批量运行汇总、Cron 开始/结束、自请求回退、统计键损坏等关键路径会输出**单行 JSON 日志**，例如：

```json
{"ts":"2026-12-10T12:00:00.000Z","level":"info","event":"signin.result","platform":"qoder","account":"a1b2","state":"checked","ms":1830}
```

在 Cloudflare Worker 详情页的 **Logs** 里按 `event`、`platform`、`state` 搜索即可。日志文本会经过脱敏，不会包含令牌、Cookie、密码或环境变量密钥；`LOG_LEVEL=silent` 可完全关闭。

### 运行指标（可选）

绑定 Analytics Engine 后，签到、批量运行、Cron、自请求回退、通知失败会写数据点；**不绑定就自动 no-op**，不占 KV 写配额。`wrangler.jsonc` 里给出了注释示例：

```jsonc
"analytics_engine_datasets": [
  { "binding": "METRICS", "dataset": "signin_metrics" }
]
```

字段约定：`index = 事件名`；`blob1 = 事件名`，`blob2 = 平台/范围`，`blob3 = 状态`；`double1 = 耗时 ms`，后续 double 按事件不同（运行事件是账号数/成功数/失败数，Cron 是通知失败数）。绑定后 `/api/version` 的 `metrics.enabled` 为 `true`。示例查询：

```sql
SELECT blob2 AS platform, blob3 AS state, count() AS n, avg(double1) AS avg_ms
FROM signin_metrics
WHERE timestamp > NOW() - INTERVAL '1' DAY
GROUP BY platform, state
ORDER BY n DESC
```

---

## 四、定时任务

> **分步任务（批量不再漏签）**：Cloudflare 在 HTTP 响应结束后只给 `waitUntil` 约 30 秒墙钟。以前「全部签到」和 `/cron` 把 5 个平台硬截断在 25 秒，排在后面的账号会被标成「忙碌」且不写签到结果，页面看着就是大量账号“今日未签”，手动单点却正常。
>
> 现在三种入口（`/api/run-all`、外部 `/cron`、Cloudflare Cron Trigger）统一走**分步任务**：
> - 任务状态存 KV（`system:job:<id>`），每一步最多约 20 秒（`JOB_STEP_BUDGET_MS` 可调），到点就把没跑完的账号干净地标成「留到下一轮」，不会误记失败；
> - 创建任务后由服务端**驱动循环**在本次 `waitUntil` 内连续推进多步（`/api/run-all` 最多约 25 秒，Cron 最多 4 分钟）；控制台前端每 2 秒只读轮询 `/api/jobs/<id>` 快照，**不承担推进职责**，刷新/关页都不影响任务；
> - 若本次调用结束时任务仍未完成（仍为 `running`），由 `*/2 * * * *` **恢复型 Cron** 继续推进已有 active 任务（不新建任务、不写 `cron:last`）；`GET /api/jobs/<id>` 只读，`POST /api/jobs/<id>/advance` 供运维/调试手动推进一步；
> - 定稿时逐个平台核对：已完成平台写结果，未获得执行机会的平台明确记为 `incomplete/error`，整体未完整时 `job.status='partial'`、`result.partial=true`、`result.missing` 列出缺失平台并附 `warning`，`system:cron:last.ok` 为 `false`（不再假成功）；通知先写 `notify:pending` 标记再尝试发送（6 秒超时），失败或被截断由后续 GET/advance 幂等补发；
> - 每一步会按步号轮换优先平台（避免固定顺序下后面的平台总被截断）；当天已经失败过的账号排在最后单独成片，不会再堵住其它账号；
> - 分片自请求（`SELF`）负责把账号拆分到独立 invocation 配额，账号锁始终保留；分片自记统计，父任务再幂等汇总；平台自请求通道不可用按平台/错误类型记录，本地兜底按剩余外部子请求预算截断账号数；
> - WorkBuddy 国际版改为先落盘「已签」再并行查余额（余额查询最多 8 秒、不重试、受本轮截止时间约束），查余额卡住不会再把签到结果拖没。
>
> 分片自请求需要能访问到自身：**远程部署必须绑定 `SELF`**（`wrangler.jsonc` 已内置），它不经过公网、不受 1042 / 同 zone 路由 / Access 影响，但仍计入 Worker 子请求与调用次数配额。未绑定时会退化为公网回环 `fetch(origin + path)`，Cloudflare 会以 1042 拒绝（`/api/version` 的 `selfRequest.binding=false` 与 `warnings` 会提示），系统仍能跑但每次 invocation 只会在本地接住 1 个分片（且按预算截断后继续减少），其余留到下一轮。登录控制台后也会自动记住站点 origin 作为 `WORKER_URL` 的兜底。

### 方式一：Cloudflare 自带的 Cron（推荐）

Cloudflare 的 Cron **只认 UTC**：

| 设置 | Cron         | 北京时间  | 作用       |
| -- | ------------ | ----- | -------- |
| 必设 | `10 0 * * *` | 08:10 | 五个平台各跑一遍 |
| 建议 | `40 0 * * *` | 08:40 | 失败账号自动补跑一轮（已签的跳过） |
| 可选 | `20 2 * * *` | 10:20 | 只补 Qoder（它的活动 10:00 后才下发） |
| 建议 | `*/2 * * * *` | 每 2 分钟 | 恢复型：只推进仍未完成的分步任务，不创建新任务（不要写进 `CRON_PLATFORMS`） |

配置位置：Cloudflare 控制台 → Workers → 你的 Worker → **Settings → Triggers → Cron Triggers → Add**。

> 换算：**北京 = UTC + 8**。签到接口幂等，多跑几次不会重复加分。
>
> 重试机制：每次上游请求遇到网络错误/5xx 会自动重试 1 次；鉴权失败会刷新令牌再提交 1 次。Trae 的 5xx 冷却 10 分钟、限流冷却 55 分钟、待确认冷却 12 分钟；WorkBuddy / Qoder / 豆包 / MiniMax Code 的限流冷却 30 分钟；豆包待确认当天不再重试。到点由下一轮 cron 自动补，08:40 那一轮专门兜底这类失败。

### 方式二：外部定时器

#### 1. 先设口令

Cloudflare 控制台 → Workers → 你的 Worker → **Settings → Variables and Secrets**，加一个：

| 变量名           | 类型     | 值                                        |
| ------------- | ------ | ---------------------------------------- |
| `CRON_SECRET` | Secret | 随便一串长随机字符串，比如 `openssl rand -hex 24` 的输出 |

> `CRON_SECRET` 现在是**必填**：不再回退用 `ADMIN_TOKEN`，这样定时器口令泄露了不会连带后台也被登进去。没配时 `/cron` 返回 500。

#### 2. 调用

口令只放在请求头里，避免进入 URL、访问日志和 Referer：

```bash
curl -X POST https://你的域名/cron \
  -H "X-Cron-Secret: 你的CRON_SECRET"
```

`?key=` 查询参数不再支持（会被拒绝）。如果调度器只能填 URL，请改用能自定义请求头的方案，或让脚本代为调用。

`/cron` 是**异步**的：鉴权通过后立即返回 `202 {"accepted":true}`，签到在后台按分步任务继续跑（外部调度器普遍 30~60 秒超时，同步等待会先断开）。每步约 20 秒，由本次请求的驱动循环（最多 4 分钟）连续推进；仍未完成时由 `*/2 * * * *` 恢复型 Cron 继续推进，直到所有平台都得到最终结果（或明确标为 missing/error）才写 `system:cron:last`（`ok` 仅在完整完成且无失败账号时为 `true`）。结果可以在控制台的统计页或 `GET /api/version` 的 `lastCron` 里查看。

> 没有配置 `WORKER_URL`、也没绑定 `SELF`、且管理员从未登录过控制台时学不到站点 origin：分片自请求不可用，本次调用只会在本地兜底处理少量账号，剩下的账号留到下一次 `/cron` 调用或恢复型 Cron 继续。所以外部调度器场景请务必配置 `WORKER_URL` 或 `SELF`，或先登录一次控制台。

#### 3. 接到各个调度器上

**Linux / macOS 的 crontab**（每天 08:10 北京时间）

```cron
10 8 * * * curl -s -X POST https://你的域名/cron -H "X-Cron-Secret: 你的CRON_SECRET" > /dev/null 2>&1
```

**Windows 任务计划**

先把调用命令保存成 `C:\signin\signin.ps1`：

```powershell
curl.exe -s -X POST https://你的域名/cron -H "X-Cron-Secret: 你的CRON_SECRET"
```

再注册每天 08:10 执行的任务：

```powershell
schtasks /Create /SC DAILY /ST 08:10 /TN "签到" /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\signin\signin.ps1"
```



#### 4. 返回什么

`/cron` 立即返回 `202 {"accepted":true}`；任务定稿后签到汇总写进 `system:cron:last`（通知也会用这份汇总），结构与下面一致：

```json
{
  "at": "2026-10-24 16:42:00 +08:00",
  "trae": { "accounts": 1, "checked": 1, "already": 0, "failed": 0, "results": [...] },
  "wb":   { "accounts": 1, "checked": 0, "already": 1, "failed": 0, "results": [...] },
  "qoder":{ "accounts": 2, "checked": 1, "already": 0, "failed": 1, "results": [...] }
}
```

各平台的 `results` 里每个账号带 `state` / `msg` / `lastCredit`。如果配了通知渠道，这里还会多一个 `notifyError`（仅当发送失败时出现）。

#### 5. 几个注意点

- **不会重复加分**：签到接口是幂等的，多调几次只是多跑几遍流程，已经领过的会显示「今日已签」。
- **同一次调用会并行跑五个平台（并发 2）**，每一步约 20 秒，账号多时自动分多步跑完（同一次请求最多推进约 4 分钟，之后交给恢复型 Cron）；外部调度器拿到 202 就可以断开，不需要等签到结束。
- **口令错了返回 401** `{"error":"口令不对"}`；没配任何口令返回 500。
- **`/cron` 走的是 `force=false`**：账号在冷却期内、或今天已签，会直接跳过，不会硬刷接口。想强制重试用控制台的「强制重签」按钮（它带 `force=1`），或调 `POST /trae/api/run?force=1`（`/wb/`、`/qoder/` 同理）。

---

## 五、签到结果通知

点顶栏「通知」打开配置，Telegram / QQ 机器人 / Bark / 邮箱四个渠道各自独立，填完点「发测试」就能立刻验证。

![通知设置：密钥字段只显示占位或“已配置”，不会回传明文](docs/images/screenshot-notify.png)

每轮跑完（定时任务或「全部签到」）推一条汇总，四个渠道各管各的，都不配就静默跳过。Telegram / QQ / Bark / 邮箱都可以勾选「只在失败时发」，全部成功就不推送，避免每天刷屏。

单平台「立即签到」和单账号「签到 / 重签」失败时同样会推送（之前只有定时任务和「全部签到」才会发，页面里点出来的失败不会通知）。同一账号同一天只推一次，反复点「重签」不会刷屏；08:40 的补跑轮次如果还是同一个账号失败，也不会再重复推。

### Telegram

1. 找 [@BotFather](https://t.me/BotFather) 发 `/newbot`，拿到 `123456:ABC...` → 填 **Bot Token**
2. 先给你的 bot 发一条消息，再打开 `https://api.telegram.org/bot<token>/getUpdates`，找 `"chat":{"id":123456789}` → 填 **Chat ID**

### QQ 官方机器人

到 [q.qq.com](https://q.qq.com) 建一个机器人，拿 **AppID** 和 **AppSecret** 填进页面。

**OpenID 用一个本机脚本拿**，不需要域名、不需要备案：

```bash
curl -O https://你的域名/qq/openid-helper.mjs && node openid-helper.mjs <AppID>
```

下载后建议校验脚本完整性：Windows 用 `certutil -hashfile openid-helper.mjs SHA256`，macOS / Linux 用 `shasum -a 256 openid-helper.mjs`，结果应与 `https://你的域名/qq/openid-helper.mjs.sha256` 返回的摘要一致（页面里也会显示摘要）。

运行后按提示输入 AppSecret（输入不回显），不要把 AppSecret 写在命令行里，否则会留在 shell 历史和进程列表。

（弹窗里有 **Windows / macOS·Linux** 切换，两条命令都按你当前系统准备好，点「复制」即可。Windows 用 `curl.exe`（PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，不认 `-O`），macOS / Linux 用 `curl`。）

脚本会连上 QQ 的 WebSocket 网关，等你 60 秒——这期间用手机 QQ 给机器人发一条私聊消息，它就会把 `user_openid` 打印出来，然后自己退出。复制那串填进页面，保存。

> QQ 官方对「主动消息」有严格频次限制：默认每天最多发 3 条，超过后当天自动跳过；需要调整时改环境变量 `QQ_DAILY_LIMIT`。页面里也有「沙箱环境」开关，对应 `QQ_SANDBOX`。

### 通知长什么样

```
📋 签到完成 · 10-24 13:55
Trae  ✅ 1/1
   · 我的号 领取成功 +50 积分
WorkBuddy  ✅ 0/1 · 已签 1
Qoder  ⚠️ 1/2 · 失败 1
   · 备用号 没有可领取的活动
```

通道全部失败不影响签到结果，错误只会记在接口返回的 `notifyError` 里。

---

### 通知环境变量（可选，作为 UI 配置的默认值）

| 渠道 | 变量 |
| --- | --- |
| Telegram | `TG_BOT_TOKEN`、`TG_CHAT_ID`、`TG_ONLY_ON_FAILURE` |
| QQ 机器人 | `QQ_APP_ID`、`QQ_APP_SECRET`、`QQ_OPENID`、`QQ_SANDBOX`、`QQ_ONLY_ON_FAILURE` |
| Bark | `BARK_KEY`、`BARK_SERVER`、`BARK_SOUND`、`BARK_GROUP`、`BARK_ONLY_ON_FAILURE` |
| Cloudflare Email | `CF_EMAIL_ACCOUNT_ID`、`CF_EMAIL_API_TOKEN`、`CF_EMAIL_FROM`、`CF_EMAIL_FROM_NAME`、`CF_EMAIL_TO`、`CF_EMAIL_ONLY_ON_FAILURE` |

UI 保存的配置优先于环境变量；密钥类字段在 UI 中只显示“已配置”，不会回传明文。Bark 服务器只允许公网 https，通知请求拒绝跟随重定向。

---

## 六、常见问题

| 现象                                     | 处理                                        |
| -------------------------------------- | ----------------------------------------- |
| 提示 `未配置 ADMIN_TOKEN` / `缺少 MASTER_KEY` | Secret 名字要**完全一致**，区分大小写                  |
| 提示 `MASTER_KEY 必须是 32 字节`              | 重新生成，确认 44 字符且以 `=` 结尾                    |
| 提示 `未绑定 KV`                            | KV 绑定名必须**完全等于** `KV`                     |
| 列表是空的                                  | 还没加账号，或 cron 还没到点                         |
| Trae 扫码后停在「无法访问此网站」                    | 正常，官网只回送 127.0.0.1，复制地址栏整段链接回来粘           |
| 粘贴后报「没找到 authCodeInfo」                 | 复制时漏了 `?` 后面的部分，重新全选地址栏                   |
| Trae 显示「限流 N 分钟」                       | 服务端限流，等冷却结束自动重试；再加一轮 cron 更容易补上           |
| Qoder 显示「无可领」                          | 看下面那行诊断：`返回 0 条` 多为当天没活动，`CLAIMED` 说明今天已领 |
| 删掉账号重新添加却直接是「已绑定」                      | 旧版本的问题，本版已修；已出现的点「解除绑定」重来                 |
| 一直没动静                                  | 检查 cron 是否配了，注意填的是 UTC                    |
| 令牌失效                                   | 改过密码或在别处登出，删掉账号重新添加                       |
| 统计页是空的                                 | 统计从这一版才开始记，之前的签到补不回来；跑一次签到就有数据            |
| 批量签到每次只成功 2~3 个、提示「分片自请求不可用」，或报 `Too many subrequests` | 远程没有可用的自请求通道：以前 `wrangler.jsonc` 没绑 `SELF`，分片自请求走公网回环被 Cloudflare 1042 拒绝，退化成父调用本地跑分片、很快打满 50 子请求，还会把正常账号误记成「签到失败」。本版已在 `wrangler.jsonc` 内置 `SELF` Service Binding + `global_fetch_strictly_public`（开了 Access 时必须用 `SELF`）；**重新部署后**看 `/api/version` 的 `selfRequest.binding` 应为 `true`，账号上旧的「子请求超限」失败状态点一次「立即签到」即可刷新 |
| 报 `1102 Worker exceeded CPU time limit`      | 免费版单次只有 10ms CPU；升级 Workers Paid，或调小 `RUN_BATCH_SIZE`、统计改看 30 天，见「免费版 CPU 与账号规模」 |
| 国际版账号一直「无可领」                           | 国际版活动按账号灰度开放，接口返回空就是没活动，不是脚本失败            |
| WorkBuddy 国际版一直显示「无活动」                  | 状态接口返回 `active=false`（客户端未升级到 5.12.5 / 活动未对该账号开放），不会提交签到；升级客户端或等待下一轮 |
| WorkBuddy 国际版签到消息是 `+25` 而不是 `+75`          | 加赠按当月累计天数触发（满 3 / 7 / 14 天加赠 50 / 50 / 100）；有加赠时会写明「含加赠 50」并按合并金额入账 |
| 国际版余额列显示 `—` 或点「刷新」仍为空                | 积分包余额接口暂时失败或该账号暂无积分包；失败时不会拿累计冒充余额，稍后再点「刷新」 |
| 国际版令牌导入提示刷新失败                          | 检查 `X-User-Id` 与 `X-Refresh-Token` 是否配对、域名是否正确、令牌是否已失效；重新抓包或改用扫码登录 |
| 国际版刷新后提示令牌失效                          | `refreshToken` 已被轮换或吊销，需要重新抓包导入 / 重新扫码；导入与签到都会立刻保存轮换后的新令牌 |
| 点「签到」提示今日已完成                           | 正常，智能模式会跳过已签账号；要重新提交就点同一行的「重签」            |

排障时可以看 Worker 详情页的 **Logs**；Qoder 的细节用 `GET /qoder/api/inspect?id=<账号id>` 看，它会返回接口实际给了几条、分别是什么类型。

---

## 七、说明

**安全**：KV 里存的是 AES-256-GCM 密文（每条记录独立 salt + IV，密钥由 `MASTER_KEY` 经 HKDF 派生）；账号记录从 v2 起把记录所在的 KV key 作为 AAD 绑进密文，旧 v1 记录仍可读，下次写回自动升级。接口不返回任何令牌；登录密码、Cron 口令、内部自请求口令三者分离（`ADMIN_TOKEN` / `CRON_SECRET` / `INTERNAL_SECRET`）。控制台登录成功后服务端只下发 12 小时 `HttpOnly; Secure; SameSite=Strict` 会话 Cookie，前端不保存任何令牌；`ADMIN_TOKEN` 只在 `/api/ping` 接受，普通管理接口只认会话 Cookie，`INTERNAL_SECRET` 只用于签发 `/<platform>/api/run-one` 与 `/api/run-batch` 的短时 HMAC 令牌；退出登录需要有效会话，会写全局吊销水位（KV 最终一致，跨边缘节点可能有最多约 60 秒延迟）。边界是：令牌在 Worker 内存里必然有一刻是明文，云端能看到什么取决于你是否信任它——介意就部署到自己账号下。

> 用 curl / 脚本调用管理接口时，先 `POST /api/ping`，body 为 `{"password":"你的ADMIN_TOKEN"}` 并保存返回的 Cookie（`curl -c cookies.txt`），后续请求带 `-b cookies.txt`。`ADMIN_TOKEN` 不再直接用于其它接口。

**限制**：五个平台的接口都是逆向得到的，客户端升级可能需要跟进适配；只做签到，没做成长期任务/兑换那套；扫码依赖官方登录页。Trae 国际版没有签到活动；WorkBuddy 国际版按 v5.12.5 协议适配（签到规则与 `active` 开关由服务端下发，积分仅当月有效），除扫码外还支持 `X-User-Id` + `X-Refresh-Token` 令牌导入，导入凭证会用同一套 AES-GCM 加密存储且不会回显到接口；Qoder 国际版为实验性支持；MiniMax Code 使用官方 OAuth 设备码与签到 MD5 签名，客户端升级可能改变查询串/签名协议，且与桌面端同时自动续期同一账号存在互踢授权风险；豆包走 Cookie 接入，默认只读查询，自动领取有作废当天额度的风险。

**关于「再多接几个平台」**：调研过一圈现成实现（[`Hiwoniu/agent-auto-signin`](https://github.com/Hiwoniu/agent-auto-signin)、[`88lin/workbuddy-auto-signin`](https://github.com/88lin/workbuddy-auto-signin)、[`wallechfox/Trae-Checkin`](https://github.com/wallechfox/Trae-Checkin)），结论是：即梦、魔搭、WPS 灵犀、百度 DuMate 这些平台**没有可用的网页/设备授权登录**，成熟脚本全靠读本机客户端的 Cookie / 密钥串，或者起一个无头浏览器。Cloudflare Worker 里既没有本机磁盘也没有浏览器进程，硬接只能让用户把 Cookie 粘进来，既容易失效也不安全。能在 Worker 里跑通的，是「官方给了设备授权或扫码登录」的平台；豆包是唯一的例外——它只支持粘贴 Cookie，且默认只读查询，是否开启自动领取由用户自行承担风险。

**风险**：本项目为非官方工具，Trae、WorkBuddy、Qoder、豆包使用风险自负。建议只给自己的账号用，多账号大规模刷积分更容易触发风控。

---

## 八、开发与测试

环境：Node 22+（`node:test` + Miniflare 5），本地不需要真实账号。

```bash
npm install
npm run test:unit         # tests/unit：工具/加密/会话/统计/池/安全/共享管道
npm run test:integration  # tests/integration：Miniflare 真 KV + workerd + mock 上游
npm test                  # 顺序执行 unit + integration
npm run test:e2e:install  # 首次运行 E2E 前安装 Chromium 与 WebKit（Windows 下 WebKit 冒烟较慢）
npm run test:e2e          # Playwright 前端冒烟（登录/搜索/分页/启停/菜单/统计/侧边栏/底部导航；本机装了 WebKit 时自动追加 Mobile Safari 冒烟）
npm run test:e2e:webkit   # 只跑 Mobile Safari WebKit 冒烟（登录、账号列表、账号弹窗与踢设备确认文案）
npm run test:coverage:workerd  # 跑全量集成测试并在 workerd 内采集 V8 精确覆盖率，输出 `.coverage/workerd-report/summary.md`
npm run lint              # eslint worker.js tests + 页面 JS 独立 ESLint
npm run dev               # wrangler dev（需要先准备 .dev.vars）
```

`.github/workflows/test.yml` 会在 Node 22/24 上跑 `node --check`、`npm audit`（high+，官方 registry，不阻塞）、`npm run lint`、`npm run test:coverage`、`npm run test:integration`、`npm run check:bundle`，并单独跑一个 Playwright E2E job；`.github/dependabot.yml` 每周检查 npm devDependencies 与 GitHub Actions 版本。页面 JS 仍是模板字符串，但 `scripts/lint-page.mjs` 会先把它落盘再用 `eslint.page.config.mjs` 检查重复声明、`const` 重赋值、重复键与未使用变量（已升为 error）等历史白屏根因；后端 eslint 的 `no-unused-vars` 已启用 `args: after-used`。

E2E 不启动 wrangler、不连 KV：`tests/e2e/server.mjs` 直接把 `PAGE_HTML` / `PAGE_CSS` / `PAGE_JS` 端出来，所有 `/api/*` 由用例 mock。覆盖登录、21 个账号的分页、搜索、启停 switch、行菜单改名/删除、单账号/平台签到、通知弹窗、统计页以及桌面端排序下拉框 / 操作列可见性等响应式回归；失败时保留截图与 trace。本机已安装 WebKit 时全局 `test:e2e` 会自动追加 `webkit-smoke` 项目（iPhone 13 视口，验证登录、列表、账号弹窗与踢设备确认文案）；未安装时自动跳过，不阻塞本地与 CI。批量签到任务结果不完整、缺少平台或带 `warning` 时，页面会明确提示「全部签到未完整完成」并给出补跑提示。

> 本地跑集成测试请**不要并行启动两个 `npm run test:integration`** 或同时重复跑同一个 Miniflare 测试文件：Windows 上多个 `workerd.exe` + 回环代理高并发会出现瞬时 `fetch failed` 或清理挂起（测试脚本已加 `--test-timeout`，夹具 `dispose()` 5 秒超时保护）。

#### 改动控制台/接口前的安全自查清单

- **`innerHTML` 转义**：`PAGE_JS` 中所有 `innerHTML` 拼接的动态字段必须经过 `esc()`（或 `fmt()` / 数值格式化）再插入，接口返回的备注、错误信息、UA、会话标识等一律按不可信文本处理；纯静态占位落空态可直接使用。
- **源码与下发产物**：`PAGE_CSS` / `PAGE_JS` 在 `pageAssets()` 中下发前会做保守压缩（去注释、去缩进、折叠空白，保留换行与字符串/正则字面量）；修改前端时仍改可读源码，并运行 `npm run lint` 校验压缩后的页面 JS。
- **路由与响应头**：新增响应统一经 `securityHeaders()` 合并基线头，HTML 文档才叠加 CSP/COOP/CORP/Permissions-Policy；新增管理接口默认 `guardAdmin()`，公开入口必须在路由索引与文档中显式列出。
- **管理员第二因素**：控制台只有单管理员口令，公网多人使用场景建议在 Cloudflare 控制台给域名套一层 Cloudflare Access（或在可信网络内访问）。

集成测试使用 `tests/integration/helpers.mjs` 启动真实 workerd：KV 是 Miniflare 本地命名空间，Worker 对自身 origin 的 fetch 会回环到同一实例，上游请求通过 `outboundService` mock。已覆盖登录/登出/限流、静态资源与 CSP、五平台 list/rename/remove、统计聚合、通知合并与渠道发送、Cron/scheduled、Trae/WB/Qoder/豆包/MiniMax Code 单账号签到、MiniMax 设备码与 MD5 签名、删除并发竞态、SSRF/非法 region 等。测试按领域拆分，不在一个文件里。

workerd 真实覆盖率由 `npm run test:coverage:workerd` 采集：覆盖率模式下 `helpers.mjs` 改用显式三模块入口（`coverage-entry.mjs` + `coverage-start.mjs` + `worker.js`），在 workerd 内通过 `node:inspector` 的 `Profiler.startPreciseCoverage` 采集 V8 执行计数，每个 harness 在 `dispose()` 前把覆盖率写入 `.coverage/workerd/cov-*.json`；`scripts/coverage-workerd.mjs` 合并全部 dump，输出 `.coverage/workerd-report/summary.json` 与 `summary.md`（业务代码口径已排除 `PAGE_CSS`/`PAGE_JS`/`PAGE_HTML` 内嵌静态资源行，并额外给出全文件参考口径）。已有 dump 时可用 `node scripts/coverage-workerd.mjs --raw <dir>` 只重跑聚合。该模式仅用于本地覆盖率采集，不改变生产部署的兼容标志。

`worker.js` 末尾的 `__test` 导出只给测试用，不含任何密钥。

五个平台的账号存储、列表摘要、改名删除、单账号自请求、批量执行、每日统计和模块路由都由同一个 `makePlatformKit` 提供，平台只描述自己的差异项（KV 绑定、HKDF info、签到函数、对外字段）。所以改一次并发/锁/鉴权逻辑，五个平台同时生效，不用再改五遍。

控制台页面的样式和脚本在源码里就拆成 `PAGE_CSS` / `PAGE_JS` / `PAGE_HTML` 三个常量（仍然只有一个 `worker.js`）：`/app.css`、`/app.js` 在 `pageAssets()` 中做保守压缩后返回，HTML 只留骨架和外部引用。静态资源带内容哈希版本号并长缓存，HTML 用 ETag 协商缓存；`/api/version` 的 `assetsVer` 是压缩后 CSS+JS 内容哈希，不用手工改 `BUILD` 也能确认线上资源是否最新。批量签到按 6 个账号一片（Trae 4 个）发分片自请求（父调用 2 片并发），每片各自拥有独立子请求配额；自请求通过 `SELF` Service Binding 直达本 Worker（不经过公网，但计入子请求与调用次数配额）；账号锁在单账号、分片和导入路径始终保留，降低并发轮换令牌的概率；分片自记统计（幂等去写，无变化不写 KV），父任务统一汇总。分片自请求不可用时每次 invocation 最多只在本地兜底 1 个分片，并按剩余外部子请求预算截断兜底账号数，其余账号标 `busy` 留到下一轮，且 invocation 级限制（Too many subrequests / 1102）不会被写成账号失败。

`/health` 和 `/qq/openid-helper.mjs` 是**刻意公开**的两个入口，不需要登录：前者只回一个 `ok`（不含版本与配置），给探针做存活检查；后者是纯脚本，AppSecret 由你在本机运行时输入，文件里没有任何密钥。其它 `/api/*` 只认会话 Cookie；内部 HMAC 令牌只用于 `/<platform>/api/run-one` 与 `/<platform>/api/run-batch`。

---

### 路由表（主要入口）

| 路由 | 方法 | 鉴权 |
| --- | --- | --- |
| `/health` | GET | 公开 |
| `/qq/openid-helper.mjs` | GET | 公开 |
| `/`、`/app.css`、`/app.js`、`/favicon.svg`、`/apple-touch-icon.png` | GET | 公开静态资源 |
| `/api/ping` | POST | `ADMIN_TOKEN` 或已有会话 |
| `/api/session` | GET | 会话 |
| `/api/logout` | POST | 会话（全局吊销） |
| `/api/stats?days=7\|15\|30` | GET | 会话（后端钳制 1–30 天） |
| `/api/run-all` | POST | 会话（返回 202 + `jobId`，后台驱动循环推进；前端只轮询 `/api/jobs/<id>` 只读快照） |
| `/api/jobs/<id>` | GET | 会话（纯只读快照；若任务已定稿且通知仍 pending，后台幂等补发一次通知） |
| `/api/jobs/<id>/advance` | POST | 会话，或内部 HMAC 令牌（`allowInternal`；运维/调试手动推进一步，不再用于自请求链） |
| `/api/notify` | GET/POST | 会话 |
| `/api/notify/test` | POST | 会话 |
| `/api/version` | GET | 会话 |
| `/cron` | POST | `X-Cron-Secret` |
| `/{platform}/api/list`、`rename`、`run` | GET/POST | 会话 |
| `/{platform}/api/remove` | POST | 会话（Trae 为 `/trae/api/accounts/remove`） |
| `/{platform}/api/run-one` | POST | 会话，或内部 HMAC 令牌（仅此路径） |
| `/{platform}/api/run-batch` | POST | 内部 HMAC 令牌（父调用分片用；会话也可调用） |
| `/{platform}/api/add`、`cookie`、`mode`、`import`（WorkBuddy 国际版令牌导入）、`login/*`（含豆包 `login/qr/start`、`login/qr/poll`、`login/sms/send`、`login/sms/verify`）、`machine*`、`inspect`、`info` | GET/POST | 会话 |

`platform` 取 `trae` / `wb` / `qoder` / `doubao` / `mm`。除 `/health`、`/qq/openid-helper.mjs`、静态资源和 `/cron` 外，所有接口都不接受 `INTERNAL_SECRET` 明文；只有 `/{platform}/api/run-one`、`/{platform}/api/run-batch` 与 `/api/jobs/<id>/advance` 接受内部 HMAC 令牌。

---

## 九、上游版本号与兼容性核对

上游接口会看「请求来自哪个客户端版本」。这些版本号都是抓包得到的写死值，**客户端一升级就可能失效**，所以集中放在 `worker.js` 顶部的 `UPSTREAM_VERSIONS`，改一处就够：

| 平台 | 用在哪 | 默认值 | 覆盖方式 |
| --- | --- | --- | --- |
| Trae | `x-app-version`、`ClientVersion`、`IDEVersion`、UA | `1.107.1` | 暂无环境变量，改 `UPSTREAM_VERSIONS.trae.ide` |
| Trae 扫码 | `x_app_version`、`plugin_version`、登录页 UA | `3.3.100` / `2.3.83560` | 同上 |
| Qoder | `cosy-version`（活动是否下发按它门控） | `0.4.8` | `QODER_CLIENT_VERSION` / `_CN` / `_INTL` |
| 豆包 | `aid` / `pc_version` / `runtime_version` / `chromium_version` / UA | `582478` / `2.36.10` / `3.46.3` / `147.0.7727.149` / `SamanthaDoubao/2.36.10` | 改 `UPSTREAM_VERSIONS.doubao`（`/api/version` 回显 `upstream.doubao`） |
| WorkBuddy | `X-Client-Version` / UA / `X-Request-ID` 等国际版客户端头 | `5.12.5` / CLI `2.181.0` | 改 `UPSTREAM_VERSIONS.wb`（`/api/version` 回显 `upstream.wb`） |
| MiniMax Code | `desktop_version` 查询参数与 MD5 签到签名 | `3.1.19` | `MINIMAX_DESKTOP_VERSION` |

线上跑的是哪一版、当前生效的上游版本号，用一个需要登录的只读接口就能看：

```bash
# 先登录拿 HttpOnly 会话 Cookie
curl -c jar -X POST https://你的域名/api/ping \
  -H 'Content-Type: application/json' -d '{"password":"你的ADMIN_TOKEN"}'
curl -b jar https://你的域名/api/version
```

返回里的 `build` 是页面版本，`assetsVer` 是 CSS+JS 内容哈希（部署后比对它即可确认前端资源已更新），`upstream` 是五个平台当前生效的客户端版本，`overrides` 列出各自的覆盖入口。

**失效症状对照**（都需要真实账号才能确认，本地单测只覆盖逻辑，不会连上游）：

| 现象 | 大概率原因 |
| --- | --- |
| Trae 签到返回 401/403 或突然 404 | `IDE_VERSION` 被服务端拒绝，或接口路径已改 |
| Trae 扫码页报「登录失败 · 网络错误」 | `client_id` / `OAUTH_APP_VERSION` 与官网不匹配 |
| Qoder 接口 200 但只有营销卡、没有「每天领 100 Credits」 | `cosy-version` 被门控，或设备身份 `QODER_MACHINE_*` 缺失 |
| 豆包返回 `710010702` 或签到被拒 | `pc_version` / `aid` 过旧、Cookie 失效、每日开放窗口未到，或账号被风控 |

改完版本号后重新部署，用 `/api/version` 确认新值生效，再拿一个真实账号点一次「签到」看结果。**没有真实账号环境时，这一步只能保持「未验证」状态，别把本地测试当成兼容性验证。**

