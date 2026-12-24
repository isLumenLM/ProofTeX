@echo off
rem ProofTeX: double-click to start. Close this window (or Ctrl+C) to stop.
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
set PYTHONIOENCODING=utf-8
set "PY="
if defined PROOFTEX_PYTHON call :try "%PROOFTEX_PYTHON%"
rem Results go through a temp file: "for /f" running a command directly fails in some launch contexts
set "LIST=%TEMP%\prooftex-python-%RANDOM%.txt"
if not defined PY (
  py -3 -c "import sys;print(sys.executable)" >"%LIST%" 2>nul
  where python >>"%LIST%" 2>nul
  for /f "usebackq delims=" %%P in ("%LIST%") do if not defined PY call :try "%%P"
)
rem Pythons registered by their installers (python.org, Anaconda) even when not on PATH
if not defined PY (
  reg query HKCU\Software\Python /s /ve >"%LIST%" 2>nul
  reg query HKLM\Software\Python /s /ve >>"%LIST%" 2>nul
  for /f "usebackq tokens=2,*" %%A in ("%LIST%") do if not defined PY if exist "%%B\python.exe" call :try "%%B\python.exe"
)
del "%LIST%" >nul 2>nul
if not defined PY (
  echo ProofTeX needs Python 3.10 or newer: https://www.python.org/downloads/
  echo If it is already installed, set PROOFTEX_PYTHON to the full path of python.exe.
  pause
  exit /b 1
)
rem Remember it for scripts\prooftex.cmd, which AI tools call
if not exist "%LOCALAPPDATA%\ProofTeX" mkdir "%LOCALAPPDATA%\ProofTeX"
>"%LOCALAPPDATA%\ProofTeX\python.txt" echo %PY%
"%PY%" -B -m prooftex serve --port 8765 --open --restart
if errorlevel 1 pause
exit /b

:try
"%~1" -c "import sys;sys.exit(sys.version_info<(3,10))" >nul 2>nul && set "PY=%~1"
exit /b
