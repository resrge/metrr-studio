@echo off
rem Builds the Metrr Studio installer. Double-click this, or run it from a terminal.
rem (Runs build-installer.ps1 without needing to change PowerShell's script policy.)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-installer.ps1" %*
if errorlevel 1 (
  echo.
  echo The build failed. See the messages above.
)
if "%~1"=="" pause
