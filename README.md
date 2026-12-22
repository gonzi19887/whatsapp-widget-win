# WhatsApp Widget for Windows

User-space WhatsApp widget for Windows combining a **native system tray host** (dynamic unread badge + notifications), a **local Node.js Baileys daemon** bound strictly to `127.0.0.1:47821`, and a **floating Web UI panel** with full image and voice-note support.

Zero administrator privileges required. Zero credentials or `node_modules` stored inside OneDrive.

## Architecture

```text
OneDrive Source Repo (versioned)             %LOCALAPPDATA%\whatsapp-widget-win (local only)
├── daemon/                                  ├── node_modules/     (@whiskeysockets/baileys, qrcode, pino)
│   ├── auth.js    (atomic SQLite auth)      ├── auth.sqlite       (WhatsApp multi-device credentials)
│   ├── store.js   (local chats/media store) ├── media/            (cached images & voice notes)
│   ├── http.js    (127.0.0.1:47821 API/SSE) ├── webview2-profile/ (isolated WebView2 profile)
│   └── index.js   (Baileys WebSocket host)  ├── store.json        (recent chat/message metadata)
├── ui/            (HTML/CSS/JS panel)       ├── runtime.json      (repo + node paths)
├── tray/          (WhatsAppTray.cs)         ├── WebView2Loader.dll / Microsoft.Web.WebView2.Core.dll
├── install.ps1 / start.cmd / uninstall.ps1  └── WhatsAppTray.exe  (frameless WebView2 tray host, x64)
```

## Features

- **Frameless Rounded Panel + System Tray**: Native borderless WebView2 popover with Windows 11 rounded corners, drag-by-header, corner resize grip, `Esc` to hide, and smart positioning that automatically opens beneath a top PowerToys Dock (or follows your click position / tray anchor). Tray icon includes live unread badge (`1..99`), desktop notifications, Always-on-Top toggle, and user-level startup (`HKCU\...\Run`).
- **Persistent Atomic Auth**: Uses Node 22's built-in `node:sqlite` (WAL mode, single `auth.sqlite` file) + Baileys' `makeCacheableSignalKeyStore` so credentials survive reconnects (`515 restartRequired`) and restarts without spraying thousands of loose JSON files.
- **Full Image Support**:
  - Inline image rendering in conversations.
  - Lightbox viewer with zoom (`100%` / `175%` / `250%`), **Copy to Clipboard** (Windows native clipboard), and **Open in Viewer** (default Windows Photos app).
  - Send images via **`Ctrl+V` clipboard paste**, **drag-and-drop**, or **file picker**, with optional caption.
- **Chat & Voice Notes**:
  - Pure-JS QR code device linking (no external `qrencode`).
  - Recent chats with search, unread counts, and automatic read receipts.
  - Inline HTML5 `<audio>` playback for voice notes (HTTP `Range` streaming supported).

## Quick Start

1. **Install** (user-space, compiles `WhatsAppTray.exe` with built-in `.NET 4.x csc.exe` and installs npm packages into `%LOCALAPPDATA%\whatsapp-widget-win`):

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
   ```

   Pass `-Autostart` to enable automatic login startup (`HKCU`).

2. **Launch**:
   - Double-click `start.cmd`, **or**
   - Search **WhatsApp Widget** in the Windows Start Menu (right-click to pin to Taskbar / Start / PowerToys Dock).

3. **Link Device**:
   - Click the tray icon to open the floating panel and scan the QR code from WhatsApp on your phone (`Linked Devices -> Link a Device`).

## Testing

All daemon and UI tests use Node's built-in test runner and require no external dependencies inside the repository:

```powershell
node --test tests/*.test.js
```

## Uninstall

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

Pass `-KeepAuth` to keep your linked session (`auth.sqlite`) in `%LOCALAPPDATA%\whatsapp-widget-win`.
