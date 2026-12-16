# 一键拉取最新战绩并部署到线上站点
# 用法：双击 update-deploy.cmd（需已登录英雄联盟客户端）

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$SiteId = '37m25we1wl4hwclebkc'
$SiteUrl = 'https://swzwaschampion.traesite.cn'

function Write-Step($text) {
  Write-Host ""
  Write-Host "== $text" -ForegroundColor Cyan
}

function ConvertTo-Arg([string]$a) {
  if ($a -match '[\s"]') { return '"' + ($a -replace '"', '\"') + '"' }
  return $a
}

# 直接启动进程并接管输出流，避免 PowerShell 把子进程的 stderr 当成异常
function Invoke-Process {
  param([string]$FilePath, [string[]]$Arguments, [switch]$Stream)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = (($Arguments | ForEach-Object { ConvertTo-Arg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  $p = [System.Diagnostics.Process]::Start($psi)
  $errTask = $p.StandardError.ReadToEndAsync()
  $out = ''
  if ($Stream) {
    while (-not $p.StandardOutput.EndOfStream) {
      Write-Host $p.StandardOutput.ReadLine()
    }
  } else {
    $out = $p.StandardOutput.ReadToEnd()
  }
  $p.WaitForExit()
  return [pscustomobject]@{ Output = $out; Error = $errTask.Result; Code = $p.ExitCode }
}

# 1. 检查 Node
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[错误] 未找到 Node.js，请先安装。" -ForegroundColor Red
  exit 1
}

# 2. 查找部署 CLI（自动取已安装的最新插件版本）
$pluginRoot = Join-Path $env:USERPROFILE '.trae-cn\plugins\trae-remote-official\deployment'
if (-not (Test-Path $pluginRoot)) {
  Write-Host "[错误] 未找到部署插件目录：$pluginRoot" -ForegroundColor Red
  exit 1
}
$exe = Get-ChildItem -Path $pluginRoot -Directory |
  Sort-Object { try { [version]$_.Name } catch { [version]'0.0.0' } } -Descending |
  ForEach-Object { Join-Path $_.FullName 'skills\deployment\bin\win32-x64\trae-deploy.exe' } |
  Where-Object { Test-Path $_ } |
  Select-Object -First 1
if (-not $exe) {
  Write-Host "[错误] 未找到 trae-deploy.exe" -ForegroundColor Red
  exit 1
}

# 3. 拉取数据
Write-Step "拉取最新战绩"
$fetch = Invoke-Process -FilePath 'node' -Arguments @('fetch.mjs') -Stream
if ($fetch.Error -and $fetch.Error.Trim()) {
  Write-Host $fetch.Error.Trim() -ForegroundColor Yellow
}
if ($fetch.Code -ne 0) {
  Write-Host ""
  Write-Host "[失败] 拉取失败，请确认游戏客户端已启动并登录。" -ForegroundColor Red
  Write-Host "是否跳过拉取，直接用现有的 data.js 部署？(输入 Y 继续，其它键退出)" -ForegroundColor Yellow
  $ans = (Read-Host).Trim().ToUpper()
  if ($ans -ne 'Y') { exit 1 }
  Write-Host "将使用现有 data.js 部署（不含本次新对局），稍后可在客户端启动后重新拉取。" -ForegroundColor Yellow
}

# 4. 准备临时发布目录
$tempRoot = [System.IO.Path]::GetTempPath()
$src = Join-Path $tempRoot ('trae-deploy-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $src 'public') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'index.html') -Destination (Join-Path $src 'public\index.html')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'data.js') -Destination (Join-Path $src 'public\data.js')
Set-Content -Path (Join-Path $src 'exec.json') -Value '{}' -Encoding ASCII

try {
  # 5. 校验站点
  Write-Step "校验站点"
  $site = Invoke-Process -FilePath $exe -Arguments @('sites', 'get', '--site-id', $SiteId)
  if ($site.Code -ne 0 -or $site.Output -notmatch 'access_policy') {
    Write-Host "[失败] 站点校验失败。" -ForegroundColor Red
    if ($site.Output) { Write-Host $site.Output }
    if ($site.Error) { Write-Host $site.Error }
    if (($site.Output + $site.Error) -match 'MISSING_RUNTIME_CONTEXT|TRAE_PROJECT_ID') {
      Write-Host ""
      Write-Host "提示：部署 CLI 需要 Trae 的运行时环境，双击脚本时拿不到该上下文。请在 Trae 内让我部署，或直接在 Trae 的终端里运行本脚本。" -ForegroundColor Yellow
    }
    exit 1
  }

  # 6. 创建部署
  Write-Step "上传并部署"
  $timestamp = Get-Date -Format 'MM-dd HH:mm'
  $createArgs = @(
    'deployments', 'create',
    '--site-id', $SiteId,
    '--title', "战绩数据更新 $timestamp",
    '--description', "自动脚本部署 拉取最新灵活组排数据并发布 index.html 与 data.js 源目录 d 盘 lolCountingPage",
    '--type', 'static-web',
    '--source-dir', $src,
    '--execution-config', (Join-Path $src 'exec.json'),
    '--app-tags', '189'
  )
  $create = Invoke-Process -FilePath $exe -Arguments $createArgs
  if ($create.Code -ne 0) {
    Write-Host "[失败] 创建部署失败。" -ForegroundColor Red
    if ($create.Output) { Write-Host $create.Output }
    if ($create.Error) { Write-Host $create.Error }
    Write-Host ""
    Write-Host "提示：部署依赖 Trae 的登录环境。若在 Trae 外双击失败，请在 Trae 内运行，或直接让我部署。" -ForegroundColor Yellow
    exit 1
  }
  $createJson = $null
  try { $createJson = $create.Output | ConvertFrom-Json } catch { }
  if ($createJson -and $createJson.data -and $createJson.data.deployment_id) {
    $depId = $createJson.data.deployment_id
  } else {
    Write-Host "[失败] 未取得部署 ID，原始输出：" -ForegroundColor Red
    Write-Host $create.Output
    if ($create.Error) { Write-Host $create.Error }
    exit 1
  }
  Write-Host "部署 ID: $depId"

  # 7. 等待完成
  Write-Step "等待部署完成"
  $wait = Invoke-Process -FilePath $exe -Arguments @('deployments', 'wait', '--deployment-id', $depId)
  $waitStatus = $null
  try { $waitStatus = ($wait.Output | ConvertFrom-Json).data.deployment.status } catch { }

  if ($wait.Code -eq 0 -and $waitStatus -eq 9) {
    Write-Host ""
    Write-Host "部署成功" -ForegroundColor Green
    Write-Host "线上地址: $SiteUrl"
    Write-Host "已同步本次拉取的全部对局数据。"

    # 4.1 把刚部署的这份 data.js 记为线上基线，并清空 Gist 增量
    Write-Step "标记部署基线"
    $mark = Invoke-Process -FilePath 'node' -Arguments @('fetch.mjs', '--mark-deployed')
    if ($mark.Output -and $mark.Output.Trim()) { Write-Host $mark.Output.Trim() }
    if ($mark.Code -ne 0) {
      if ($mark.Error -and $mark.Error.Trim()) { Write-Host $mark.Error.Trim() -ForegroundColor Yellow }
      Write-Host "[警告] 基线标记或增量清空失败：线上只显示快照数据，下次拉取并刷新页面即可恢复。" -ForegroundColor Yellow
    }
  } else {
    Write-Host ""
    Write-Host "[失败] 部署未成功，最后输出：" -ForegroundColor Red
    if ($wait.Output) { Write-Host $wait.Output }
    if ($wait.Error) { Write-Host $wait.Error }
    Write-Host "可在 Trae 中查看部署日志，或让我排查。" -ForegroundColor Yellow
    exit 1
  }
}
finally {
  if (Test-Path $src) {
    Remove-Item -Recurse -Force $src -ErrorAction SilentlyContinue
  }
}
