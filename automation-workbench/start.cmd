@echo off
setlocal
chcp 65001 >nul
python -B "%~dp0server.py" --open
if errorlevel 1 pause
