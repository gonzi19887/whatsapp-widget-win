@echo off
setlocal
set "TRAY_EXE=%LOCALAPPDATA%\whatsapp-widget-win\WhatsAppTray.exe"

if not exist "%TRAY_EXE%" (
    echo WhatsApp Widget is not installed yet. Running install.ps1...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
    if errorlevel 1 (
        echo Installation failed.
        pause
        exit /b 1
    )
)

start "" "%TRAY_EXE%" --show
endlocal
