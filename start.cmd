@echo off
rem LongRun Proxy launcher. Lives inside the package folder. Closing its window stops the proxy.
set "LONGRUN_ROOT=%~dp0"
powershell -NoProfile -Command "try{$null=Invoke-WebRequest -Uri 'http://127.0.0.1:8789/__health' -TimeoutSec 2 -UseBasicParsing;exit 0}catch{exit 1}" >nul 2>&1
if %errorlevel%==0 (
  echo [LongRun] already running on 8789
  ping -n 2 127.0.0.1 >nul
  exit /b 0
)
start "LongRun Proxy" "%LONGRUN_ROOT%runtime\node.exe" "%LONGRUN_ROOT%app\server.mjs"