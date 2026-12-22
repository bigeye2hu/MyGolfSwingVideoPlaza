@echo off
setlocal
if /i not "%USERNAME%"=="WDAGUtilityAccount" exit /b 1
if not exist "C:\DoremiSetup\DoReMi_4KVD_x64_V6.8.86.exe" exit /b 2
if "%~1"=="" exit /b 3
if not exist "%LOCALAPPDATA%\HuibeiCollector" mkdir "%LOCALAPPDATA%\HuibeiCollector"
> "%LOCALAPPDATA%\HuibeiCollector\binding.txt" echo %~1
if errorlevel 1 exit /b 4
> "%USERPROFILE%\Videos\4KVD Subscribe\.bound-%~1" echo %~1
