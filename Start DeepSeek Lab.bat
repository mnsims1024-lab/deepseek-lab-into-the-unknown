@echo off
title DeepSeek Lab - Into the Unknown
cd /d "%~dp0"

echo ========================================================
echo   DEEPSEEK LAB // INTO THE UNKNOWN
echo ========================================================

REM 1. Make sure Ollama is running (start silently if not)
powershell -NoProfile -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo Starting local Ollama service...
  start "" /B ollama serve >nul 2>&1
  timeout /t 2 /nobreak >nul
)

REM 2. If DeepSeek Lab is already running on port 3085, just open the browser!
powershell -NoProfile -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:3085/api/status' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if not errorlevel 1 (
  echo DeepSeek Lab is already running! Opening browser...
  start "" http://127.0.0.1:3085
  exit /b 0
)

REM 3. Launch server and open browser automatically
echo Starting DeepSeek Lab server on http://127.0.0.1:3085 ...
start "" /B powershell -NoProfile -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:3085'"
node server.mjs
pause
