@echo off
chcp 65001 >nul
python -I "%~dp0download_audio.py" %*
if errorlevel 1 pause
