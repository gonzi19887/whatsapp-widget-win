const ZOOM_STEPS = [1, 1.75, 2.5];

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatDuration(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function filterChats(chats = [], query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return chats;
  return chats.filter(
    (c) =>
      String(c.name || '').toLowerCase().includes(q) ||
      String(c.lastMessageText || '').toLowerCase().includes(q)
  );
}

export function extractImageFileFromItems(items) {
  if (!items) return null;
  for (const item of items) {
    if (item && item.kind === 'file' && typeof item.type === 'string' && item.type.startsWith('image/')) {
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file) return file;
    }
  }
  return null;
}

export function nextZoomLevel(current = 1) {
  const idx = ZOOM_STEPS.findIndex((z) => Math.abs(z - current) < 0.01);
  if (idx < 0 || idx === ZOOM_STEPS.length - 1) return ZOOM_STEPS[0];
  return ZOOM_STEPS[idx + 1];
}

export function renderMessageHtml(msg, { isGroup = false } = {}) {
  const side = msg.fromMe ? 'out' : 'in';
  const senderLine =
    isGroup && !msg.fromMe && msg.pushName
      ? `<div class="bubble-sender">${escapeHtml(msg.pushName)}</div>`
      : '';

  let bodyHtml = '';

  if (msg.type === 'image' || msg.type === 'sticker') {
    if (msg.media?.filename) {
      const safeFile = escapeHtml(msg.media.filename);
      const safeCaption = escapeHtml(msg.text || '');
      bodyHtml += `<div class="bubble-img-wrap"><img class="bubble-img" src="/api/media/${encodeURIComponent(
        msg.media.filename
      )}" data-lightbox-file="${safeFile}" data-lightbox-caption="${safeCaption}" alt="Image" loading="lazy" /></div>`;
    } else {
      bodyHtml += `<div class="bubble-media-pending">Loading image...</div>`;
    }
    if (msg.text) {
      bodyHtml += `<div class="bubble-text">${escapeHtml(msg.text)}</div>`;
    }
  } else if (msg.type === 'audio') {
    const label = msg.ptt ? 'Voice note' : 'Audio';
    const dur = formatDuration(msg.seconds);
    if (msg.media?.filename) {
      bodyHtml += `<div class="audio-box">
        <div class="audio-meta"><span>🎙 ${label}</span><span>${dur}</span></div>
        <audio controls preload="metadata" src="/api/media/${encodeURIComponent(msg.media.filename)}"></audio>
      </div>`;
    } else {
      bodyHtml += `<div class="bubble-media-pending">Loading ${label.toLowerCase()} (${dur})...</div>`;
    }
  } else {
    bodyHtml += `<div class="bubble-text">${escapeHtml(msg.text || `[${msg.type || 'message'}]`)}</div>`;
  }

  return `<div class="msg-row ${side}" data-msg-id="${escapeHtml(msg.id)}">
    <div class="bubble">
      ${senderLine}
      ${bodyHtml}
      <div class="bubble-time">${escapeHtml(formatTime(msg.timestamp))}</div>
    </div>
  </div>`;
}

function getInitials(name) {
  const clean = String(name || '?').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase() || '?';
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

function initApp() {
  const els = {
    statusDot: document.getElementById('status-dot'),
    statusLabel: document.getElementById('status-label'),
    totalUnreadPill: document.getElementById('total-unread-pill'),
    btnReconnect: document.getElementById('btn-reconnect'),
    btnLogout: document.getElementById('btn-logout'),
    qrView: document.getElementById('qr-view'),
    qrImage: document.getElementById('qr-image'),
    qrPlaceholder: document.getElementById('qr-placeholder'),
    btnRefreshQr: document.getElementById('btn-refresh-qr'),
    workspace: document.getElementById('workspace'),
    chatSearch: document.getElementById('chat-search'),
    chatList: document.getElementById('chat-list'),
    conversationView: document.getElementById('conversation-view'),
    emptyState: document.getElementById('empty-state'),
    chatHeader: document.getElementById('chat-header'),
    btnBack: document.getElementById('btn-back'),
    activeChatName: document.getElementById('active-chat-name'),
    activeChatSub: document.getElementById('active-chat-sub'),
    messagesList: document.getElementById('messages-list'),
    dropOverlay: document.getElementById('drop-overlay'),
    stagedBar: document.getElementById('staged-image-bar'),
    stagedPreview: document.getElementById('staged-image-preview'),
    stagedName: document.getElementById('staged-image-name'),
    btnClearStaged: document.getElementById('btn-clear-staged'),
    composerForm: document.getElementById('composer-form'),
    imageFileInput: document.getElementById('image-file-input'),
    btnPickImage: document.getElementById('btn-pick-image'),
    composerInput: document.getElementById('composer-input'),
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightbox-img'),
    lightboxCaption: document.getElementById('lightbox-caption'),
    btnZoomImage: document.getElementById('btn-zoom-image'),
    btnCopyImage: document.getElementById('btn-copy-image'),
    btnOpenImage: document.getElementById('btn-open-image'),
    btnCloseLightbox: document.getElementById('btn-close-lightbox'),
    toast: document.getElementById('toast')
  };

  const uiState = {
    status: { state: 'connecting', unreadTotal: 0, qrAvailable: false },
    chats: [],
    activeJid: null,
    messages: [],
    stagedImage: null,
    lightboxFile: null,
    lightboxZoom: 1,
    sending: false
  };

  let toastTimer = null;
  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2400);
  }

  async function api(pathUrl, options = {}) {
    const res = await fetch(pathUrl, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function updateStatusView(nextStatus) {
    uiState.status = { ...uiState.status, ...nextStatus };
    const st = uiState.status.state || 'connecting';

    els.statusDot.className = `brand-dot ${st}`;
    const labelMap = {
      connected: uiState.status.selfName ? `Connected · ${uiState.status.selfName}` : 'Connected',
      qr: 'Scan QR to link',
      connecting: 'Connecting...',
      disconnected: 'Reconnecting...',
      idle: 'Local idle',
      error: uiState.status.lastError || 'Connection error'
    };
    els.statusLabel.textContent = labelMap[st] || st;

    const unread = Number(uiState.status.unreadTotal || 0);
    if (unread > 0) {
      els.totalUnreadPill.textContent = unread > 99 ? '99+' : String(unread);
      els.totalUnreadPill.classList.remove('hidden');
      document.title = `(${unread}) WhatsApp Widget`;
    } else {
      els.totalUnreadPill.classList.add('hidden');
      document.title = 'WhatsApp Widget';
    }

    const showQr = st === 'qr' || (uiState.status.qrAvailable && st !== 'connected');
    els.qrView.classList.toggle('hidden', !showQr);
    els.workspace.classList.toggle('hidden', showQr);

    if (showQr) {
      if (uiState.status.qrDataUrl) {
        els.qrImage.src = uiState.status.qrDataUrl;
        els.qrImage.classList.remove('hidden');
        els.qrPlaceholder.classList.add('hidden');
      } else if (uiState.status.qrAvailable) {
        els.qrImage.src = `/api/qr?t=${Date.now()}`;
        els.qrImage.classList.remove('hidden');
        els.qrPlaceholder.classList.add('hidden');
      } else {
        els.qrImage.classList.add('hidden');
        els.qrPlaceholder.classList.remove('hidden');
      }
    }
  }

  function renderChats() {
    const filtered = filterChats(uiState.chats, els.chatSearch.value);
    if (filtered.length === 0) {
      els.chatList.innerHTML = `<div class="empty-state"><p>No chats yet.</p></div>`;
      return;
    }

    els.chatList.innerHTML = filtered
      .map((chat) => {
        const activeClass = chat.id === uiState.activeJid ? 'active' : '';
        const badge = chat.unreadCount > 0 ? `<span class="badge">${chat.unreadCount}</span>` : '';
        const prefix = chat.lastMessageFromMe ? 'You: ' : '';
        return `<div class="chat-item ${activeClass}" data-jid="${escapeHtml(chat.id)}" role="listitem">
          <div class="avatar">${escapeHtml(getInitials(chat.name))}</div>
          <div class="chat-item-body">
            <div class="chat-row">
              <span class="chat-name">${escapeHtml(chat.name)}</span>
              <span class="chat-time">${escapeHtml(formatTime(chat.lastMessageTs))}</span>
            </div>
            <div class="chat-row">
              <span class="chat-preview">${escapeHtml(prefix + (chat.lastMessageText || ''))}</span>
              ${badge}
            </div>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderMessages({ scrollToBottom = true } = {}) {
    const activeChat = uiState.chats.find((c) => c.id === uiState.activeJid);
    const isGroup = Boolean(activeChat?.isGroup || uiState.activeJid?.endsWith('@g.us'));
    els.messagesList.innerHTML = uiState.messages
      .map((m) => renderMessageHtml(m, { isGroup }))
      .join('');
    if (scrollToBottom) {
      els.messagesList.scrollTop = els.messagesList.scrollHeight;
    }
  }

  async function loadChats() {
    const data = await api('/api/chats');
    uiState.chats = data.chats || [];
    updateStatusView({ unreadTotal: data.unreadTotal });
    renderChats();
  }

  async function openChat(jid) {
    uiState.activeJid = jid;
    const chat = uiState.chats.find((c) => c.id === jid);
    els.activeChatName.textContent = chat?.name || jid;
    els.activeChatSub.textContent = chat?.isGroup ? 'Group chat' : jid.split('@')[0];

    els.workspace.classList.add('chat-open');
    els.emptyState.classList.add('hidden');
    els.chatHeader.classList.remove('hidden');
    els.messagesList.classList.remove('hidden');
    els.composerForm.classList.remove('hidden');

    renderChats();

    const data = await api(`/api/chats/${encodeURIComponent(jid)}/messages`);
    uiState.messages = data.messages || [];
    renderMessages({ scrollToBottom: true });

    if (chat && chat.unreadCount > 0) {
      const readData = await api(`/api/chats/${encodeURIComponent(jid)}/read`, { method: 'POST' });
      chat.unreadCount = 0;
      updateStatusView({ unreadTotal: readData.unreadTotal });
      renderChats();
    }

    els.composerInput.focus();
  }

  function closeChatMobile() {
    els.workspace.classList.remove('chat-open');
    uiState.activeJid = null;
    renderChats();
  }

  async function stageImageFile(file) {
    if (!file || !file.type.startsWith('image/')) {
      showToast('Only image files are supported');
      return;
    }
    const dataUrl = await fileToDataUrl(file);
    uiState.stagedImage = {
      dataUrl,
      filename: file.name || 'clipboard-image.png',
      mimetype: file.type
    };
    els.stagedPreview.src = dataUrl;
    els.stagedName.textContent = uiState.stagedImage.filename;
    els.stagedBar.classList.remove('hidden');
    els.composerInput.focus();
  }

  function clearStagedImage() {
    uiState.stagedImage = null;
    els.stagedPreview.removeAttribute('src');
    els.stagedName.textContent = '';
    els.stagedBar.classList.add('hidden');
    els.imageFileInput.value = '';
  }

  async function submitComposer() {
    if (uiState.sending || !uiState.activeJid) return;
    const text = els.composerInput.value.trim();
    if (!uiState.stagedImage && !text) return;

    uiState.sending = true;
    try {
      if (uiState.stagedImage) {
        const res = await api(`/api/chats/${encodeURIComponent(uiState.activeJid)}/image`, {
          method: 'POST',
          body: JSON.stringify({
            dataUrl: uiState.stagedImage.dataUrl,
            filename: uiState.stagedImage.filename,
            caption: text
          })
        });
        clearStagedImage();
        els.composerInput.value = '';
        if (res.message) appendOrReplaceMessage(res.message);
      } else {
        const res = await api(`/api/chats/${encodeURIComponent(uiState.activeJid)}/messages`, {
          method: 'POST',
          body: JSON.stringify({ text })
        });
        els.composerInput.value = '';
        if (res.message) appendOrReplaceMessage(res.message);
      }
      await loadChats();
    } catch (err) {
      showToast(err.message || 'Send failed');
    } finally {
      uiState.sending = false;
    }
  }

  function appendOrReplaceMessage(msg) {
    if (!msg || msg.jid !== uiState.activeJid) return;
    const idx = uiState.messages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      uiState.messages[idx] = msg;
    } else {
      uiState.messages.push(msg);
      uiState.messages.sort((a, b) => a.timestamp - b.timestamp);
    }
    renderMessages({ scrollToBottom: true });
  }

  function applyLightboxZoom(level) {
    uiState.lightboxZoom = level;
    els.lightboxImg.style.transform = `scale(${level})`;
    els.btnZoomImage.textContent = `Zoom ${Math.round(level * 100)}%`;
  }

  function openLightbox(filename, caption) {
    uiState.lightboxFile = filename;
    els.lightboxImg.src = `/api/media/${encodeURIComponent(filename)}`;
    if (caption) {
      els.lightboxCaption.textContent = caption;
      els.lightboxCaption.classList.remove('hidden');
    } else {
      els.lightboxCaption.classList.add('hidden');
    }
    applyLightboxZoom(1);
    els.lightbox.classList.remove('hidden');
  }

  function closeLightbox() {
    els.lightbox.classList.add('hidden');
    els.lightboxImg.removeAttribute('src');
    uiState.lightboxFile = null;
  }

  // Event bindings
  els.chatSearch.addEventListener('input', renderChats);
  els.btnBack.addEventListener('click', closeChatMobile);

  els.chatList.addEventListener('click', (e) => {
    const item = e.target.closest('.chat-item');
    if (item?.dataset.jid) {
      void openChat(item.dataset.jid);
    }
  });

  els.messagesList.addEventListener('click', (e) => {
    const img = e.target.closest('img[data-lightbox-file]');
    if (img) {
      openLightbox(img.dataset.lightboxFile, img.dataset.lightboxCaption || '');
    }
  });

  els.composerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitComposer();
  });

  els.composerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitComposer();
    }
  });

  els.btnPickImage.addEventListener('click', () => els.imageFileInput.click());
  els.imageFileInput.addEventListener('change', () => {
    const file = els.imageFileInput.files?.[0];
    if (file) void stageImageFile(file);
  });
  els.btnClearStaged.addEventListener('click', clearStagedImage);

  // Ctrl+V paste anywhere when a chat is open
  document.addEventListener('paste', (e) => {
    if (!uiState.activeJid) return;
    const file = extractImageFileFromItems(e.clipboardData?.items);
    if (file) {
      e.preventDefault();
      void stageImageFile(file);
    }
  });

  // Drag and drop images onto conversation
  let dragDepth = 0;
  els.conversationView.addEventListener('dragenter', (e) => {
    if (!uiState.activeJid) return;
    e.preventDefault();
    dragDepth += 1;
    els.dropOverlay.classList.remove('hidden');
  });
  els.conversationView.addEventListener('dragover', (e) => {
    if (!uiState.activeJid) return;
    e.preventDefault();
  });
  els.conversationView.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.classList.add('hidden');
  });
  els.conversationView.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.add('hidden');
    if (!uiState.activeJid) return;
    const file = extractImageFileFromItems(e.dataTransfer?.items) || e.dataTransfer?.files?.[0];
    if (file) void stageImageFile(file);
  });

  // Lightbox actions
  els.btnZoomImage.addEventListener('click', () => applyLightboxZoom(nextZoomLevel(uiState.lightboxZoom)));
  els.lightboxImg.addEventListener('click', () => applyLightboxZoom(nextZoomLevel(uiState.lightboxZoom)));
  els.btnCloseLightbox.addEventListener('click', closeLightbox);
  els.lightbox.addEventListener('click', (e) => {
    if (e.target === els.lightbox || e.target.id === 'lightbox-stage') closeLightbox();
  });

  els.btnCopyImage.addEventListener('click', async () => {
    if (!uiState.lightboxFile) return;
    try {
      await api(`/api/media/${encodeURIComponent(uiState.lightboxFile)}/copy`, { method: 'POST' });
      showToast('Copied image to Windows clipboard');
    } catch (err) {
      showToast(err.message || 'Copy failed');
    }
  });

  els.btnOpenImage.addEventListener('click', async () => {
    if (!uiState.lightboxFile) return;
    try {
      await api(`/api/media/${encodeURIComponent(uiState.lightboxFile)}/open`, { method: 'POST' });
      showToast('Opened in default Windows viewer');
    } catch (err) {
      showToast(err.message || 'Open failed');
    }
  });

  function postHostMessage(type) {
    try {
      window.chrome?.webview?.postMessage(JSON.stringify({ type }));
    } catch {
      // No-op when opened outside WebView2 host
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!els.lightbox.classList.contains('hidden')) {
        closeLightbox();
      } else if (uiState.stagedImage) {
        clearStagedImage();
      } else {
        postHostMessage('hide');
      }
    }
  });

  const dragBar = document.querySelector('[data-drag-handle]');
  if (dragBar) {
    dragBar.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, textarea, a')) return;
      postHostMessage('drag');
    });
  }

  const btnHidePanel = document.getElementById('btn-hide-panel');
  if (btnHidePanel) {
    btnHidePanel.addEventListener('click', () => postHostMessage('hide'));
  }

  const resizeGrip = document.getElementById('resize-grip');
  if (resizeGrip) {
    resizeGrip.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      postHostMessage('resize-br');
    });
  }

  els.btnReconnect.addEventListener('click', async () => {
    try {
      await api('/api/reconnect', { method: 'POST' });
      showToast('Reconnecting...');
    } catch (err) {
      showToast(err.message || 'Reconnect failed');
    }
  });

  els.btnRefreshQr.addEventListener('click', async () => {
    try {
      await api('/api/reconnect', { method: 'POST' });
      showToast('Refreshing QR...');
    } catch (err) {
      showToast(err.message || 'Refresh failed');
    }
  });

  els.btnLogout.addEventListener('click', async () => {
    if (!window.confirm('Unlink this Windows widget from WhatsApp?')) return;
    try {
      await api('/api/logout', { method: 'POST' });
      uiState.chats = [];
      uiState.messages = [];
      uiState.activeJid = null;
      renderChats();
      showToast('Device unlinked');
    } catch (err) {
      showToast(err.message || 'Logout failed');
    }
  });

  // Live SSE updates
  function connectEvents() {
    const es = new EventSource('/api/events');
    es.addEventListener('status', (ev) => {
      const data = JSON.parse(ev.data);
      updateStatusView(data);
      if (data.state === 'connected') void loadChats();
    });
    es.addEventListener('qr', (ev) => {
      const data = JSON.parse(ev.data);
      updateStatusView({ state: 'qr', qrAvailable: true, qrDataUrl: data.qrDataUrl });
    });
    es.addEventListener('chats', () => {
      void loadChats();
    });
    es.addEventListener('message', (ev) => {
      const data = JSON.parse(ev.data);
      updateStatusView({ unreadTotal: data.unreadTotal });
      if (data.jid === uiState.activeJid && data.message) {
        appendOrReplaceMessage(data.message);
        if (!data.message.fromMe) {
          void api(`/api/chats/${encodeURIComponent(data.jid)}/read`, { method: 'POST' }).catch(() => {});
        }
      }
      void loadChats();
    });
    es.addEventListener('media', (ev) => {
      const data = JSON.parse(ev.data);
      if (data.jid === uiState.activeJid && data.message) {
        appendOrReplaceMessage(data.message);
      }
    });
    es.onerror = () => {
      updateStatusView({ state: 'disconnected' });
    };
  }

  async function bootstrap() {
    try {
      const st = await api('/api/status');
      updateStatusView(st);
      await loadChats();
    } catch {
      updateStatusView({ state: 'disconnected', lastError: 'Daemon offline' });
    }
    connectEvents();
  }

  void bootstrap();
}

if (typeof document !== 'undefined') {
  initApp();
}
