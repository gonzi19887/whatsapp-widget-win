import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'video/mp4': '.mp4'
};

export function resolveRuntimeDir(env = process.env) {
  if (env.WHATSAPP_RUNTIME_DIR && env.WHATSAPP_RUNTIME_DIR.trim()) {
    return env.WHATSAPP_RUNTIME_DIR.trim();
  }
  const base = env.LOCALAPPDATA || env.APPDATA || os.tmpdir();
  return path.join(base, 'whatsapp-widget-win');
}

function toUnixMs(rawTs) {
  if (rawTs == null) return Date.now();
  let num;
  if (typeof rawTs === 'object' && typeof rawTs.toNumber === 'function') {
    num = rawTs.toNumber();
  } else {
    num = Number(rawTs);
  }
  if (!Number.isFinite(num) || num <= 0) return Date.now();
  return num < 1e12 ? num * 1000 : num;
}

function unwrapMessageContent(message) {
  let current = message;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current;
}

export function extractMessageInfo(waMsg) {
  if (!waMsg || !waMsg.key) return null;
  const jid = waMsg.key.remoteJid;
  const id = waMsg.key.id;
  if (!jid || !id || jid === 'status@broadcast' || jid.endsWith('@broadcast')) {
    return null;
  }

  const content = unwrapMessageContent(waMsg.message);
  if (!content || typeof content !== 'object') return null;

  let type = null;
  let text = '';
  let mimetype = null;
  let hasMedia = false;
  let ptt = false;
  let seconds = 0;

  if (typeof content.conversation === 'string') {
    type = 'text';
    text = content.conversation;
  } else if (content.extendedTextMessage?.text) {
    type = 'text';
    text = content.extendedTextMessage.text;
  } else if (content.imageMessage) {
    type = 'image';
    text = content.imageMessage.caption || '';
    mimetype = content.imageMessage.mimetype || 'image/jpeg';
    hasMedia = true;
  } else if (content.audioMessage) {
    type = 'audio';
    mimetype = content.audioMessage.mimetype || 'audio/ogg; codecs=opus';
    ptt = Boolean(content.audioMessage.ptt);
    seconds = Number(content.audioMessage.seconds || 0);
    hasMedia = true;
  } else if (content.stickerMessage) {
    type = 'sticker';
    mimetype = content.stickerMessage.mimetype || 'image/webp';
    hasMedia = true;
  } else if (content.videoMessage) {
    type = 'video';
    text = content.videoMessage.caption || '';
    mimetype = content.videoMessage.mimetype || 'video/mp4';
  } else if (content.documentMessage) {
    type = 'document';
    text = content.documentMessage.caption || content.documentMessage.fileName || '[Document]';
    mimetype = content.documentMessage.mimetype || 'application/octet-stream';
  } else if (content.reactionMessage) {
    return null;
  } else {
    return null;
  }

  return {
    id,
    jid,
    fromMe: Boolean(waMsg.key.fromMe),
    participant: waMsg.key.participant || null,
    pushName: waMsg.pushName || null,
    timestamp: toUnixMs(waMsg.messageTimestamp),
    type,
    text,
    mimetype,
    hasMedia,
    ptt,
    seconds,
    media: null
  };
}

function previewForMessage(msg) {
  if (msg.text && msg.text.trim()) {
    return msg.type === 'image' ? `[Image] ${msg.text.trim()}` : msg.text.trim();
  }
  switch (msg.type) {
    case 'image':
      return '[Image]';
    case 'audio':
      return msg.ptt ? '[Voice note]' : '[Audio]';
    case 'sticker':
      return '[Sticker]';
    case 'video':
      return '[Video]';
    case 'document':
      return '[Document]';
    default:
      return '';
  }
}

function extensionFromMime(mimetype) {
  if (!mimetype) return '.bin';
  const clean = String(mimetype).split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[clean] || '.bin';
}

export function createStore({ runtimeDir = resolveRuntimeDir(), maxMessagesPerChat = 100 } = {}) {
  const authDir = path.join(runtimeDir, 'auth');
  const mediaDir = path.join(runtimeDir, 'media');
  const storePath = path.join(runtimeDir, 'store.json');
  const qrPath = path.join(runtimeDir, 'qr.png');

  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });

  const state = {
    contacts: {},
    chats: {},
    messages: {}
  };

  if (fs.existsSync(storePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.contacts && typeof parsed.contacts === 'object') state.contacts = parsed.contacts;
        if (parsed.chats && typeof parsed.chats === 'object') state.chats = parsed.chats;
        if (parsed.messages && typeof parsed.messages === 'object') state.messages = parsed.messages;
      }
    } catch {
      // Corrupt store file is ignored so the daemon starts cleanly
    }
  }

  let saveTimer = null;

  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const tmpPath = `${storePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state), 'utf8');
    fs.renameSync(tmpPath, storePath);
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        flush();
      } catch {
        // Non-fatal background flush failure
      }
    }, 350);
    saveTimer.unref?.();
  }

  function upsertContacts(list = []) {
    let changed = false;
    for (const c of list) {
      if (!c || !c.id) continue;
      const prev = state.contacts[c.id] || { id: c.id };
      state.contacts[c.id] = {
        id: c.id,
        name: c.name || prev.name || null,
        notify: c.notify || prev.notify || null,
        verifiedName: c.verifiedName || prev.verifiedName || null
      };
      changed = true;
    }
    if (changed) scheduleSave();
  }

  function upsertChats(list = []) {
    let changed = false;
    for (const chat of list) {
      if (!chat || !chat.id || chat.id === 'status@broadcast' || chat.id.endsWith('@broadcast')) {
        continue;
      }
      const prev = state.chats[chat.id] || {
        id: chat.id,
        name: null,
        unreadCount: 0,
        lastMessageTs: 0,
        lastMessageText: '',
        lastMessageType: null,
        lastMessageFromMe: false
      };
      const ts = chat.conversationTimestamp ? toUnixMs(chat.conversationTimestamp) : prev.lastMessageTs;
      state.chats[chat.id] = {
        ...prev,
        name: chat.name || chat.subject || prev.name,
        unreadCount: typeof chat.unreadCount === 'number' && chat.unreadCount >= 0
          ? chat.unreadCount
          : prev.unreadCount,
        lastMessageTs: Math.max(prev.lastMessageTs || 0, ts || 0)
      };
      changed = true;
    }
    if (changed) scheduleSave();
  }

  function upsertMessage(waMsg, { incrementUnread = false } = {}) {
    const normalized = extractMessageInfo(waMsg);
    if (!normalized) return null;

    const { jid } = normalized;
    const list = state.messages[jid] || (state.messages[jid] = []);
    const existingIdx = list.findIndex((m) => m.id === normalized.id);
    if (existingIdx >= 0) {
      const existing = list[existingIdx];
      list[existingIdx] = {
        ...existing,
        ...normalized,
        media: existing.media || normalized.media
      };
    } else {
      list.push(normalized);
      list.sort((a, b) => a.timestamp - b.timestamp);
      if (list.length > maxMessagesPerChat) {
        list.splice(0, list.length - maxMessagesPerChat);
      }
    }

    if (!normalized.fromMe && normalized.pushName && !jid.endsWith('@g.us')) {
      upsertContacts([{ id: jid, notify: normalized.pushName }]);
    }

    const prevChat = state.chats[jid] || {
      id: jid,
      name: null,
      unreadCount: 0,
      lastMessageTs: 0,
      lastMessageText: '',
      lastMessageType: null,
      lastMessageFromMe: false
    };

    const isNewer = normalized.timestamp >= (prevChat.lastMessageTs || 0);
    const shouldInc = incrementUnread && !normalized.fromMe && existingIdx < 0;

    state.chats[jid] = {
      ...prevChat,
      name: prevChat.name || (!normalized.fromMe && !jid.endsWith('@g.us') ? normalized.pushName : null),
      unreadCount: shouldInc ? (prevChat.unreadCount || 0) + 1 : (prevChat.unreadCount || 0),
      lastMessageTs: isNewer ? normalized.timestamp : prevChat.lastMessageTs,
      lastMessageText: isNewer ? previewForMessage(normalized) : prevChat.lastMessageText,
      lastMessageType: isNewer ? normalized.type : prevChat.lastMessageType,
      lastMessageFromMe: isNewer ? normalized.fromMe : prevChat.lastMessageFromMe
    };

    scheduleSave();
    return list.find((m) => m.id === normalized.id) || normalized;
  }

  function saveMediaFile(msgId, buffer, mimetype) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('Media buffer must be non-empty');
    }
    const safeId = String(msgId || 'media').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'media';
    const hash = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 8);
    const ext = extensionFromMime(mimetype);
    const filename = `${safeId}_${hash}${ext}`;
    const filePath = path.join(mediaDir, filename);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, filePath);
    return {
      filename,
      mimetype: String(mimetype || 'application/octet-stream').split(';')[0].trim(),
      size: buffer.length,
      filePath
    };
  }

  function attachMedia(jid, msgId, mediaInfo) {
    const list = state.messages[jid];
    if (!list) return null;
    const msg = list.find((m) => m.id === msgId);
    if (!msg) return null;
    msg.media = {
      filename: mediaInfo.filename,
      mimetype: mediaInfo.mimetype,
      size: mediaInfo.size
    };
    scheduleSave();
    return msg;
  }

  function getMediaPath(filename) {
    if (typeof filename !== 'string' || !filename) return null;
    if (path.basename(filename) !== filename) return null;
    if (!SAFE_FILENAME_RE.test(filename) || filename.includes('..')) return null;
    const resolved = path.resolve(mediaDir, filename);
    const base = path.resolve(mediaDir) + path.sep;
    if (!resolved.startsWith(base)) return null;
    return resolved;
  }

  function markChatRead(jid) {
    const chat = state.chats[jid];
    if (chat) {
      chat.unreadCount = 0;
      scheduleSave();
    }
    const list = state.messages[jid] || [];
    return list
      .filter((m) => !m.fromMe)
      .slice(-5)
      .map((m) => ({
        remoteJid: jid,
        id: m.id,
        ...(m.participant ? { participant: m.participant } : {})
      }));
  }

  function resolveDisplayName(jid, chat) {
    const contact = state.contacts[jid];
    return (
      contact?.name ||
      chat?.name ||
      contact?.verifiedName ||
      contact?.notify ||
      jid.split('@')[0]
    );
  }

  function getChats(limit = 50) {
    return Object.values(state.chats)
      .filter((c) => c && c.id && c.id !== 'status@broadcast' && !c.id.endsWith('@broadcast'))
      .map((c) => ({
        id: c.id,
        name: resolveDisplayName(c.id, c),
        isGroup: c.id.endsWith('@g.us'),
        unreadCount: c.unreadCount || 0,
        lastMessageTs: c.lastMessageTs || 0,
        lastMessageText: c.lastMessageText || '',
        lastMessageType: c.lastMessageType || null,
        lastMessageFromMe: Boolean(c.lastMessageFromMe)
      }))
      .sort((a, b) => b.lastMessageTs - a.lastMessageTs)
      .slice(0, limit);
  }

  function getMessages(jid, limit = 60) {
    const list = state.messages[jid] || [];
    return list.slice(-limit);
  }

  function getTotalUnread() {
    let total = 0;
    for (const chat of Object.values(state.chats)) {
      if (chat && typeof chat.unreadCount === 'number' && chat.unreadCount > 0) {
        total += chat.unreadCount;
      }
    }
    return total;
  }

  function getLastIncoming() {
    let latest = null;
    for (const [jid, list] of Object.entries(state.messages)) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const msg = list[i];
        if (!msg || msg.fromMe) continue;
        if (!latest || msg.timestamp > latest.timestamp) {
          latest = {
            id: msg.id,
            jid,
            sender: resolveDisplayName(jid, state.chats[jid]),
            text: previewForMessage(msg),
            type: msg.type,
            timestamp: msg.timestamp
          };
        }
        break;
      }
    }
    return latest;
  }

  function clearSessionData() {
    state.contacts = {};
    state.chats = {};
    state.messages = {};
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    for (const target of [storePath, qrPath]) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  return {
    runtimeDir,
    authDir,
    mediaDir,
    storePath,
    qrPath,
    upsertContacts,
    upsertChats,
    upsertMessage,
    saveMediaFile,
    attachMedia,
    getMediaPath,
    markChatRead,
    getChats,
    getMessages,
    getTotalUnread,
    getLastIncoming,
    clearSessionData,
    flush
  };
}
