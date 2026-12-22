import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStore, extractMessageInfo, resolveRuntimeDir } from '../daemon/store.js';
import { createHttpServer } from '../daemon/http.js';
import { resolvePackageEntry, classifyDisconnectAction } from '../daemon/index.js';
import { createSqliteAuthState } from '../daemon/auth.js';

function makeTempDir(prefix = 'wa-widget-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('daemon/store.js', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves runtime dir under LOCALAPPDATA by default and respects WHATSAPP_RUNTIME_DIR override', () => {
    const defaultDir = resolveRuntimeDir({ LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' });
    assert.equal(defaultDir, path.join('C:\\Users\\demo\\AppData\\Local', 'whatsapp-widget-win'));

    const customDir = resolveRuntimeDir({
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      WHATSAPP_RUNTIME_DIR: 'D:\\custom-wa'
    });
    assert.equal(customDir, 'D:\\custom-wa');
  });

  it('normalizes text, image, ephemeral, and voice note messages and ignores broadcast status', () => {
    const textMsg = extractMessageInfo({
      key: { id: 'm1', remoteJid: '573001112233@s.whatsapp.net', fromMe: false },
      pushName: 'Ana',
      messageTimestamp: 1700000000,
      message: { conversation: 'Hello there' }
    });
    assert.equal(textMsg.type, 'text');
    assert.equal(textMsg.text, 'Hello there');
    assert.equal(textMsg.timestamp, 1700000000000);

    const imgMsg = extractMessageInfo({
      key: { id: 'm2', remoteJid: '573001112233@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1700000010,
      message: {
        ephemeralMessage: {
          message: {
            imageMessage: { caption: 'Receipt', mimetype: 'image/jpeg' }
          }
        }
      }
    });
    assert.equal(imgMsg.type, 'image');
    assert.equal(imgMsg.text, 'Receipt');
    assert.equal(imgMsg.hasMedia, true);
    assert.equal(imgMsg.mimetype, 'image/jpeg');

    const audioMsg = extractMessageInfo({
      key: { id: 'm3', remoteJid: '573001112233@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1700000020,
      message: {
        audioMessage: { ptt: true, seconds: 14, mimetype: 'audio/ogg; codecs=opus' }
      }
    });
    assert.equal(audioMsg.type, 'audio');
    assert.equal(audioMsg.ptt, true);
    assert.equal(audioMsg.seconds, 14);
    assert.equal(audioMsg.hasMedia, true);

    const ignored = extractMessageInfo({
      key: { id: 'm4', remoteJid: 'status@broadcast', fromMe: false },
      message: { conversation: 'story' }
    });
    assert.equal(ignored, null);
  });

  it('persists chats, unread counts, read receipts, and media cache safely outside repo', () => {
    const store = createStore({ runtimeDir: tmpDir });
    store.upsertContacts([{ id: '573001112233@s.whatsapp.net', name: 'Carlos' }]);
    const saved = store.upsertMessage(
      {
        key: { id: 'msg-1', remoteJid: '573001112233@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1700000100,
        message: { imageMessage: { caption: 'Check this', mimetype: 'image/png' } }
      },
      { incrementUnread: true }
    );
    assert.ok(saved);
    assert.equal(store.getTotalUnread(), 1);

    const media = store.saveMediaFile('msg-1', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
    store.attachMedia('573001112233@s.whatsapp.net', 'msg-1', media);

    // Path traversal must be rejected
    assert.equal(store.getMediaPath('../store.json'), null);
    assert.equal(store.getMediaPath('..\\auth\\creds.json'), null);
    assert.ok(store.getMediaPath(media.filename));

    store.flush();

    // Reload from disk to verify durability
    const reloaded = createStore({ runtimeDir: tmpDir });
    const chats = reloaded.getChats();
    assert.equal(chats.length, 1);
    assert.equal(chats[0].name, 'Carlos');
    assert.equal(chats[0].unreadCount, 1);

    const msgs = reloaded.getMessages('573001112233@s.whatsapp.net');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].media.filename, media.filename);

    const readKeys = reloaded.markChatRead('573001112233@s.whatsapp.net');
    assert.equal(readKeys.length, 1);
    assert.equal(reloaded.getTotalUnread(), 0);
  });
});

describe('daemon/http.js', () => {
  let tmpDir;
  let uiDir;
  let store;
  let server;
  let baseUrl;
  let sentTexts;
  let sentImages;
  let copiedPaths;
  let openedPaths;
  let readCalls;

  beforeEach(async () => {
    tmpDir = makeTempDir('wa-http-');
    uiDir = path.join(tmpDir, 'ui');
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');

    store = createStore({ runtimeDir: tmpDir });
    sentTexts = [];
    sentImages = [];
    copiedPaths = [];
    openedPaths = [];
    readCalls = [];

    const bridge = {
      getStatus: () => ({
        state: 'connected',
        selfJid: '12345@s.whatsapp.net',
        selfName: 'Oscar',
        qrAvailable: false,
        qrDataUrl: null,
        lastError: null,
        connectedAt: 1700000000000
      }),
      sendText: async (jid, text) => {
        sentTexts.push({ jid, text });
        return store.upsertMessage({
          key: { id: `sent-${sentTexts.length}`, remoteJid: jid, fromMe: true },
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { conversation: text }
        });
      },
      sendImage: async (jid, buffer, opts) => {
        sentImages.push({ jid, size: buffer.length, ...opts });
        const id = `img-${sentImages.length}`;
        const msg = store.upsertMessage({
          key: { id, remoteJid: jid, fromMe: true },
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { imageMessage: { caption: opts.caption || '', mimetype: opts.mimetype } }
        });
        const media = store.saveMediaFile(id, buffer, opts.mimetype);
        store.attachMedia(jid, id, media);
        return store.getMessages(jid).find((m) => m.id === id) || msg;
      },
      markRead: async (jid, keys) => {
        readCalls.push({ jid, keys });
      },
      logout: async () => {},
      reconnect: async () => {},
      copyMediaToClipboard: async (filePath) => {
        copiedPaths.push(filePath);
      },
      openMediaExternally: async (filePath) => {
        openedPaths.push(filePath);
      }
    };

    server = createHttpServer({ store, bridge, uiDir, host: '127.0.0.1', port: 0 });
    const addr = await server.start();
    assert.equal(addr.address, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves status, chats, messages, text send, image upload, range media streaming, clipboard copy, and open', async () => {
    const jid = '573009998877@s.whatsapp.net';
    store.upsertMessage(
      {
        key: { id: 'in-1', remoteJid: jid, fromMe: false },
        pushName: 'Laura',
        messageTimestamp: 1700000500,
        message: { conversation: 'Hi Oscar' }
      },
      { incrementUnread: true }
    );

    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.state, 'connected');
    assert.equal(statusJson.unreadTotal, 1);
    assert.equal(statusJson.lastIncoming.sender, 'Laura');
    assert.equal(statusJson.lastIncoming.text, 'Hi Oscar');

    const chatsRes = await fetch(`${baseUrl}/api/chats`);
    const chatsJson = await chatsRes.json();
    assert.equal(chatsJson.chats.length, 1);
    assert.equal(chatsJson.chats[0].name, 'Laura');

    // Mark read
    const readRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(jid)}/read`, { method: 'POST' });
    assert.equal(readRes.status, 200);
    assert.equal((await readRes.json()).unreadTotal, 0);
    assert.equal(readCalls.length, 1);

    // Send text
    const sendRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(jid)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'On my way!' })
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0].text, 'On my way!');

    // Send image via dataUrl (Ctrl+V / drop / file picker payload)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imgRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(jid)}/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
        caption: 'Screenshot'
      })
    });
    assert.equal(imgRes.status, 200);
    const imgJson = await imgRes.json();
    assert.equal(sentImages.length, 1);
    assert.equal(sentImages[0].caption, 'Screenshot');
    assert.ok(imgJson.message.media.filename);

    const mediaFile = imgJson.message.media.filename;
    const mediaRes = await fetch(`${baseUrl}/api/media/${encodeURIComponent(mediaFile)}`, {
      headers: { Range: 'bytes=0-3' }
    });
    assert.equal(mediaRes.status, 206);
    assert.equal(mediaRes.headers.get('content-range'), `bytes 0-3/${pngBytes.length}`);
    const partial = Buffer.from(await mediaRes.arrayBuffer());
    assert.deepEqual(partial, pngBytes.subarray(0, 4));

    // Copy to Windows clipboard & open in Windows viewer
    const copyRes = await fetch(`${baseUrl}/api/media/${encodeURIComponent(mediaFile)}/copy`, { method: 'POST' });
    assert.equal(copyRes.status, 200);
    assert.equal(copiedPaths.length, 1);

    const openRes = await fetch(`${baseUrl}/api/media/${encodeURIComponent(mediaFile)}/open`, { method: 'POST' });
    assert.equal(openRes.status, 200);
    assert.equal(openedPaths.length, 1);

    // Traversal rejected
    const badRes = await fetch(`${baseUrl}/api/media/..%2Fstore.json`);
    assert.equal(badRes.status, 400);
  });

  it('rejects empty text and invalid image payloads with 400', async () => {
    const jid = encodeURIComponent('573009998877@s.whatsapp.net');
    const badText = await fetch(`${baseUrl}/api/chats/${jid}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ' })
    });
    assert.equal(badText.status, 400);

    const badImg = await fetch(`${baseUrl}/api/chats/${jid}/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUrl: 'not-a-valid-image' })
    });
    assert.equal(badImg.status, 400);
  });
});

describe('daemon/index.js runtime module resolver', () => {
  it('resolves ESM entry point from external runtimeDir node_modules', () => {
    const tmpDir = makeTempDir('wa-resolver-');
    try {
      const pkgDir = path.join(tmpDir, 'node_modules', '@scope', 'fake-pkg');
      fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: '@scope/fake-pkg', exports: { '.': { import: './dist/index.mjs' } } })
      );
      fs.writeFileSync(path.join(pkgDir, 'dist', 'index.mjs'), 'export const ok = true;\n');

      const entry = resolvePackageEntry('@scope/fake-pkg', tmpDir);
      assert.equal(entry, path.join(pkgDir, 'dist', 'index.mjs'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies disconnect codes so restartRequired reconnects fast without wiping auth', () => {
    const reasons = {
      loggedOut: 401,
      restartRequired: 515,
      connectionReplaced: 440,
      badSession: 500
    };
    assert.deepEqual(classifyDisconnectAction(515, reasons, 0), {
      action: 'reconnect',
      clearAuth: false,
      delayMs: 300,
      resetAttempt: true
    });
    assert.deepEqual(classifyDisconnectAction(401, reasons, 0), {
      action: 'logout',
      clearAuth: true,
      delayMs: 1000,
      resetAttempt: true
    });
    assert.deepEqual(classifyDisconnectAction(440, reasons, 0), {
      action: 'replaced',
      clearAuth: false,
      delayMs: null,
      resetAttempt: false
    });
    const backoff = classifyDisconnectAction(428, reasons, 2);
    assert.equal(backoff.action, 'reconnect');
    assert.equal(backoff.clearAuth, false);
    assert.equal(backoff.delayMs, 4000);
  });
});

describe('daemon/auth.js SQLite auth state', () => {
  it('persists creds and signal keys atomically across reloads and clears cleanly', async () => {
    const tmpDir = makeTempDir('wa-auth-');
    const dbPath = path.join(tmpDir, 'auth.sqlite');
    const mockBaileys = {
      initAuthCreds: () => ({
        registered: false,
        noiseKey: { private: Buffer.from([1, 2, 3]), public: Buffer.from([4, 5, 6]) }
      }),
      BufferJSON: {
        replacer: (_k, value) => {
          if (Buffer.isBuffer(value) || value instanceof Uint8Array || value?.type === 'Buffer') {
            return { type: 'Buffer', data: Buffer.from(value?.data || value).toString('base64') };
          }
          return value;
        },
        reviver: (_k, value) => {
          if (value && typeof value === 'object' && value.type === 'Buffer' && typeof value.data === 'string') {
            return Buffer.from(value.data, 'base64');
          }
          return value;
        }
      },
      proto: {
        Message: {
          AppStateSyncKeyData: {
            fromObject: (obj) => ({ ...obj, hydrated: true })
          }
        }
      }
    };

    let auth1 = null;
    let auth2 = null;
    try {
      auth1 = createSqliteAuthState({ dbPath, baileys: mockBaileys });
      auth1.state.creds.registered = true;
      auth1.state.creds.me = { id: '573001112233@s.whatsapp.net', name: 'Oscar' };
      await auth1.saveCreds();
      await auth1.state.keys.set({
        'pre-key': { '1': { key: Buffer.from([9, 8, 7]) } },
        'app-state-sync-key': { 'k1': { keyData: Buffer.from([5, 5]) } }
      });
      auth1.close();
      auth1 = null;

      // Reopen and verify persistence
      auth2 = createSqliteAuthState({ dbPath, baileys: mockBaileys });
      assert.equal(auth2.state.creds.registered, true);
      assert.equal(auth2.state.creds.me.id, '573001112233@s.whatsapp.net');
      assert.ok(Buffer.isBuffer(auth2.state.creds.noiseKey.private));
      assert.deepEqual([...auth2.state.creds.noiseKey.private], [1, 2, 3]);

      const preKeys = await auth2.state.keys.get('pre-key', ['1', 'missing']);
      assert.deepEqual([...preKeys['1'].key], [9, 8, 7]);
      assert.equal(preKeys.missing, undefined);

      const syncKeys = await auth2.state.keys.get('app-state-sync-key', ['k1']);
      assert.equal(syncKeys.k1.hydrated, true);

      // Delete a key with null
      await auth2.state.keys.set({ 'pre-key': { '1': null } });
      const afterDelete = await auth2.state.keys.get('pre-key', ['1']);
      assert.equal(afterDelete['1'], undefined);

      // Clear wipes creds and keys cleanly
      await auth2.clear();
      assert.equal(auth2.state.creds.registered, false);
      const afterClear = await auth2.state.keys.get('app-state-sync-key', ['k1']);
      assert.equal(afterClear.k1, undefined);
    } finally {
      auth1?.close();
      auth2?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
