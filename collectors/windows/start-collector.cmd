@echo off
setlocal
if /i not "%USERNAME%"=="WDAGUtilityAccount" exit /b 1
set "kit=C:\DoremiSetup"
set "installer=%kit%\DoReMi_4KVD_x64_V6.8.86.exe"
if not exist "%installer%" exit /b 2
if not "%~2"=="" powershell.exe -NoProfile -NonInteractive -Command "$gateway=(Get-NetIPConfiguration | Where-Object IPv4DefaultGateway | Select-Object -First 1).IPv4DefaultGateway.NextHop; $proxy='http://'+$gateway+':%~2'; $code=curl.exe -q -s -o NUL -w '%%{http_code}' --max-time 15 --proxy $proxy 'https://www.youtube.com/'; if ($code -eq '200'){ $k='HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'; Set-ItemProperty $k ProxyServer ($gateway+':%~2'); Set-ItemProperty $k ProxyEnable 1 }"
start "" /wait "%installer%" /SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
if errorlevel 1 exit /b 3
set "app=%ProgramFiles(x86)%\Doremitech\Doremitech 4K Video Downloader\D4KVD.exe"
if not exist "%app%" set "app=%ProgramFiles%\Doremitech\Doremitech 4K Video Downloader\D4KVD.exe"
if not exist "%app%" exit /b 4
powershell.exe -NoProfile -NonInteractive -Command "if (!(Get-Process D4KVD -ErrorAction SilentlyContinue)) { Start-Process -FilePath $env:app -ErrorAction Stop }"
if errorlevel 1 exit /b 5
call "%kit%\mark-session.cmd" %1
exit /b %errorlevel%
