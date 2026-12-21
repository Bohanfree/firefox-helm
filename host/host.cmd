@echo off
setlocal DisableDelayedExpansion
"%SystemRoot%\System32\chcp.com" 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
"@@NODE_EXE@@" "%~dp0main.mjs"
exit /b %errorlevel%
