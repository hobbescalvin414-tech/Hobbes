@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "node_modules\electron\dist\electron.exe" (
    call npm.cmd ci || goto failed
    node -e "require('electron')" || goto failed
)
if not exist "out\main\index.js" goto build
if not exist "out\preload\index.js" goto build
if exist "out\renderer\index.html" goto launch

:build
call npm.cmd run build || goto failed
powershell.exe -NoProfile -NonInteractive -Command ^
    "$root = (Get-Location).Path;" ^
    "$path = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Hobbes.lnk';" ^
    "if (Test-Path -LiteralPath $path) { exit };" ^
    "$link = (New-Object -ComObject WScript.Shell).CreateShortcut($path);" ^
    "$link.TargetPath = Join-Path $root 'node_modules\electron\dist\electron.exe';" ^
    "$link.WorkingDirectory = $root; $link.Arguments = '.';" ^
    "$link.IconLocation = Join-Path $root 'resources\hobbes.ico'; $link.Save()"

:launch
start "" "node_modules\electron\dist\electron.exe" "." || goto failed
exit /b 0

:failed
pause
exit /b 1
