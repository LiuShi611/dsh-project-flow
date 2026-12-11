# 把源码目录同步到 profile 的 node_modules 副本，然后热重载插件。
#
# 2026-12-11 起这一步不需要了：profile 里那个位置是目录联接（junction），直接
# 指向源码 D:\工作流\dsh-project-flow，改源码就是改插件。脚本留着是给两种情况
# 兜底：老机器上安装位还是复制件，以及 pnpm 重装把联接冲掉之后。
#
# 用法：  pwsh -File sync.ps1
#         pwsh -File sync.ps1 -Profile desktop

param(
  [string]$Profile = $(if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'desktop' }),
  [string]$Source = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'

$home_ = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$target = Join-Path $home_ "profiles\$Profile\node_modules\dsh-project-flow"

if (-not (Test-Path $target)) {
  throw "找不到已安装的副本：$target`n先在插件管理器里装一次，或确认 profile 名对不对。"
}

# 安装位是目录联接时，它本身就是源码，再拷一遍纯属自伤（会把源码覆盖成源码）。
$link = Get-Item $target -Force -ErrorAction SilentlyContinue
if ($link -and $link.LinkType) {
  Write-Host "安装位是 $($link.LinkType)：$target"
  Write-Host "  -> $($link.Target)"
  Write-Host '指向的就是源码，不需要同步。改完源码到插件管理器把 project-flow 关掉再打开即可。' -ForegroundColor Green
  return
}

Write-Host "源：  $Source"
Write-Host "目标：$target"

foreach ($file in @('index.js', 'package.json', 'cordis.patch.yml', 'icon.svg', 'LICENSE', 'README.md')) {
  $from = Join-Path $Source $file
  if (Test-Path $from) { Copy-Item $from (Join-Path $target $file) -Force }
}

# 根目录下所有 .mjs / .js 也要同步：evidence.mjs、watchdog.mjs、gate.mjs、prices.mjs、
# aesthetic*.mjs、domains.mjs、desktop.mjs、flow.schema.mjs、client.js 都在这一层。
# 以前只列了上面那六个文件，于是改了 evidence.mjs 之后副本还是旧的——症状是
# 「源码明明改了、插件行为没变」，一句提示都没有。0.13.4 那次就踩在这上面。
Get-ChildItem $Source -File | Where-Object { $_.Extension -eq '.mjs' -or $_.Extension -eq '.js' } | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $target $_.Name) -Force
}
foreach ($dir in @('locale', 'docs')) {
  $from = Join-Path $Source $dir
  if (Test-Path $from) {
    $to = Join-Path $target $dir
    New-Item -ItemType Directory -Force -Path $to | Out-Null
    Copy-Item (Join-Path $from '*') $to -Force
  }
}

# 拆成模块之后的目录。漏同步哪一个，插件会在 import 那一行直接起不来——
# 而且报的是「找不到模块」，看着像装坏了，其实是没拷过去。
$moduleDirs = @(
  'shared', 'state', 'config', 'persistence', 'snapshot', 'rollback',
  'checks', 'issues', 'runner', 'prompts', 'workspace', 'pricing',
  'http', 'commands', 'ui',
  # 0.13.0 之后加的：host 是 Codex 适配器，bin 是 CLI 入口。
  # 漏掉这两个，DSH 里照常能跑（index.js 不 import 它们），但 `flow` 命令
  # 和换宿主的入口在副本里就是空的——症状是「装了新版本但 flow 不存在」。
  'host', 'bin'
)
foreach ($dir in $moduleDirs) {
  $from = Join-Path $Source $dir
  if (-not (Test-Path $from)) { continue }
  $to = Join-Path $target $dir
  if (Test-Path $to) { Remove-Item $to -Recurse -Force }
  Copy-Item $from $to -Recurse -Force
}

$same = (Get-FileHash (Join-Path $Source 'index.js')).Hash -eq (Get-FileHash (Join-Path $target 'index.js')).Hash
if (-not $same) { throw 'index.js 校验和不一致，同步没成功。' }

# 模块目录也验一遍：文件数对上，才算真的拷全了
$missing = @()
foreach ($dir in $moduleDirs) {
  $from = Join-Path $Source $dir
  if (-not (Test-Path $from)) { continue }
  $srcCount = (Get-ChildItem $from -Recurse -File).Count
  $dstCount = (Get-ChildItem (Join-Path $target $dir) -Recurse -File -ErrorAction SilentlyContinue).Count
  if ($srcCount -ne $dstCount) { $missing += "$dir（源 $srcCount / 目标 $dstCount）" }
}
if ($missing.Count -gt 0) { throw "这些模块目录没拷全：`n  $($missing -join "`n  ")" }

Write-Host '已同步，校验通过。' -ForegroundColor Green
Write-Host '生效方式：到插件管理器把 project-flow 关掉再打开（会重新加载模块）。'
Write-Host 'locale / docs 的改动同步过去就生效，不用重载；index.js 和模块目录的改动必须重载。'
