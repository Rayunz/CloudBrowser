@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Google-API.ps1" %*
set result=%errorlevel%
if "%~1"=="" pause
exit /b %result%
