param(
    [switch]$KeepAuth
)

$ErrorActionPreference = 'Stop'

$RuntimeDir = Join-Path $env:LOCALAPPDATA 'whatsapp-widget-win'
$StartMenuLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\WhatsApp Widget.lnk'
$TrayExe = Join-Path $RuntimeDir 'WhatsAppTray.exe'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

Write-Host "==> Uninstalling WhatsApp Widget (user-space)..." -ForegroundColor Cyan

# 1. Gracefully stop running tray host and managed daemon
if (Test-Path $TrayExe) {
    try {
        & $TrayExe --quit | Out-Null
        Start-Sleep -Milliseconds 800
    } catch {}
}
Get-Process -Name 'WhatsAppTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

# 2. Remove HKCU autostart entry
if (Test-Path $RunKey) {
    Remove-ItemProperty -Path $RunKey -Name 'WhatsAppWidgetWin' -ErrorAction SilentlyContinue
}

# 3. Remove Start Menu shortcut
if (Test-Path $StartMenuLink) {
    Remove-Item -Path $StartMenuLink -Force
}

# 4. Remove local runtime directory
if (Test-Path $RuntimeDir) {
    if ($KeepAuth) {
        Get-ChildItem -Path $RuntimeDir -Force | Where-Object { $_.Name -notin @('auth', 'auth.sqlite', 'auth.sqlite-wal', 'auth.sqlite-shm') } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "Removed runtime files while preserving auth in $RuntimeDir." -ForegroundColor Yellow
    } else {
        Remove-Item -Path $RuntimeDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "Removed $RuntimeDir." -ForegroundColor Green
    }
}

Write-Host "Uninstall complete. Source code in the repository was not modified." -ForegroundColor Green
