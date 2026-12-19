#Requires -Version 7.0
<#
.SYNOPSIS
    批量导入 WorkBuddy 国际版账号到自建 Worker 控制台（X-User-Id + X-Refresh-Token）。

.DESCRIPTION
    脚本先登录 Worker 拿到 HttpOnly 会话 Cookie，再逐个调用 POST /wb/api/import。
    Worker 会校验并刷新令牌、轮换 refreshToken，最后加密写入 KV；同一 uid 重复导入只更新原账号。

    账号格式：uid&refreshToken 或 uid&refreshToken&domain，多账号用 # 分隔（也支持换行分隔）。
    也可通过环境变量 WORKBUDDY_ACCOUNTS 提供，避免把凭证留在命令历史里。

    抓包获取凭证（简要步骤）：
      1. 抓包工具开启 HTTPS 解密（如 ProxyPin 默认 127.0.0.1:9099）；
      2. 退出 WorkBuddy 客户端后带代理环境变量启动：
         $env:HTTP_PROXY = "http://127.0.0.1:9099"
         $env:HTTPS_PROXY = "http://127.0.0.1:9099"
         $env:NODE_TLS_REJECT_UNAUTHORIZED = "0"
         & "C:\Program Files\WorkBuddyAI\versions\5.12.5\WorkBuddyAI-app.exe"
      3. 找到 POST https://www.workbuddy.ai/v2/plugin/auth/token/refresh；
      4. 从请求头复制 X-User-Id 与 X-Refresh-Token（若返回 200，优先复制响应体 data.refreshToken）。

.PARAMETER WorkerUrl
    Worker 部署地址，例如 https://signin-all.xxx.workers.dev。

.PARAMETER Accounts
    账号串：uid&refreshToken[&domain]#uid2&refreshToken2。不传时读取环境变量 WORKBUDDY_ACCOUNTS。

.PARAMETER Domain
    所有未单独指定域名的账号使用的默认域名，留空则使用 Worker 默认的 www.workbuddy.ai。

.PARAMETER LabelPrefix
    可选备注前缀。多账号时会自动追加 -1、-2…；留空由 Worker 自动生成备注名。

.PARAMETER AdminToken
    控制台登录密码。建议走环境变量 ADMIN_TOKEN 或运行时安全输入，不要直接写在命令行里。

.EXAMPLE
    $env:WORKBUDDY_ACCOUNTS = 'uid1&rt1#uid2&rt2#uid3&rt3&www.workbuddy.ai'
    $env:ADMIN_TOKEN = '你的ADMIN_TOKEN'
    pwsh ./scripts/import-workbuddy-intl.ps1 -WorkerUrl https://signin-all.xxx.workers.dev -LabelPrefix 'WB-Intl'

.EXAMPLE
    ./scripts/import-workbuddy-intl.ps1 `
        -WorkerUrl https://signin-all.xxx.workers.dev `
        -Accounts 'uid1&rt1' `
        -Domain www.workbuddy.ai
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^https://|^http://(127\.0\.0\.1|localhost)(:\d+)?(/|$)')]
    [string]$WorkerUrl,

    [string]$Accounts = $env:WORKBUDDY_ACCOUNTS,

    [string]$Domain = '',

    [string]$LabelPrefix = '',

    [string]$AdminToken = $env:ADMIN_TOKEN
)

$ErrorActionPreference = 'Stop'

function Get-MaskedUid {
    param([string]$Uid)
    if ($Uid.Length -le 2) { return '****' }
    if ($Uid.Length -le 8) { return $Uid.Substring(0, 2) + '****' }
    return $Uid.Substring(0, 6) + '****' + $Uid.Substring($Uid.Length - 4)
}

function Get-ErrorMessage {
    param($ErrorRecord)
    $msg = $ErrorRecord.Exception.Message
    if ($ErrorRecord.ErrorDetails -and $ErrorRecord.ErrorDetails.Message) {
        try {
            $body = $ErrorRecord.ErrorDetails.Message | ConvertFrom-Json
            if ($body.error) { return [string]$body.error }
        } catch {
            # 响应不是 JSON 时保持原始异常消息
        }
    }
    return $msg
}

function Read-AdminToken {
    param([string]$Value)
    if (-not [string]::IsNullOrWhiteSpace($Value)) { return $Value }
    $secure = Read-Host '请输入控制台 ADMIN_TOKEN' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

$base = $WorkerUrl.Trim().TrimEnd('/')
$parsedBase = [Uri]$base
$isLocalHttp = $parsedBase.Scheme -eq 'http' -and ($parsedBase.Host -in @('127.0.0.1', 'localhost', '::1'))
if ($parsedBase.Scheme -ne 'https' -and -not $isLocalHttp) {
    Write-Error '出于安全考虑，远程 Worker 地址必须使用 https://（仅本地 localhost/127.0.0.1 允许 http://）。'
    exit 1
}
$adminToken = Read-AdminToken -Value $AdminToken
if ([string]::IsNullOrWhiteSpace($adminToken)) {
    Write-Error '缺少 ADMIN_TOKEN：可通过环境变量 ADMIN_TOKEN 提供，或运行时输入。'
    exit 1
}

if ([string]::IsNullOrWhiteSpace($Accounts)) {
    Write-Error '缺少账号：请通过 -Accounts 或环境变量 WORKBUDDY_ACCOUNTS 提供，格式 uid&refreshToken[&domain]#uid2&refreshToken2。'
    exit 1
}

$normalized = $Accounts -replace "`r?`n", '#'
$entries = @(
    $normalized -split '#' |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ -ne '' }
)
if ($entries.Count -eq 0) {
    Write-Error '没有解析到有效账号。'
    exit 1
}

# 1) 登录：POST /api/ping，保存 HttpOnly 会话 Cookie
$session = $null
try {
    $pingBody = @{ password = $adminToken } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod -Method Post `
        -Uri "$base/api/ping" `
        -ContentType 'application/json; charset=utf-8' `
        -Body $pingBody `
        -SessionVariable session `
        -MaximumRedirection 0 `
        -TimeoutSec 30
    Write-Host "[+] 控制台登录成功：$base" -ForegroundColor Green
} catch {
    Write-Host "[x] 控制台登录失败：$(Get-ErrorMessage $_)" -ForegroundColor Red
    exit 1
}

# 2) 逐个导入：POST /wb/api/import
$total = $entries.Count
$ok = 0
$failed = 0
$index = 0

foreach ($entry in $entries) {
    $index++
    $parts = @($entry -split '&' | ForEach-Object { $_.Trim() })
    if ($parts.Count -lt 2 -or [string]::IsNullOrWhiteSpace($parts[0]) -or [string]::IsNullOrWhiteSpace($parts[1])) {
        Write-Host "[$index/$total] [-] 跳过：格式错误（应为 uid&refreshToken[&domain]）" -ForegroundColor Yellow
        $failed++
        continue
    }

    $uid = $parts[0]
    $refreshToken = $parts[1]
    $entryDomain = ''
    if ($parts.Count -ge 3 -and -not [string]::IsNullOrWhiteSpace($parts[2])) {
        $entryDomain = $parts[2]
    } elseif (-not [string]::IsNullOrWhiteSpace($Domain)) {
        $entryDomain = $Domain.Trim()
    }

    $label = ''
    if (-not [string]::IsNullOrWhiteSpace($LabelPrefix)) {
        $label = if ($total -gt 1) { "$($LabelPrefix.Trim())-$index" } else { $LabelPrefix.Trim() }
    }

    $masked = Get-MaskedUid $uid
    $payload = @{
        uid = $uid
        refreshToken = $refreshToken
    }
    if ($entryDomain) { $payload.domain = $entryDomain }
    if ($label) { $payload.label = $label }

    try {
        $body = $payload | ConvertTo-Json -Compress
        $result = Invoke-RestMethod -Method Post `
            -Uri "$base/wb/api/import" `
            -ContentType 'application/json; charset=utf-8' `
            -Body $body `
            -WebSession $session `
            -MaximumRedirection 0 `
            -TimeoutSec 60
        $resultDomain = if ($result.PSObject.Properties['domain']) { $result.domain } else { '' }
        $resultRegion = if ($result.PSObject.Properties['regionName']) { $result.regionName } else { '' }
        $resultLabel = if ($result.PSObject.Properties['label']) { $result.label } else { $masked }
        $domainText = if ($resultDomain) { " · $resultDomain" } else { '' }
        $regionText = if ($resultRegion) { $resultRegion } else { '国际版' }
        Write-Host "[$index/$total] [+] $masked 导入成功：$resultLabel（$regionText$domainText）" -ForegroundColor Green
        $ok++
    } catch {
        Write-Host "[$index/$total] [-] $masked 导入失败：$(Get-ErrorMessage $_)" -ForegroundColor Red
        $failed++
    }
}

# 3) 汇总
Write-Host ''
Write-Host "导入完成：成功 $ok / 失败 $failed / 共 $total" -ForegroundColor $(if ($failed -gt 0) { 'Yellow' } else { 'Green' })
if ($failed -gt 0) { exit 1 }
