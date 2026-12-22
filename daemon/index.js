import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createHttpServer } from './http.js';
import { createStore, resolveRuntimeDir } from './store.js';
import { createSqliteAuthState } from './auth.js';

export function classifyDisconnectAction(statusCode, disconnectReason, attempt = 0) {
  if (statusCode === disconnectReason?.loggedOut) {
    return { action: 'logout', clearAuth: true, delayMs: 1000, resetAttempt: true };
  }
  if (statusCode === disconnectReason?.restartRequired) {
    return { action: 'reconnect', clearAuth: false, delayMs: 300, resetAttempt: true };
  }
  if (statusCode === disconnectReason?.connectionReplaced) {
    return { action: 'replaced', clearAuth: false, delayMs: null, resetAttempt: false };
  }
  const nextAttempt = Math.max(1, Number(attempt || 0));
  const delayMs = Math.min(2000 * 2 ** (nextAttempt - 1), 30000);
  return { action: 'reconnect', clearAuth: false, delayMs, resetAttempt: false };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_UI_DIR = path.resolve(__dirname, '..', 'ui');

export function resolvePackageEntry(pkgName, runtimeDir) {
  const pkgRoot = path.join(runtimeDir, 'node_modules', ...pkgName.split('/'));
  const pkgJsonPath = path.join(pkgRoot, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return null;

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const rootExport = pkg.exports?.['.'] ?? pkg.exports;
  let relEntry = null;

  if (typeof rootExport === 'string') {
    relEntry = rootExport;
  } else if (rootExport && typeof rootExport === 'object') {
    relEntry =
      (typeof rootExport.import === 'string' ? rootExport.import : rootExport.import?.default) ||
      (typeof rootExport.default === 'string' ? rootExport.default : null) ||
      (typeof rootExport.node === 'string' ? rootExport.node : rootExport.node?.import) ||
      (typeof rootExport.require === 'string' ? rootExport.require : null);
  }

  if (!relEntry) {
    relEntry = pkg.module || pkg.main || 'index.js';
  }

  const candidate = path.resolve(pkgRoot, relEntry);
  return fs.existsSync(candidate) ? candidate : null;
}

export async function loadRuntimeModule(pkgName, runtimeDir) {
  try {
    return await import(pkgName);
  } catch {
    const entry = resolvePackageEntry(pkgName, runtimeDir);
    if (!entry) {
      throw new Error(
        `Missing runtime dependency "${pkgName}". Run install.ps1 to install packages in ${runtimeDir}.`
      );
    }
    return import(pathToFileURL(entry).href);
  }
}

export async function startDaemon({
  runtimeDir = resolveRuntimeDir(),
  uiDir = DEFAULT_UI_DIR,
  host = '127.0.0.1',
  port = Number(process.env.WHATSAPP_PORT || 47821),
  skipSocket = process.env.WHATSAPP_SKIP_SOCKET === '1'
} = {}) {
  const store = createStore({ runtimeDir });

  const rawMessages = new Map();
  const MAX_RAW_CACHE = 500;

  function cacheRawMessage(waMsg) {
    const id = waMsg?.key?.id;
    if (!id) return;
    rawMessages.set(id, waMsg);
    if (rawMessages.size > MAX_RAW_CACHE) {
      const oldestKey = rawMessages.keys().next().value;
      rawMessages.delete(oldestKey);
    }
  }

  const status = {
    state: skipSocket ? 'idle' : 'connecting',
    selfJid: null,
    selfName: null,
    qrAvailable: false,
    qrDataUrl: null,
    lastError: null,
    connectedAt: null
  };

  let sock = null;
  let authHandle = null;
  let baileys = null;
  let QRCode = null;
  let logger = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let socketGeneration = 0;
  let stopped = false;

  function teardownSocket() {
    if (!sock) return;
    const prev = sock;
    sock = null;
    try {
      prev.ev?.removeAllListeners();
    } catch {
      // Ignore cleanup errors
    }
    try {
      prev.ws?.close();
    } catch {
      // Ignore cleanup errors
    }
  }

  const bridge = {
    getStatus: () => ({ ...status }),
    async sendText(jid, text) {
      if (!sock || status.state !== 'connected') {
        throw Object.assign(new Error('WhatsApp is not connected'), { statusCode: 503 });
      }
      const sent = await sock.sendMessage(jid, { text });
      const msg = store.upsertMessage(
        sent || {
          key: { id: `local-${Date.now()}`, remoteJid: jid, fromMe: true },
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { conversation: text }
        }
      );
      return msg;
    },
    async sendImage(jid, buffer, { mimetype, caption }) {
      if (!sock || status.state !== 'connected') {
        throw Object.assign(new Error('WhatsApp is not connected'), { statusCode: 503 });
      }
      const sent = await sock.sendMessage(jid, {
        image: buffer,
        mimetype,
        ...(caption ? { caption } : {})
      });
      const id = sent?.key?.id || `local-img-${Date.now()}`;
      const msg = store.upsertMessage(
        sent || {
          key: { id, remoteJid: jid, fromMe: true },
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { imageMessage: { caption: caption || '', mimetype } }
        }
      );
      const savedMedia = store.saveMediaFile(id, buffer, mimetype);
      return store.attachMedia(jid, id, savedMedia) || msg;
    },
    async markRead(_jid, keys) {
      if (!sock || status.state !== 'connected' || !keys?.length) return;
      try {
        await sock.readMessages(keys);
      } catch {
        // Non-fatal read receipt failure
      }
    },
    async logout() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      socketGeneration += 1;
      try {
        await sock?.logout();
      } catch {
        // Proceed with local auth wipe even if remote logout fails
      }
      teardownSocket();
      if (authHandle?.clear) {
        await authHandle.clear();
      }
      fs.rmSync(store.authDir, { recursive: true, force: true });
      fs.mkdirSync(store.authDir, { recursive: true });
      store.clearSessionData();
      status.state = 'disconnected';
      status.selfJid = null;
      status.selfName = null;
      status.qrAvailable = false;
      status.qrDataUrl = null;
      httpServer.broadcast('status', { ...status, unreadTotal: 0 });
      if (!skipSocket && !stopped) {
        scheduleReconnect(500);
      }
    },
    async reconnect() {
      if (skipSocket) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      reconnectAttempt = 0;
      await connectWhatsApp();
    }
  };

  const httpServer = createHttpServer({ store, bridge, uiDir, host, port });
  const addr = await httpServer.start();
  console.log(`[whatsapp-daemon] Listening on http://${addr.address}:${addr.port} (runtime: ${runtimeDir})`);

  async function downloadAndAttachMedia(waMsg, normalized) {
    if (!baileys || !sock || !normalized?.hasMedia || normalized.media) return;
    if (normalized.type !== 'image' && normalized.type !== 'audio' && normalized.type !== 'sticker') {
      return;
    }
    try {
      const buffer = await baileys.downloadMediaMessage(
        waMsg,
        'buffer',
        {},
        {
          logger,
          reuploadRequest: (m) => sock.updateMediaMessage(m)
        }
      );
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) return;
      const saved = store.saveMediaFile(normalized.id, buffer, normalized.mimetype);
      const updated = store.attachMedia(normalized.jid, normalized.id, saved);
      if (updated) {
        httpServer.broadcast('media', { jid: normalized.jid, message: updated });
      }
    } catch (err) {
      console.error(`[whatsapp-daemon] Media download failed for ${normalized.id}:`, err?.message || err);
    }
  }

  function scheduleReconnect(delayMs) {
    if (stopped || skipSocket) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWhatsApp().catch((err) => {
        status.lastError = err?.message || String(err);
        status.state = 'error';
        httpServer.broadcast('status', { ...status, unreadTotal: store.getTotalUnread() });
      });
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function connectWhatsApp() {
    if (stopped || skipSocket) return;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const gen = ++socketGeneration;
    teardownSocket();

    if (!baileys) {
      baileys = await loadRuntimeModule('@whiskeysockets/baileys', runtimeDir);
    }
    if (!QRCode) {
      const qrMod = await loadRuntimeModule('qrcode', runtimeDir);
      QRCode = qrMod.default || qrMod;
    }
    if (!logger) {
      const pinoMod = await loadRuntimeModule('pino', runtimeDir);
      const pino = pinoMod.default || pinoMod;
      logger = pino({ level: process.env.WHATSAPP_LOG_LEVEL || 'silent' });
    }

    if (stopped || gen !== socketGeneration) return;

    const makeWASocket = baileys.default || baileys.makeWASocket;
    const {
      fetchLatestBaileysVersion,
      DisconnectReason,
      makeCacheableSignalKeyStore,
      Browsers
    } = baileys;

    status.state = 'connecting';
    status.lastError = null;
    httpServer.broadcast('status', { ...status, unreadTotal: store.getTotalUnread() });

    const authDbPath = path.join(runtimeDir, 'auth.sqlite');
    if (!authHandle) {
      authHandle = createSqliteAuthState({ dbPath: authDbPath, baileys });
    }

    // Clean up orphaned legacy multi-file auth directory asynchronously when creds.json is absent
    const legacyCredsPath = path.join(store.authDir, 'creds.json');
    if (fs.existsSync(store.authDir) && !fs.existsSync(legacyCredsPath)) {
      void fs.promises
        .rm(store.authDir, { recursive: true, force: true })
        .catch(() => {
          // Non-fatal legacy cleanup failure
        });
    }

    const keys =
      typeof makeCacheableSignalKeyStore === 'function'
        ? makeCacheableSignalKeyStore(authHandle.state.keys, logger)
        : authHandle.state.keys;

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest?.version;
    } catch {
      // Fallback to Baileys default bundled version when offline
    }

    if (stopped || gen !== socketGeneration) return;

    const browser =
      typeof Browsers?.windows === 'function'
        ? Browsers.windows('Desktop')
        : ['Windows', 'Desktop', '10.0.22631'];

    const currentSock = makeWASocket({
      auth: {
        creds: authHandle.state.creds,
        keys
      },
      logger,
      ...(version ? { version } : {}),
      browser,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async (key) => rawMessages.get(key?.id)?.message
    });
    sock = currentSock;

    currentSock.ev.on('creds.update', async () => {
      if (gen !== socketGeneration) return;
      try {
        await authHandle.saveCreds();
      } catch (err) {
        console.error('[whatsapp-daemon] Failed to save creds:', err?.message || err);
      }
    });

    currentSock.ev.on('connection.update', async (update) => {
      if (gen !== socketGeneration) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          await QRCode.toFile(store.qrPath, qr, { width: 320, margin: 2 });
          status.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          status.qrAvailable = true;
          status.state = 'qr';
          console.log('[whatsapp-daemon] QR code generated; waiting for phone scan.');
          httpServer.broadcast('qr', { qrAvailable: true, qrDataUrl: status.qrDataUrl });
          httpServer.broadcast('status', { ...status, unreadTotal: store.getTotalUnread() });
        } catch (err) {
          status.lastError = err?.message || 'Failed to generate QR code';
        }
      }

      if (connection === 'open') {
        reconnectAttempt = 0;
        status.state = 'connected';
        status.qrAvailable = false;
        status.qrDataUrl = null;
        status.lastError = null;
        status.connectedAt = Date.now();
        status.selfJid = currentSock.user?.id || null;
        status.selfName = currentSock.user?.name || null;
        try {
          await authHandle.saveCreds();
        } catch {
          // Ignore
        }
        try {
          fs.rmSync(store.qrPath, { force: true });
        } catch {
          // Ignore
        }
        store.flush();
        console.log(`[whatsapp-daemon] Connected as ${status.selfName || status.selfJid || 'unknown'}`);
        httpServer.broadcast('status', { ...status, unreadTotal: store.getTotalUnread() });
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || 'closed';
        const decision = classifyDisconnectAction(statusCode, DisconnectReason, reconnectAttempt + 1);
        console.log(
          `[whatsapp-daemon] Connection closed (code=${statusCode ?? 'none'}, action=${decision.action}, reason=${reasonMsg})`
        );

        status.state = 'disconnected';
        status.qrAvailable = false;
        status.qrDataUrl = null;
        status.lastError = decision.action === 'replaced' ? 'Session replaced by another device/instance' : reasonMsg;
        httpServer.broadcast('status', { ...status, unreadTotal: store.getTotalUnread() });

        if (decision.clearAuth) {
          teardownSocket();
          await authHandle.clear();
          store.clearSessionData();
        }

        if (decision.resetAttempt) {
          reconnectAttempt = 0;
        } else {
          reconnectAttempt += 1;
        }

        if (decision.delayMs != null) {
          scheduleReconnect(decision.delayMs);
        }
      }
    });

    currentSock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [] }) => {
      if (gen !== socketGeneration) return;
      store.upsertContacts(contacts);
      store.upsertChats(chats);
      for (const m of messages) {
        cacheRawMessage(m);
        store.upsertMessage(m, { incrementUnread: false });
      }
      store.flush();
      console.log(
        `[whatsapp-daemon] History sync: ${chats.length} chats, ${contacts.length} contacts, ${messages.length} messages`
      );
      httpServer.broadcast('chats', { unreadTotal: store.getTotalUnread() });
    });

    currentSock.ev.on('contacts.upsert', (contacts) => {
      if (gen !== socketGeneration) return;
      store.upsertContacts(contacts);
      httpServer.broadcast('chats', { unreadTotal: store.getTotalUnread() });
    });

    currentSock.ev.on('contacts.update', (contacts) => {
      if (gen !== socketGeneration) return;
      store.upsertContacts(contacts);
    });

    currentSock.ev.on('chats.upsert', (chats) => {
      if (gen !== socketGeneration) return;
      store.upsertChats(chats);
      httpServer.broadcast('chats', { unreadTotal: store.getTotalUnread() });
    });

    currentSock.ev.on('chats.update', (chats) => {
      if (gen !== socketGeneration) return;
      store.upsertChats(chats);
      httpServer.broadcast('chats', { unreadTotal: store.getTotalUnread() });
    });

    currentSock.ev.on('messages.upsert', ({ messages = [], type }) => {
      if (gen !== socketGeneration) return;
      const isRealtime = type === 'notify';
      for (const waMsg of messages) {
        cacheRawMessage(waMsg);
        const saved = store.upsertMessage(waMsg, { incrementUnread: isRealtime });
        if (!saved) continue;
        httpServer.broadcast('message', {
          jid: saved.jid,
          message: saved,
          notify: isRealtime && !saved.fromMe,
          unreadTotal: store.getTotalUnread()
        });
        if (saved.hasMedia) {
          void downloadAndAttachMedia(waMsg, saved);
        }
      }
    });
  }

  if (!skipSocket) {
    connectWhatsApp().catch((err) => {
      status.state = 'error';
      status.lastError = err?.message || String(err);
      console.error('[whatsapp-daemon] Startup connection error:', status.lastError);
      httpServer.broadcast('status', { ...status, unreadTotal: store.getTotalUnread() });
    });
  }

  async function shutdown() {
    if (stopped) return;
    stopped = true;
    socketGeneration += 1;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    teardownSocket();
    authHandle?.close();
    store.flush();
    await httpServer.stop();
  }

  return { store, httpServer, addr, shutdown };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(__filename);
}

if (isDirectRun()) {
  const daemon = await startDaemon();
  const handleSignal = async () => {
    await daemon.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}
