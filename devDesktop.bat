@echo off
cd /d "%~dp0"
bun run dev:desktopHmr
if errorlevel 1 pause
