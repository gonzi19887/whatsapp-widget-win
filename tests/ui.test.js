import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  escapeHtml,
  formatDuration,
  filterChats,
  extractImageFileFromItems,
  nextZoomLevel,
  renderMessageHtml
} from '../ui/app.js';
import { createStore } from '../daemon/store.js';
import { createHttpServer } from '../daemon/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '..', 'ui');

describe('ui/app.js helpers and rendering', () => {
  it('escapes HTML safely and formats voice note durations', () => {
    assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    assert.equal(formatDuration(0), '0:00');
    assert.equal(formatDuration(65), '1:05');
  });

  it('filters chats by contact name or last message text case-insensitively', () => {
    const chats = [
      { id: '1@s.whatsapp.net', name: 'Maria', lastMessageText: 'See you tomorrow' },
      { id: '2@s.whatsapp.net', name: 'Work Group', lastMessageText: 'Invoice attached' }
    ];
    assert.equal(filterChats(chats, 'invoice').length, 1);
    assert.equal(filterChats(chats, 'MARIA')[0].id, '1@s.whatsapp.net');
    assert.equal(filterChats(chats, '').length, 2);
  });

  it('extracts image file from clipboard/drop items and cycles lightbox zoom levels', () => {
    const fakeFile = { name: 'clip.png', type: 'image/png' };
    const found = extractImageFileFromItems([
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'image/png', getAsFile: () => fakeFile }
    ]);
    assert.equal(found, fakeFile);
    assert.equal(extractImageFileFromItems([]), null);

    assert.equal(nextZoomLevel(1), 1.75);
    assert.equal(nextZoomLevel(1.75), 2.5);
    assert.equal(nextZoomLevel(2.5), 1);
  });

  it('renders image bubbles with lightbox hooks and voice notes with HTML5 audio player', () => {
    const imgHtml = renderMessageHtml({
      id: 'm1',
      fromMe: false,
      type: 'image',
      text: 'Look <here>',
      timestamp: 1700000000000,
      media: { filename: 'm1_abcd1234.png', mimetype: 'image/png', size: 1200 }
    });
    assert.match(imgHtml, /data-lightbox-file="m1_abcd1234\.png"/);
    assert.match(imgHtml, /\/api\/media\/m1_abcd1234\.png/);
    assert.match(imgHtml, /Look &lt;here&gt;/);

    const audioHtml = renderMessageHtml({
      id: 'm2',
      fromMe: false,
      type: 'audio',
      ptt: true,
      seconds: 12,
      timestamp: 1700000010000,
      media: { filename: 'm2_efgh5678.ogg', mimetype: 'audio/ogg', size: 4200 }
    });
    assert.match(audioHtml, /<audio[^>]+controls/);
    assert.match(audioHtml, /\/api\/media\/m2_efgh5678\.ogg/);
    assert.match(audioHtml, /0:12/);
  });
});

describe('ui static assets served by daemon/http.js', () => {
  it('serves index.html, styles.css, and app.js with all required widget controls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ui-serve-'));
    const store = createStore({ runtimeDir: tmpDir });
    const bridge = {
      getStatus: () => ({ state: 'qr', qrAvailable: false }),
      sendText: async () => null,
      sendImage: async () => null,
      markRead: async () => {},
      logout: async () => {},
      reconnect: async () => {}
    };
    const server = createHttpServer({ store, bridge, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
    const addr = await server.start();
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
      const html = await htmlRes.text();
      for (const requiredId of [
        'id="qr-view"',
        'id="chat-list"',
        'id="conversation-view"',
        'id="composer-input"',
        'id="image-file-input"',
        'id="drop-overlay"',
        'id="lightbox"',
        'id="btn-copy-image"',
        'id="btn-open-image"',
        'id="btn-zoom-image"',
        'id="btn-hide-panel"',
        'id="resize-grip"',
        'data-drag-handle'
      ]) {
        assert.ok(html.includes(requiredId), `index.html missing ${requiredId}`);
      }

      const cssRes = await fetch(`${base}/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

      const jsRes = await fetch(`${base}/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') || '', /javascript/);
    } finally {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
