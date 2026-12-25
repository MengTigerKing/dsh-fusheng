'use strict';

/**
 * Independent, generic Electron child process for the always-on-top capsule.
 * It does not load DSH's app.asar and does not use any dsh-orb binary/code.
 * Host communication is newline-delimited JSON over an authenticated
 * loopback TCP connection. Port and one-time token arrive via env, not argv.
 */
const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, screen, session, safeStorage, shell } = require('electron');
const { createQwen } = require('./qwen.cjs');
const { installCaptions } = require('./captions.cjs');
const { sanitize } = require('../../shared/overlay-preferences.cjs');
let preferences = {};
try { preferences = sanitize(JSON.parse(process.env.DSH_VOICE_AGENT_PREFERENCES || '{}')); } catch { /* Defaults. */ }
delete process.env.DSH_VOICE_AGENT_PREFERENCES;
const { ZONOS_VOICES } = require('../../shared/zonos-voices.js');
const { ZONOS_DEVICES } = require('../../shared/zonos-device.js');
const { REASONING_EFFORTS } = require('../../shared/reasoning-effort.js');
const { loadAvatarPreset } = require('./avatar-presets.cjs');
const { speechSpeed } = require('../../adapters/speech-speed.cjs');

const { BAR_HEIGHT, AVATAR_CENTER, overlayBounds } = require('./geometry.cjs');
const VALID_STATES = new Set([
  'idle', 'waking', 'listening', 'recognizing', 'thinking',
  'executing', 'speaking', 'interrupted', 'error', 'dismissed',
]);
const HOST_MESSAGE_TYPES = new Set([
  'preference-error',
  'wake-status',
  'state', 'phrase-settings', 'chat-message', 'chat-history', 'chat-notice', 'capture-start', 'capture-yield', 'capture-cancel', 'capture-finish', 'wake-start', 'wake-stop',
  'zonos-download-status',
  'audio-chunk', 'audio-end', 'audio-stop', 'tts-status', 'tts-download-status', 'chat-progress', 'tts-preview-status',
]);
const CLIENT_ACTION_TYPES = new Set([
  'action', 'phrase-read', 'phrase-save', 'chat-submit', 'chat-enabled', 'chat-history', 'voice-replies-enabled', 'tts-provider', 'tts-download', 'tts-cancel', 'thinking-enabled', 'reasoning-effort',
  'utterance', 'capture-empty', 'capture-error', 'audio-ended', 'audio-error', 'kws-frame', 'layout', 'drag-overlay', 'tts-preview',
]);

let win = null;
let currentState = 'idle';
let expanded = false;
let panel = '';
let quitting = false;
let hostSocket = null;
let qwen;
let selectedProvider;
const queuedLines = [];

function emit(message) {
  const line = `${JSON.stringify(message)}\n`;
  if (hostSocket !== null && hostSocket.destroyed === false && hostSocket.writable) {
    hostSocket.write(line);
  } else {
    queuedLines.push(line);
  }
}

function sendToRenderer(message) {
  if (win && !win.isDestroyed()) win.webContents.send('voice-agent:message', message);
}

function updateTitle(state) {
  if (!win || win.isDestroyed()) return;
  win.setTitle(`浮声 · DSH Voice Agent · ${state}`);
}

function installPermissionBoundary(currentWindow) {
  const overlayContents = currentWindow.webContents;
  const allowed = (webContents, permission) => (
    permission === 'media'
    && webContents !== null
    && webContents.id === overlayContents.id
  );
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(allowed(webContents, permission));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => (
    allowed(webContents, permission)
  ));
}

function sanitizeClientMessage(value) {
  if (value === null || typeof value !== 'object' || !CLIENT_ACTION_TYPES.has(value.type)) return null;
  if (value.type === 'action') {
    const allowed = new Set(['start-listening', 'finish-listening', 'interrupt', 'dismiss', 'wake', 'retry']);
    return typeof value.action === 'string' && allowed.has(value.action) ? { type: 'action', action: value.action } : null;
  }
  if (value.type === 'drag-overlay') {
    const { x, y, right, finished } = value;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1024 || y > BAR_HEIGHT) return null;
    if (typeof right !== 'boolean' || typeof finished !== 'boolean') return null;
    return { type: value.type, x, y, right, finished };
  }
  if (value.type === 'phrase-read') return { type: value.type };
  if (value.type === 'tts-download' || value.type === 'tts-cancel') {
    if (value.provider === undefined) return { type: value.type };
    return value.provider === 'zonos3' ? { type: value.type, provider: 'zonos3' } : null;
  }
  if (value.type === 'phrase-save') {
    const phrases = {};
    for (const key of ['wakeWords', 'interruptWords', 'dismissWords']) {
      const words = value.phrases?.[key];
      if (typeof words !== 'string' || words.length > 1024) return null;
      phrases[key] = words;
    }
    return { type: value.type, phrases };
  }
  if (value.type === 'tts-provider') {
    if (!['official', 'local', 'qwen', 'zonos3'].includes(value.provider)) return null;
    const selection = { type: value.type, provider: value.provider, speed: speechSpeed(value.speed) };
    if (value.provider === 'zonos3') {
      const device = value.device === undefined ? 'auto' : value.device;
      if (!ZONOS_VOICES.includes(value.localVoice) || !ZONOS_DEVICES.includes(device)) return null;
      selection.localVoice = value.localVoice;
      selection.device = device;
    }
    selectedProvider = value.provider;
    if (value.provider === 'qwen') {
      const result = qwen.settings('read');
      selection.configured = result.configured;
      if (result.error) selection.keyError = result.error;
    }
    return selection;
  }
  if (value.type === 'tts-preview') return { type: value.type, stop: value.stop === true };
  if (['chat-enabled', 'voice-replies-enabled', 'thinking-enabled'].includes(value.type)) {
    return typeof value.enabled === 'boolean' ? { type: value.type, enabled: value.enabled } : null;
  }
  if (value.type === 'reasoning-effort') {
    return REASONING_EFFORTS.includes(value.effort) ? { type: value.type, effort: value.effort } : null;
  }
  if (value.type === 'chat-history') return { type: 'chat-history' };
  if (value.type === 'chat-submit') {
    return typeof value.text === 'string' && value.text.trim() && value.text.length <= 4000
      ? { type: 'chat-submit', text: value.text.trim() } : null;
  }
  if (value.type === 'layout') {
    const panel = ['chat', 'settings'].includes(value.panel) ? value.panel : '';
    return typeof value.expanded === 'boolean' ? { type: 'layout', expanded: value.expanded, panel } : null;
  }
  if (value.type === 'utterance') {
    if (typeof value.audioBase64 !== 'string' || value.audioBase64.length === 0 || value.audioBase64.length > 5_130_000) return null;
    if (!Number.isFinite(value.durationMs) || value.durationMs < 0 || value.durationMs > 180000) return null;
    if (typeof value.reason !== 'string' || value.reason.length > 40) return null;
    return { type: 'utterance', audioBase64: value.audioBase64, durationMs: value.durationMs, reason: value.reason };
  }
  if (value.type === 'capture-empty') {
    return { type: 'capture-empty', reason: typeof value.reason === 'string' ? value.reason.slice(0, 40) : 'no-speech' };
  }
  if (value.type === 'capture-error' || value.type === 'audio-error') {
    const streamId = value.type === 'audio-error' && typeof value.streamId === 'string'
      ? value.streamId.slice(0, 120) : undefined;
    return { type: value.type, streamId, code: typeof value.code === 'string' ? value.code.slice(0, 80) : 'UNKNOWN', message: typeof value.message === 'string' ? value.message.slice(0, 300) : '' };
  }
  if (value.type === 'audio-ended') {
    if (typeof value.streamId !== 'string' || value.streamId.length > 120) return null;
    const result = { type: 'audio-ended', streamId: value.streamId };
    if (Number.isSafeInteger(value.gaps) && value.gaps > 0
        && Number.isSafeInteger(value.maxGapMs) && value.maxGapMs > 0) {
      result.gaps = Math.min(10000, value.gaps);
      result.maxGapMs = Math.min(60000, value.maxGapMs);
    }
    return result;
  }
  if (value.type === 'kws-frame') {
    if (typeof value.pcmBase64 !== 'string' || value.pcmBase64.length === 0 || value.pcmBase64.length > 64000) return null;
    return { type: 'kws-frame', pcmBase64: value.pcmBase64 };
  }
  return null;
}

function createWindow() {
  const display = screen.getPrimaryDisplay();
  const work = display.workArea;
  const width = Math.min(BAR_HEIGHT, work.width);
  const height = Math.min(BAR_HEIGHT, work.height);
  const x = Math.round(work.x + (work.width - width) / 2);
  const y = work.y + 18;

  win = new BrowserWindow({
    width,
    height,
    x,
    y,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    movable: true,
    title: '浮声 · DSH Voice Agent',
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      // Renderer remains isolated with no Node integration. The Chromium OS
      // sandbox is disabled by the launcher in restricted environments where
      // its helper process cannot start; only trusted local UI is loaded.
      sandbox: false,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });

  installPermissionBoundary(win);
  installCaptions(win, { position: preferences.position, savePosition: position => savePreferences({ position }) });
  win.setSkipTaskbar(true);
  win.setMenuBarVisibility(false);
  win.on('page-title-updated', (event) => { event.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key') {
      void shell.openExternal(url).catch(() => emit({ type: 'debug', event: 'bailian-open-failed' }));
    }
    return { action: 'deny' };
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    emit({ type: 'fatal', message: `overlay renderer gone: ${details.reason}` });
  });

  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    win.showInactive();
    win.setAlwaysOnTop(true, 'floating');
    updateTitle(currentState);
    emit({ type: 'ready', pid: process.pid, width, height, state: currentState, expanded });
  });
  win.on('closed', () => {
    clearTimeout(boundsCheck);
    win = null;
    if (!quitting) emit({ type: 'closed' });
    app.quit();
  });

  const entry = path.join(__dirname, '..', '..', 'ui', 'overlay.html');
  const pageUrl = pathToFileURL(entry);
  pageUrl.searchParams.set('native', '1');
  win.loadURL(pageUrl.href).catch((error) => {
    emit({ type: 'fatal', message: `overlay page load failed: ${error.message}` });
    app.quit();
  });
  win.webContents.on('did-finish-load', () => {
    sendToRenderer({ type: 'state', state: currentState });
    win.webContents.on('will-navigate', (event) => { event.preventDefault(); });
  });
}

let boundsCheck;
function placeOverlay(point, grab, finished) {
  const work = screen.getDisplayNearestPoint(point).workArea;
  const target = overlayBounds(work, point, grab, expanded, panel, finished);
  const apply = () => {
    if (!win || win.isDestroyed()) return;
    const actual = win.getBounds();
    if (actual.x !== target.x || actual.y !== target.y ||
        actual.width !== target.width || actual.height !== target.height) {
      win.setBounds(target);
    }
  };
  clearTimeout(boundsCheck);
  apply();
  // Windows can deliver a DPI resize after the last move. Recheck once,
  // using the release point, even if the mouse has since moved elsewhere.
  if (finished) boundsCheck = setTimeout(apply, 120);
}

// If the ball was close to the left edge, expanding can shift it right.
// Restore the original location on collapse unless the user moved the bar.
let compactAnchor = null;
let panelAnchor = null;
function setOverlayExpanded(nextExpanded, nextPanel = '') {
  if (!win || win.isDestroyed()) return;
  if (!nextExpanded) nextPanel = '';
  if (expanded === nextExpanded && panel === nextPanel) return;
  const current = win.getBounds();
  let anchor = { x: current.x + current.width - AVATAR_CENTER.x, y: current.y + AVATAR_CENTER.y };
  if (!expanded && nextExpanded) compactAnchor = anchor;
  if (!panel && nextPanel) panelAnchor = anchor;
  if (panel && !nextPanel) {
    anchor = panelAnchor ?? anchor;
    panelAnchor = null;
  }
  if (!nextExpanded && compactAnchor) anchor = compactAnchor;
  expanded = nextExpanded;
  panel = nextPanel;
  placeOverlay(anchor, AVATAR_CENTER, true);
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setAppUserModelId('local.dsh-voice-agent.overlay');

function savePreferences(value) {
  const patch = sanitize(value);
  if (!Object.keys(patch).length) return;
  Object.assign(preferences, patch);
  emit({ type: 'preferences', patch });
}

app.whenReady().then(() => {
  ipcMain.on('voice-agent:preferences', (event, key, value) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame) return;
    if (key === undefined) event.returnValue = preferences;
    else if (typeof key === 'string' && key !== 'position') savePreferences({ [key]: value });
  });
  const avatarDirectory = path.join(app.getPath('userData'), 'avatar-presets');
  ipcMain.handle('voice-agent:avatar-preset', (event, id, allowDownload) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame) return null;
    return loadAvatarPreset(avatarDirectory, id, allowDownload);
  });
  qwen = createQwen({
    directory: app.getPath('userData'), safeStorage, emit,
    synthesize: (...args) => require('../../adapters/qwen-tts.cjs').synthesizeQwen(...args),
  });
  ipcMain.handle('voice-agent:qwen', (event, action, value) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame || !['read', 'save', 'clear', 'voice'].includes(action)) return null;
    const result = qwen.settings(action, value);
    if (result.error?.startsWith('QWEN_KEY_')) {
      emit({ type: 'debug', event: 'qwen-key-error', action, code: result.error });
    }
    if (action !== 'read' && !result.error && selectedProvider === 'qwen') {
      emit({ type: 'tts-provider', provider: 'qwen', configured: result.configured, changed: true });
    }
    return result;
  });
  createWindow();

  ipcMain.handle('voice-agent:get-state', (event) => {
    if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) return null;
    return { state: currentState, expanded };
  });

  ipcMain.on('voice-agent:message', (event, rawMessage) => {
    if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) return;
    const message = sanitizeClientMessage(rawMessage);
    if (message === null) return;
    if (message.type === 'drag-overlay') {
      compactAnchor = null;
      panelAnchor = null;
      // Electron gives us a desktop DIP point in the same coordinate
      // system as the display work areas, independent of renderer DPI.
      placeOverlay(screen.getCursorScreenPoint(), message, message.finished);
      return;
    }
    if (message.type === 'layout') {
      setOverlayExpanded(message.expanded, message.panel);
      return;
    }
    emit(message);
  });
});

function handleHostMessage(message) {
  if (message === null || typeof message !== 'object') return;
  if (message.type === 'qwen-speak') {
    if (selectedProvider === 'qwen') void qwen.speak(message);
    else emit({ type: 'qwen-audio', id: message.id, code: 'QWEN_FAILED' });
    return;
  }
  if (message.type === 'qwen-cancel') return qwen?.cancel(message.id);
  if (message.type === 'shutdown') {
    quitting = true;
    app.quit();
    return;
  }
  if (!HOST_MESSAGE_TYPES.has(message.type)) return;
  if (message.type === 'state') {
    if (typeof message.state !== 'string' || !VALID_STATES.has(message.state)) return;
    currentState = message.state;
    updateTitle(currentState);
  }
  sendToRenderer(message);
}

function connectHostBus(port, token) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  hostSocket = socket;
  socket.setEncoding('utf8');
  socket.setNoDelay?.(true);
  let buffer = '';
  socket.on('connect', () => {
    // The token is sent only to the loopback server created for this child.
    socket.write(`${JSON.stringify({ type: 'hello', token })}\n`);
    for (const line of queuedLines.splice(0)) socket.write(line);
  });
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      try {
        handleHostMessage(JSON.parse(line));
      } catch {
        // Ignore a malformed host line; the trusted host speaks valid NDJSON.
      }
    }
  });
  socket.on('error', (error) => {
    console.error(`[overlay] host bus error: ${error.message}`);
    quitting = true;
    app.quit();
  });
  socket.on('close', () => {
    if (hostSocket === socket) hostSocket = null;
    quitting = true;
    app.quit();
  });
}

const overlayPort = Number(process.env.DSH_VOICE_AGENT_OVERLAY_PORT);
const overlayToken = process.env.DSH_VOICE_AGENT_OVERLAY_TOKEN;
if (Number.isInteger(overlayPort) && overlayPort > 0 && typeof overlayToken === 'string' && overlayToken.length >= 16) {
  connectHostBus(overlayPort, overlayToken);
} else {
  process.stderr.write('[overlay] missing loopback control environment\n');
  app.exit(1);
}

app.on('before-quit', () => { quitting = true; qwen?.cancel(); });
app.on('window-all-closed', () => { app.quit(); });
process.on('uncaughtException', (error) => {
  emit({ type: 'fatal', message: `overlay main error: ${error.message}` });
  app.quit();
});
process.on('unhandledRejection', (error) => {
  emit({ type: 'fatal', message: `overlay main rejection: ${error instanceof Error ? error.message : String(error)}` });
});
