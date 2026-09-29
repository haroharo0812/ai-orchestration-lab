@echo off
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
title AI連携オーケストレーション検証ラボ - 状態確認

cd /d "%~dp0"

echo ==========================================================
echo  AI連携オーケストレーション検証ラボ - 状態
echo ==========================================================
echo.
echo  ポート  用途                             状態
echo  ------  -------------------------------  ----------------

call :check 4100 "本体 ＜API / A2A / MCP / UI＞  "
call :check 4101 "デモ MCP サーバ ＜HTTP＞       "
call :check 4102 "デモ A2A エージェント          "
call :check 4103 "デモ REST API                  "

echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "try{ $o=Invoke-RestMethod -Uri 'http://127.0.0.1:4100/api/overview' -TimeoutSec 3; Write-Host ('  連携先 ' + $o.connectors.enabled + '/' + $o.connectors.total + ' 有効 / 能力 ' + $o.capabilities.total + ' 件 / ワークフロー ' + $o.workflows + ' 本 / 実行 ' + $o.totals.runs + ' 回 / 記録フレーム ' + $o.totals.frames + ' 件') }catch{ Write-Host '  本体が応答していません。start-lab.bat で起動してください。' }"
echo.
pause
exit /b 0

:check
set "P=%~1"
set "NAME=%~2"
set "HIT="
for /f "tokens=5" %%A in ('netstat -ano -p tcp ^| findstr /r /c:"LISTENING" ^| findstr /r /c:":%P% "') do set "HIT=%%A"
if defined HIT (
    echo  !P!    !NAME!  稼働中 PID !HIT!
) else (
    echo  !P!    !NAME!  停止
)
exit /b 0
