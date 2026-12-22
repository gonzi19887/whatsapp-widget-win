param(
    [switch]$Autostart,
    [switch]$SkipNpm,
    [int]$Port = 47821
)

$ErrorActionPreference = 'Stop'

$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RuntimeDir = Join-Path $env:LOCALAPPDATA 'whatsapp-widget-win'
$StartMenuLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\WhatsApp Widget.lnk'
$TrayExe = Join-Path $RuntimeDir 'WhatsAppTray.exe'
$TrayIconPath = Join-Path $RuntimeDir 'whatsapp-widget.ico'

Write-Host "==> Installing WhatsApp Widget (user-space, no admin required)" -ForegroundColor Cyan
Write-Host "    Source : $RepoDir"
Write-Host "    Runtime: $RuntimeDir"

# 1. Validate toolchain
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    throw "Node.js (>= 22, required for built-in node:sqlite) was not found in PATH. Install Node.js first."
}
$NodeExe = $NodeCmd.Source

$NpmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $NpmCmd) {
    $NpmCmd = Get-Command npm -ErrorAction SilentlyContinue
}
if (-not $SkipNpm -and -not $NpmCmd) {
    throw "npm was not found in PATH."
}

$CscCandidates = @(
    (Get-ChildItem "$env:WINDIR\Microsoft.NET\Framework64\v4.*\csc.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName),
    (Get-ChildItem "$env:WINDIR\Microsoft.NET\Framework\v4.*\csc.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName)
) | Where-Object { $_ }

if ($CscCandidates.Count -eq 0) {
    throw "Built-in .NET Framework 4.x csc.exe was not found."
}
$CscExe = $CscCandidates[0]

# 2. Stop running instance before overwriting exe
if (Test-Path $TrayExe) {
    try {
        & $TrayExe --quit | Out-Null
        Start-Sleep -Milliseconds 600
    } catch {}
    Get-Process -Name 'WhatsAppTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

# 3. Create local runtime directories (outside OneDrive)
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeDir 'media') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeDir 'webview2-profile') | Out-Null

# Locate WebView2 Core & Loader DLLs (pure .NET 4.x compatible, zero admin)
$WebView2CoreCandidates = @(
    (Join-Path $RuntimeDir 'Microsoft.Web.WebView2.Core.dll'),
    (Join-Path $env:LOCALAPPDATA 'PowerToys\Microsoft.Web.WebView2.Core.dll'),
    (Join-Path $env:LOCALAPPDATA 'PowerToys\WinUI3Apps\Microsoft.Web.WebView2.Core.dll'),
    'C:\Program Files\PowerToys\Microsoft.Web.WebView2.Core.dll'
) | Where-Object { Test-Path $_ }

$WebView2LoaderCandidates = @(
    (Join-Path $RuntimeDir 'WebView2Loader.dll'),
    (Join-Path $env:LOCALAPPDATA 'PowerToys\WebView2Loader.dll'),
    (Join-Path $env:LOCALAPPDATA 'PowerToys\WinUI3Apps\WebView2Loader.dll'),
    'C:\Program Files\PowerToys\WebView2Loader.dll'
) | Where-Object { Test-Path $_ }

$WebView2CoreDst = Join-Path $RuntimeDir 'Microsoft.Web.WebView2.Core.dll'
$WebView2LoaderDst = Join-Path $RuntimeDir 'WebView2Loader.dll'
if ($WebView2CoreCandidates.Count -eq 0 -or $WebView2LoaderCandidates.Count -eq 0) {
    Write-Host "==> WebView2 DLLs not found locally; downloading official NuGet package ..." -ForegroundColor Cyan
    $TempNupkg = Join-Path $env:TEMP ("Microsoft.Web.WebView2-" + [Guid]::NewGuid().ToString('N') + ".nupkg")
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/1.0.2903.40' -OutFile $TempNupkg
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [System.IO.Compression.ZipFile]::OpenRead($TempNupkg)
        try {
            $coreEntry = $zip.GetEntry('lib/net462/Microsoft.Web.WebView2.Core.dll')
            $loaderEntry = $zip.GetEntry('runtimes/win-x64/native/WebView2Loader.dll')
            if (-not $coreEntry -or -not $loaderEntry) {
                throw "Expected WebView2 DLL entries were not found in the NuGet package."
            }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($coreEntry, $WebView2CoreDst, $true)
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($loaderEntry, $WebView2LoaderDst, $true)
        } finally {
            $zip.Dispose()
        }
    } finally {
        if (Test-Path $TempNupkg) { Remove-Item $TempNupkg -Force -ErrorAction SilentlyContinue }
    }
} else {
    if ($WebView2CoreCandidates[0] -ne $WebView2CoreDst) {
        Copy-Item -Path $WebView2CoreCandidates[0] -Destination $WebView2CoreDst -Force
    }
    if ($WebView2LoaderCandidates[0] -ne $WebView2LoaderDst) {
        Copy-Item -Path $WebView2LoaderCandidates[0] -Destination $WebView2LoaderDst -Force
    }
}

# 4. Install Node dependencies in %LOCALAPPDATA%\whatsapp-widget-win
Copy-Item -Path (Join-Path $RepoDir 'package.json') -Destination (Join-Path $RuntimeDir 'package.json') -Force
if (-not $SkipNpm) {
    Write-Host "==> Installing Baileys + QRCode dependencies into $RuntimeDir ..." -ForegroundColor Cyan
    Push-Location $RuntimeDir
    try {
        & $NpmCmd.Source install --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) {
            throw "npm install failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

# 5. Write runtime.json for WhatsAppTray.exe
$RuntimeConfig = @{
    repoDir    = $RepoDir
    runtimeDir = $RuntimeDir
    nodeExe    = $NodeExe
    port       = $Port
} | ConvertTo-Json -Depth 3
Set-Content -Path (Join-Path $RuntimeDir 'runtime.json') -Value $RuntimeConfig -Encoding UTF8

# 6. Generate clean .ico file for exe & Start Menu shortcut
Write-Host "==> Generating widget icon ..." -ForegroundColor Cyan
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(64, 64)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)
$green = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(0, 168, 132))
$white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$g.FillEllipse($green, 4, 4, 56, 56)
$g.FillEllipse($white, 15, 16, 34, 28)
$tail = [System.Drawing.Point[]]@(
    (New-Object System.Drawing.Point(19, 39)),
    (New-Object System.Drawing.Point(15, 50)),
    (New-Object System.Drawing.Point(29, 41))
)
$g.FillPolygon($white, $tail)
$g.FillRectangle($green, 21, 24, 22, 4)
$g.FillRectangle($green, 21, 32, 15, 4)
$g.Dispose()
$green.Dispose()
$white.Dispose()

# Write PNG-in-ICO container (supported natively by Windows Vista+/10/11 and csc.exe)
$pngStream = New-Object System.IO.MemoryStream
$bmp.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $pngStream.ToArray()
$pngStream.Dispose()
$bmp.Dispose()

$icoStream = New-Object System.IO.FileStream($TrayIconPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($icoStream)
$bw.Write([UInt16]0)             # Reserved
$bw.Write([UInt16]1)             # Type: icon
$bw.Write([UInt16]1)             # Image count
$bw.Write([Byte]64)              # Width
$bw.Write([Byte]64)              # Height
$bw.Write([Byte]0)               # Color palette
$bw.Write([Byte]0)               # Reserved
$bw.Write([UInt16]1)             # Color planes
$bw.Write([UInt16]32)            # Bits per pixel
$bw.Write([UInt32]$pngBytes.Length)
$bw.Write([UInt32]22)            # Offset
$bw.Write($pngBytes)
$bw.Flush()
$bw.Close()
$icoStream.Close()

# 7. Compile native C# frameless WebView2 tray launcher via built-in csc.exe (x64)
Write-Host "==> Compiling WhatsAppTray.exe (frameless WebView2) with $CscExe ..." -ForegroundColor Cyan
$TraySource = Join-Path $RepoDir 'tray\WhatsAppTray.cs'
& $CscExe `
    /nologo `
    /platform:x64 `
    /target:winexe `
    /optimize+ `
    "/win32icon:$TrayIconPath" `
    "/out:$TrayExe" `
    /reference:System.dll `
    /reference:System.Core.dll `
    /reference:System.Drawing.dll `
    /reference:System.Windows.Forms.dll `
    /reference:System.Web.Extensions.dll `
    "/reference:$WebView2CoreDst" `
    $TraySource

if ($LASTEXITCODE -ne 0 -or -not (Test-Path $TrayExe)) {
    throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

# 8. Create Start Menu shortcut (pinnable to Taskbar / PowerToys Dock)
Write-Host "==> Creating Start Menu shortcut ..." -ForegroundColor Cyan
$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($StartMenuLink)
$Shortcut.TargetPath = $TrayExe
$Shortcut.Arguments = '--show'
$Shortcut.WorkingDirectory = $RuntimeDir
$Shortcut.IconLocation = "$TrayIconPath,0"
$Shortcut.Description = 'WhatsApp Widget for Windows (Toggle Floating Panel)'
$Shortcut.Save()

# 9. Optional user-level autostart (HKCU, zero admin)
if ($Autostart) {
    $RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    Set-ItemProperty -Path $RunKey -Name 'WhatsAppWidgetWin' -Value "`"$TrayExe`""
    Write-Host "==> Enabled user-level Windows startup (HKCU)." -ForegroundColor Green
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "  Tray binary : $TrayExe"
Write-Host "  Shortcut    : $StartMenuLink"
Write-Host "  Run now     : .\start.cmd  (or search 'WhatsApp Widget' in Start Menu)"
