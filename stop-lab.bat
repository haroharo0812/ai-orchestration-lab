@echo off
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
title AI連携オーケストレーション検証ラボ - 停止

rem ------------------------------------------------------------------
rem AI連携オーケストレーション検証ラボ 停止バッチ
rem   本体 (4100) とデモ連携先 (4101-4103) を停止する。
rem ------------------------------------------------------------------

cd /d "%~dp0"

echo ==========================================================
echo  AI連携オーケストレーション検証ラボ - 停止
echo ==========================================================
echo.

set "STOPPED=0"
call :kill_port 4100 "本体 ＜API / A2A / MCP / UI＞"
call :kill_port 4101 "デモ MCP サーバ ＜HTTP＞"
call :kill_port 4102 "デモ A2A エージェント"
call :kill_port 4103 "デモ REST API"

echo.
if "!STOPPED!"=="0" (
    echo  稼働しているプロセスはありませんでした。
) else (
    echo  停止しました。
)
echo.
pause
exit /b 0

rem ------------------------------------------------------------------
rem 指定ポートで待ち受けているプロセスを停止する
rem ------------------------------------------------------------------
:kill_port
set "P=%~1"
set "NAME=%~2"
set "HIT="
for /f "tokens=5" %%A in ('netstat -ano -p tcp ^| findstr /r /c:"LISTENING" ^| findstr /r /c:":%P% "') do (
    taskkill /f /t /pid %%A >nul 2>&1
    set "HIT=%%A"
)
if defined HIT (
    echo  停止  ポート !P!  !NAME!  PID !HIT!
    set "STOPPED=1"
) else (
    echo  ----  ポート !P!  !NAME!  未稼働
)
exit /b 0
