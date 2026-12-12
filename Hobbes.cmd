@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "node_modules\electron\dist\electron.exe" (
    call npm.cmd ci || goto failed
)
if not exist "out\main\index.js" goto build
if not exist "out\preload\index.js" goto build
if exist "out\renderer\index.html" goto launch

:build
call npm.cmd run build || goto failed

:launch
start "" "node_modules\electron\dist\electron.exe" "." || goto failed
exit /b 0

:failed
pause
exit /b 1
