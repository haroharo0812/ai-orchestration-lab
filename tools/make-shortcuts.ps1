# デスクトップに起動・停止・状態確認のショートカットを作成する (Windows PowerShell 7+ / 5.1)
#
#   .\tools\make-shortcuts.ps1            … 作成 (既存は上書き)
#   .\tools\make-shortcuts.ps1 -Remove    … 削除
#   .\tools\make-shortcuts.ps1 -AsAdmin   … 「管理者として実行」フラグ付きで作成
#
# 管理者権限は動作に必須ではない (127.0.0.1 のみで待ち受けるため)。
# -AsAdmin を付けると起動のたびに UAC の確認が出る。

param(
  [switch]$Remove,
  [switch]$AsAdmin
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Desktop = [Environment]::GetFolderPath('Desktop')
$Shell32 = Join-Path $env:SystemRoot 'System32\shell32.dll'
$NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source

$defs = @(
  @{ Name = 'AI連携ラボ 起動'
     Bat  = 'start-lab.bat'
     Icon = $(if ($NodeExe) { "$NodeExe,0" } else { "$Shell32,25" })
     Desc = 'AI連携オーケストレーション検証ラボを起動する (MCP / A2A / REST API + 本体)' },
  @{ Name = 'AI連携ラボ 停止'
     Bat  = 'stop-lab.bat'
     Icon = "$Shell32,27"
     Desc = 'AI連携オーケストレーション検証ラボを停止する (ポート 4100-4103)' },
  @{ Name = 'AI連携ラボ 状態確認'
     Bat  = 'status-lab.bat'
     Icon = "$Shell32,22"
     Desc = 'AI連携オーケストレーション検証ラボの稼働状況を表示する' }
)

if ($Remove) {
  foreach ($d in $defs) {
    $lnk = Join-Path $Desktop ($d.Name + '.lnk')
    if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host "削除: $lnk" }
    else { Write-Host "対象なし: $lnk" }
  }
  return
}

$ws = New-Object -ComObject WScript.Shell
try {
  foreach ($d in $defs) {
    $target = Join-Path $Root $d.Bat
    if (-not (Test-Path $target)) { throw "$target が見つかりません" }

    $lnk = Join-Path $Desktop ($d.Name + '.lnk')
    $sc = $ws.CreateShortcut($lnk)
    $sc.TargetPath       = $target
    $sc.WorkingDirectory = $Root
    $sc.Description      = $d.Desc
    $sc.IconLocation     = $d.Icon
    $sc.WindowStyle      = 1
    $sc.Save()

    if ($AsAdmin) {
      # .lnk のフラグ領域 (21 バイト目の bit5) を立てると「管理者として実行」になる
      $bytes = [System.IO.File]::ReadAllBytes($lnk)
      $bytes[21] = $bytes[21] -bor 0x20
      [System.IO.File]::WriteAllBytes($lnk, $bytes)
    }

    Write-Host ("作成: {0}{1}" -f $lnk, $(if ($AsAdmin) { ' (管理者として実行)' } else { '' }))
  }
} finally {
  [System.Runtime.InteropServices.Marshal]::ReleaseComObject($ws) | Out-Null
}
