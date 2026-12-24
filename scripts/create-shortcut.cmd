@echo off
rem Adds ProofTeX to the desktop and the Start menu. To remove, delete the two shortcuts.
setlocal
set "PTX_ROOT=%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $root=(Resolve-Path -LiteralPath $env:PTX_ROOT).Path; $sh=New-Object -ComObject WScript.Shell; $dirs=if($env:PROOFTEX_SHORTCUT_DIR){@($env:PROOFTEX_SHORTCUT_DIR)}else{@([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs'))}; foreach($d in $dirs){$l=$sh.CreateShortcut((Join-Path $d 'ProofTeX.lnk')); $l.TargetPath=(Join-Path $root 'scripts\start.cmd'); $l.WorkingDirectory=$root; $l.IconLocation=(Join-Path $root 'scripts\prooftex.ico'); $l.WindowStyle=7; $l.Description='ProofTeX'; $l.Save(); Write-Host ('Created ' + (Join-Path $d 'ProofTeX.lnk'))}"
if errorlevel 1 echo Could not create the shortcuts.
if not defined PROOFTEX_SHORTCUT_DIR pause
