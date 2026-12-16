@echo off
setlocal
set PORT=8765
where node >nul 2>nul
if %errorlevel%==0 (
  node "%~dp0server.js"
  goto :eof
)
where python >nul 2>nul
if %errorlevel%==0 (
  start "" "http://localhost:%PORT%"
  cd /d "%~dp0"
  python -m http.server %PORT% --bind 127.0.0.1
  goto :eof
)
echo Please install Node.js or Python 3 to run Multi-Bluetooth Connector locally.
pause
