@echo off
rem ProofTeX command line. Call it with its full path from any folder.
setlocal
set PYTHONIOENCODING=utf-8
if not defined PROOFTEX_COMMAND set "PROOFTEX_COMMAND=%~f0"
set "PYTHONPATH=%~dp0..;%PYTHONPATH%"
set "PY="
if defined PROOFTEX_PYTHON set "PY=%PROOFTEX_PYTHON%"
set "SAVED=%LOCALAPPDATA%\ProofTeX\python.txt"
if not defined PY if exist "%SAVED%" for /f "usebackq delims=" %%P in ("%SAVED%") do set "PY=%%P"
if not defined PY set "PY=python"
"%PY%" -c "" >nul 2>nul || (echo Python not found. Run scripts\start.cmd once, or set PROOFTEX_PYTHON.& exit /b 1)
"%PY%" -B -m prooftex %*
exit /b %errorlevel%
