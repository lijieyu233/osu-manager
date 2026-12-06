@echo off
cd /d "%~dp0"
set "VENV_PY=%LOCALAPPDATA%\osu-manager\venv-ui\Scripts\python.exe"
if exist "%VENV_PY%" (
  "%VENV_PY%" desktop.py
) else (
  uv run --no-project --python 3.12 --with pywebview python desktop.py
)
if errorlevel 1 pause
