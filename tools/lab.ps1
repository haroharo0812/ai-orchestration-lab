# AI Orchestration Lab 起動・停止ヘルパ (Windows PowerShell 7+)
#
#   .\tools\lab.ps1 start   … デモ連携先 + 本体を起動
#   .\tools\lab.ps1 stop    … 4100-4103 で待ち受けているプロセスを停止
#   .\tools\lab.ps1 status  … 稼働状況を表示
#   .\tools\lab.ps1 restart

param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'restart', 'status')]
  [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Ports = @{ 4100 = '本体 (API / A2A / MCP / UI)'; 4101 = 'デモ MCP (HTTP)'; 4102 = 'デモ A2A'; 4103 = 'デモ REST API' }

function Stop-Lab {
  foreach ($p in $Ports.Keys) {
    $pids = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($procId in $pids) {
      try {
        Stop-Process -Id $procId -Force -ErrorAction Stop
        Write-Host "停止: ポート $p (PID $procId)"
      } catch {
        Write-Host "停止できませんでした: ポート $p (PID $procId)"
      }
    }
  }
  Start-Sleep -Milliseconds 700
}

function Start-Lab {
  $logDir = Join-Path $Root 'data'
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

  Start-Process -FilePath 'node' -ArgumentList (Join-Path $Root 'samples/launch-all.ts') `
    -WorkingDirectory $Root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logDir 'samples.log') `
    -RedirectStandardError (Join-Path $logDir 'samples.err.log')
  Start-Sleep -Milliseconds 1500

  Start-Process -FilePath 'node' -ArgumentList (Join-Path $Root 'server/src/index.ts') `
    -WorkingDirectory $Root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logDir 'server.log') `
    -RedirectStandardError (Join-Path $logDir 'server.err.log')
  Start-Sleep -Milliseconds 2000

  Write-Host '起動しました。ログは data\server.log / data\samples.log を参照してください。'
}

function Show-Status {
  Write-Host 'ポート        用途                                 状態'
  Write-Host '------------  -----------------------------------  --------'
  foreach ($p in ($Ports.Keys | Sort-Object)) {
    $listening = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
    $state = if ($listening) { "稼働中 (PID $($listening[0].OwningProcess))" } else { '停止' }
    Write-Host ("{0,-12}  {1,-35}  {2}" -f $p, $Ports[$p], $state)
  }
}

switch ($Action) {
  'start'   { Start-Lab; Show-Status }
  'stop'    { Stop-Lab; Show-Status }
  'restart' { Stop-Lab; Start-Lab; Show-Status }
  'status'  { Show-Status }
}
