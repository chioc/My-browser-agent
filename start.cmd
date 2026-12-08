@echo off
chcp 65001 >nul
rem 自分専用ブラウザエージェントを起動します（停止はこの画面で Ctrl+C）
cd /d "%~dp0"
if not exist .env (
  echo .env がありません。.env.example を .env にコピーして MEMO_DIR を設定してください。
  pause
  exit /b 1
)
start "" http://127.0.0.1:8787/
node --env-file-if-exists=.env server.js
pause
