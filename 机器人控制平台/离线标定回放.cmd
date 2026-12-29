@echo off
setlocal
cd /d "%~dp0"
if "%~1"=="" goto local
esturn\start_windows.cmd --calibration "%~f1" --replay 1 --port 8772
exit /b
:local
if not exist "station.local.json" goto example
esturn\start_windows.cmd --calibration station.local.json --replay 1 --port 8772
exit /b
:example
esturn\start_windows.cmd --calibration calibration.example.json --replay 2 --port 8772
