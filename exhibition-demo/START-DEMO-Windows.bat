@echo off
REM AXIS-5 offline exhibition simulator — no install, no Arduino, no network.
setlocal
set "DEMO=%~dp0AXIS5-Exhibition-Simulator.html"
if not exist "%DEMO%" (
  echo Demo file not found: "%DEMO%"
  echo Keep this launcher beside AXIS5-Exhibition-Simulator.html.
  pause
  exit /b 1
)
REM "start" uses the visitor's normal browser. The demo is self-contained.
start "" "%DEMO%"
endlocal
