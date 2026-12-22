import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_JSON_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif'
]);

const EXT_TO_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4'
};

export async function copyImageToWindowsClipboard(filePath) {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$img = [System.Drawing.Image]::FromFile($env:WA_CLIP_FILE)',
    'try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }'
  ].join('; ');

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    {
      env: { ...process.env, WA_CLIP_FILE: filePath },
      windowsHide: true,
      timeout: 10000
    }
  );
}

export async function openFileInWindowsViewer(filePath) {
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:WA_OPEN_FILE'],
    {
      env: { ...process.env, WA_OPEN_FILE: filePath },
      windowsHide: true,
      timeout: 10000
    }
  );
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', reject);
  });
}

function decodeImagePayload(body) {
  let mimetype = null;
  let base64 = null;

  if (typeof body?.dataUrl === 'string') {
    const match = body.dataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) {
      throw Object.assign(new Error('Invalid image dataUrl'), { statusCode: 400 });
    }
    mimetype = match[1].toLowerCase();
    base64 = match[2].replace(/\s+/g, '');
  } else if (typeof body?.base64 === 'string' && typeof body?.mimetype === 'string') {
    mimetype = body.mimetype.split(';')[0].trim().toLowerCase();
    base64 = body.base64.replace(/\s+/g, '');
  } else {
    throw Object.assign(new Error('Image dataUrl or base64 + mimetype is required'), { statusCode: 400 });
  }

  if (!ALLOWED_IMAGE_MIMES.has(mimetype)) {
    throw Object.assign(new Error(`Unsupported image type: ${mimetype}`), { statusCode: 400 });
  }

  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error('Image size must be between 1 byte and 16 MB'), { statusCode: 400 });
  }

  return {
    buffer,
    mimetype: mimetype === 'image/jpg' ? 'image/jpeg' : mimetype
  };
}

function streamFileWithRange(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff'
  });
  fs.createReadStream(filePath).pipe(res);
}

export function createHttpServer({
  store,
  bridge,
  uiDir,
  host = '127.0.0.1',
  port = 47821
}) {
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`Refusing to bind WhatsApp daemon to non-loopback host: ${host}`);
  }

  const sseClients = new Set();
  const copyClipboard = bridge.copyMediaToClipboard || copyImageToWindowsClipboard;
  const openExternal = bridge.openMediaExternally || openFileInWindowsViewer;

  let actualPort = port;

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25000);
  heartbeat.unref?.();

  function serveStatic(res, relPath) {
    const cleanRel = relPath === '/' ? 'index.html' : relPath.replace(/^\/+/, '');
    if (cleanRel.includes('..') || cleanRel.includes('\\')) {
      sendJson(res, 400, { error: 'Invalid path' });
      return;
    }
    const target = path.resolve(uiDir, cleanRel);
    const base = path.resolve(uiDir) + path.sep;
    if (!target.startsWith(base) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(target).toLowerCase();
    const contentType = EXT_TO_MIME[ext] || 'application/octet-stream';
    const data = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  }

  async function handleRequest(req, res) {
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${host}:${actualPort}`);
    const pathname = url.pathname;

    // Static Web UI
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      serveStatic(res, pathname);
      return;
    }

    // SSE stream
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff'
      });
      const initial = {
        ...bridge.getStatus(),
        unreadTotal: store.getTotalUnread(),
        host,
        port: actualPort
      };
      res.write(`event: status\ndata: ${JSON.stringify(initial)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Status
    if (req.method === 'GET' && pathname === '/api/status') {
      const status = bridge.getStatus();
      sendJson(res, 200, {
        state: status.state,
        selfJid: status.selfJid || null,
        selfName: status.selfName || null,
        qrAvailable: Boolean(status.qrAvailable),
        lastError: status.lastError || null,
        connectedAt: status.connectedAt || null,
        unreadTotal: store.getTotalUnread(),
        lastIncoming: store.getLastIncoming(),
        host,
        port: actualPort
      });
      return;
    }

    // QR Code (PNG or JSON dataUrl)
    if (req.method === 'GET' && pathname === '/api/qr') {
      const status = bridge.getStatus();
      if (!status.qrAvailable) {
        sendJson(res, 404, { error: 'No active QR code' });
        return;
      }
      if (url.searchParams.get('format') === 'json') {
        sendJson(res, 200, { qrDataUrl: status.qrDataUrl });
        return;
      }
      if (!fs.existsSync(store.qrPath)) {
        sendJson(res, 404, { error: 'QR image not ready' });
        return;
      }
      const png = fs.readFileSync(store.qrPath);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': png.length,
        'Cache-Control': 'no-store'
      });
      res.end(png);
      return;
    }

    // Recent chats
    if (req.method === 'GET' && pathname === '/api/chats') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);
      sendJson(res, 200, {
        chats: store.getChats(limit),
        unreadTotal: store.getTotalUnread()
      });
      return;
    }

    // Chat-specific routes: /api/chats/:jid/(messages|read|image)
    const chatMatch = /^\/api\/chats\/([^/]+)\/(messages|read|image)$/.exec(pathname);
    if (chatMatch) {
      let jid;
      try {
        jid = decodeURIComponent(chatMatch[1]);
      } catch {
        sendJson(res, 400, { error: 'Invalid chat JID encoding' });
        return;
      }
      const action = chatMatch[2];

      if (req.method === 'GET' && action === 'messages') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 60), 1), 200);
        sendJson(res, 200, { jid, messages: store.getMessages(jid, limit) });
        return;
      }

      if (req.method === 'POST' && action === 'read') {
        const keys = store.markChatRead(jid);
        await bridge.markRead(jid, keys);
        const unreadTotal = store.getTotalUnread();
        broadcast('chats', { unreadTotal });
        sendJson(res, 200, { ok: true, unreadTotal });
        return;
      }

      if (req.method === 'POST' && action === 'messages') {
        const body = await readJsonBody(req);
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!text) {
          sendJson(res, 400, { error: 'Message text is required' });
          return;
        }
        const message = await bridge.sendText(jid, text);
        broadcast('message', { jid, message, unreadTotal: store.getTotalUnread() });
        sendJson(res, 200, { ok: true, message });
        return;
      }

      if (req.method === 'POST' && action === 'image') {
        const body = await readJsonBody(req);
        const { buffer, mimetype } = decodeImagePayload(body);
        const caption = typeof body?.caption === 'string' ? body.caption.trim() : '';
        const filename = typeof body?.filename === 'string' ? body.filename.trim() : 'image';
        const message = await bridge.sendImage(jid, buffer, { mimetype, caption, filename });
        broadcast('message', { jid, message, unreadTotal: store.getTotalUnread() });
        sendJson(res, 200, { ok: true, message });
        return;
      }
    }

    // Media routes: /api/media/:filename and /api/media/:filename/(copy|open)
    const mediaMatch = /^\/api\/media\/([^/]+?)(?:\/(copy|open))?$/.exec(pathname);
    if (mediaMatch) {
      let filename;
      try {
        filename = decodeURIComponent(mediaMatch[1]);
      } catch {
        sendJson(res, 400, { error: 'Invalid media filename' });
        return;
      }
      const action = mediaMatch[2] || null;
      const filePath = store.getMediaPath(filename);
      if (!filePath) {
        sendJson(res, 400, { error: 'Invalid media filename' });
        return;
      }
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: 'Media file not found' });
        return;
      }

      if (req.method === 'GET' && !action) {
        const ext = path.extname(filePath).toLowerCase();
        streamFileWithRange(req, res, filePath, EXT_TO_MIME[ext] || 'application/octet-stream');
        return;
      }

      if (req.method === 'POST' && action === 'copy') {
        const ext = path.extname(filePath).toLowerCase();
        if (!['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
          sendJson(res, 400, { error: 'Only image files can be copied to clipboard' });
          return;
        }
        await copyClipboard(filePath);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && action === 'open') {
        await openExternal(filePath);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      await bridge.logout();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reconnect') {
      await bridge.reconnect();
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, code, { error: err?.message || 'Internal server error' });
    });
  });

  return {
    server,
    broadcast,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve(addr);
        });
      });
    },
    stop() {
      clearInterval(heartbeat);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // Ignore close errors
        }
      }
      sseClients.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
  };
}
