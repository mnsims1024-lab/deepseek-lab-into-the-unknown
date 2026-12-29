@echo off
title DeepSeek Lab - Into the Unknown
cd /d "%~dp0"
echo Starting DeepSeek Lab on http://127.0.0.1:3085 ...
start "" http://127.0.0.1:3085
node server.mjs
pause
