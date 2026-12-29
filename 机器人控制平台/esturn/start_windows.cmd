@echo off
setlocal
cd /d "%~dp0.."
where py >nul 2>nul
if errorlevel 1 (
  python -B -X utf8 esturn\start.py --open %*
) else (
  py -3 -B -X utf8 esturn\start.py --open %*
)
if errorlevel 1 pause
