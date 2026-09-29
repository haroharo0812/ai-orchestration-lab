@echo off
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
title AI連携オーケストレーション検証ラボ - 起動

rem ------------------------------------------------------------------
rem AI連携オーケストレーション検証ラボ 起動バッチ
rem
rem   使い方:
rem     ・このファイルを右クリック →「管理者として実行」
rem     ・またはコマンドプロンプト(管理者)で次を実行
rem         "C:\Users\HideoA\Desktop\Calude\ai-orchestration-lab\start-lab.bat"
rem
rem   ※ 管理者権限は必須ではありません(127.0.0.1 のみで待ち受けるため)。
rem      管理者で実行しても正しく動くようにしてあります。
rem ------------------------------------------------------------------

rem 管理者で実行するとカレントが System32 になるため、必ず自分の場所へ移動する
cd /d "%~dp0"

set "APP_PORT=4100"
set "MCP_PORT=4101"
set "A2A_PORT=4102"
set "API_PORT=4103"
set "URL=http://127.0.0.1:%APP_PORT%/"

if not exist "data" mkdir "data"
set "LAUNCHLOG=%cd%\data\launcher.log"
rem data\ に書けない場合に備え、TEMP 側にも同じ内容を残す
set "LAUNCHLOG2=%TEMP%\ai-lab-launcher.log"
echo ====== %date% %time% 起動バッチ開始 ====== > "%LAUNCHLOG%" 2>nul
echo ====== %date% %time% 起動バッチ開始 ====== > "%LAUNCHLOG2%" 2>nul
call :log "実行ファイル = %~f0"

echo ==========================================================
echo  AI連携オーケストレーション検証ラボ
echo ==========================================================
echo  場所 : %cd%
call :log "場所 = %cd%"

net session >nul 2>&1
if %errorlevel% equ 0 (
    echo  権限 : 管理者
    call :log "権限 = 管理者"
) else (
    echo  権限 : 通常ユーザー ^(このシステムでは管理者でなくても動作します^)
    call :log "権限 = 通常ユーザー"
)
echo.

rem ---------------- Node.js の確認 ----------------
rem 管理者だと PATH が変わることがあるため、PATH → 既定のインストール先の順に探す
set "NODE="
for /f "delims=" %%V in ('where node 2^>nul') do if not defined NODE set "NODE=%%V"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE (
    call :log "[NG] node.exe が見つからない (PATH=%PATH%)"
    echo [エラー] Node.js が見つかりません。
    echo          Node.js 24 以上をインストールしてください。 https://nodejs.org/
    echo.
    pause
    exit /b 1
)
call :log "node = !NODE!"

set "NODE_VER="
for /f "delims=" %%V in ('"!NODE!" -v 2^>nul') do set "NODE_VER=%%V"
if not defined NODE_VER (
    call :log "[NG] node -v が失敗 (!NODE!)"
    echo [エラー] Node.js を実行できませんでした ^(!NODE!^)。
    echo.
    pause
    exit /b 1
)
echo  Node : !NODE_VER!
call :log "node -v = !NODE_VER!"

rem v24 以上かを確認 (v の次の数字を取り出す)
set "NODE_MAJOR="
for /f "tokens=1 delims=." %%M in ("!NODE_VER:~1!") do set "NODE_MAJOR=%%M"
if not defined NODE_MAJOR set "NODE_MAJOR=0"
if !NODE_MAJOR! LSS 24 (
    call :log "[NG] Node が古い (!NODE_VER!)"
    echo.
    echo [エラー] Node.js 24 以上が必要です ^(検出: !NODE_VER!^)。
    echo          node:sqlite と TypeScript の直接実行に必要です。
    echo.
    pause
    exit /b 1
)

if not exist "server\src\index.ts" (
    call :log "[NG] server\src\index.ts が無い"
    echo.
    echo [エラー] server\src\index.ts が見つかりません。
    echo          このバッチはプロジェクト直下に置いてください。
    echo.
    pause
    exit /b 1
)
call :log "事前チェック完了"

if not exist "web\dist\index.html" (
    echo.
    echo [注意] Web UI が未ビルドです。画面を使う場合は次を実行してください。
    echo          npm --prefix web install ^&^& npm --prefix web run build
    echo        ※ API だけなら未ビルドのままでも利用できます。
)

echo.
echo ---- 既存プロセスの停止 ----
call :kill_port %APP_PORT%
call :kill_port %MCP_PORT%
call :kill_port %A2A_PORT%
call :kill_port %API_PORT%

rem サーバーはこのウィンドウのコンソールから切り離して起動する。
rem start /min cmd /c だと、この起動ウィンドウで Ctrl+C を押したり閉じたりしたときに
rem コンソールイベントが伝わってサーバーごと落ちることがあるため、Start-Process で分離する。
set "PS=powershell -NoProfile -ExecutionPolicy Bypass -Command"

echo ---- デモ連携先の起動 ^(MCP / A2A / REST API^) ----
call :log "デモ連携先を起動"
%PS% "Start-Process -FilePath '!NODE!' -ArgumentList '!CD!\samples\launch-all.ts' -WorkingDirectory '!CD!' -WindowStyle Hidden -RedirectStandardOutput '!CD!\data\samples.log' -RedirectStandardError '!CD!\data\samples.err.log'"

rem デモ連携先が listen するまで少し待つ
ping -n 4 127.0.0.1 >nul

echo ---- 本体の起動 ----
call :log "本体を起動"
%PS% "Start-Process -FilePath '!NODE!' -ArgumentList '!CD!\server\src\index.ts' -WorkingDirectory '!CD!' -WindowStyle Hidden -RedirectStandardOutput '!CD!\data\server.log' -RedirectStandardError '!CD!\data\server.err.log'"

echo ---- 起動待ち ----
powershell -NoProfile -ExecutionPolicy Bypass -Command "$end=(Get-Date).AddSeconds(60); while((Get-Date) -lt $end){ try{ if((Invoke-WebRequest -Uri 'http://127.0.0.1:%APP_PORT%/api/health' -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200){ exit 0 } }catch{}; Start-Sleep -Milliseconds 400 }; exit 1"

if errorlevel 1 (
    call :log "[NG] 本体が起動しなかった"
    echo.
    echo [エラー] 本体が起動しませんでした。ログを確認してください。
    echo          %cd%\data\server.log
    echo.
    echo ---- server.log の末尾 ----
    powershell -NoProfile -Command "if(Test-Path 'data\server.log'){ Get-Content 'data\server.log' -Tail 20 }"
    echo.
    pause
    exit /b 1
)
call :log "本体の起動を確認"

echo ---- 連携先の疎通確認と能力取得 ----
rem 注意: 二重引用符の中では | や & はそのまま書く (^ を付けると PowerShell 側で構文エラーになる)
powershell -NoProfile -ExecutionPolicy Bypass -Command "try{ $r=Invoke-RestMethod -Uri 'http://127.0.0.1:%APP_PORT%/api/connectors/discover-all' -Method Post -Body '{}' -ContentType 'application/json' -TimeoutSec 180; $ok=@($r.results | Where-Object { -not $_.error }); $ng=@($r.results | Where-Object { $_.error -and $_.error -notlike '*無効化*' }); $n=($ok | Measure-Object -Property count -Sum).Sum; Write-Host ('      連携先 ' + $ok.Count + ' 件 / 能力 ' + $n + ' 件を取得しました'); foreach($e in $ng){ Write-Host ('      [注意] ' + $e.connectorId + ' : ' + $e.error) } }catch{ Write-Host ('      能力取得に失敗しました: ' + $_.Exception.Message) }"

echo.
echo ==========================================================
echo  起動しました
echo ==========================================================
echo  画面        : %URL%
echo  A2A カード  : http://127.0.0.1:%APP_PORT%/.well-known/agent-card.json
echo  MCP         : http://127.0.0.1:%APP_PORT%/mcp
echo  レポート    : http://127.0.0.1:%APP_PORT%/api/report
echo.
echo  デモ連携先  : MCP=%MCP_PORT% / A2A=%A2A_PORT% / REST API=%API_PORT%
echo  ログ        : %cd%\data\server.log , %cd%\data\samples.log
echo.
echo  サーバーはこのウィンドウから切り離して動いています。
echo  この画面は Ctrl+C でも [×] でも閉じて構いません ^(サーバーは止まりません^)。
echo  停止するとき: stop-lab.bat ^(またはデスクトップの「AI連携ラボ 停止」^)
echo ==========================================================
echo.

rem 管理者として実行した場合に start "" だとブラウザまで昇格して開いてしまうため、
rem エクスプローラ経由で開いて通常権限のブラウザを使う (非管理者で実行したときも同じ動作)
call :log "ブラウザを起動 (explorer 経由)"
explorer.exe "%URL%"

call :log "====== 正常終了 ======"
pause
exit /b 0

rem ------------------------------------------------------------------
rem data\launcher.log へ経過を追記する (失敗時の切り分け用)
rem ------------------------------------------------------------------
:log
echo [%time%] %~1>> "%LAUNCHLOG%" 2>nul
echo [%time%] %~1>> "%LAUNCHLOG2%" 2>nul
exit /b 0

rem ------------------------------------------------------------------
rem 指定ポートで待ち受けているプロセスを停止する
rem ------------------------------------------------------------------
:kill_port
set "P=%~1"
set "HIT="
for /f "tokens=5" %%A in ('netstat -ano -p tcp ^| findstr /r /c:"LISTENING" ^| findstr /r /c:":%P% "') do (
    taskkill /f /t /pid %%A >nul 2>&1
    set "HIT=%%A"
)
if defined HIT (
    echo      ポート !P! の既存プロセスを停止しました
)
exit /b 0
