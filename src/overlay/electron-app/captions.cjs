'use strict';

const path = require('node:path');

function color(value, fallback) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function captionSize(work, size) {
  const width = Math.min(work.width, Math.max(560, size * 21 + 64));
  const height = Math.min(work.height, Math.ceil(size * 4.6 + 32));
  return { width, height };
}

function captionBounds(work, size, point, bar) {
  const { width, height } = captionSize(work, size);
  const bottom = work.y + work.height - height;
  let x = point ? point.x - width / 2 : work.x + (work.width - width) / 2;
  let y = point ? point.y - height / 2 : bottom - work.height * .065;
  if (!point && bar.x < x + width && bar.x + bar.width > x && bar.y < y + height && bar.y + bar.height > y) {
    y = bar.y - height >= work.y ? bar.y - height - 8 : bottom;
  }
  x = Math.max(work.x, Math.min(Math.round(x), work.x + work.width - width));
  y = Math.max(work.y, Math.min(Math.round(y), bottom));
  return { x, y, width, height };
}

function installCaptions(owner, { position = null, savePosition = () => {} } = {}, { BrowserWindow, ipcMain, screen } = require('electron')) {
  let drag;
  let recheck;
  let view;
  let pending;
  let ready = false;

  function place() {
    if (drag || !pending || owner.isDestroyed() || !view || view.isDestroyed()) return;
    const bar = owner.getBounds();
    const display = position ? screen.getDisplayNearestPoint(position) : screen.getDisplayMatching(bar);
    const { x, y, width, height } = captionBounds(display.workArea, pending.size, position, bar);
    const old = view.getBounds();
    if (old.x !== x || old.y !== y || old.width !== width || old.height !== height) {
      view.setBounds({ x, y, width, height });
    }
  }

  function render() {
    if (!pending?.editing) drag = undefined;
    if (!ready || !view || view.isDestroyed()) return;
    view.setIgnoreMouseEvents(!pending?.editing);
    if (!pending) {
      view.hide();
      view.webContents.send('voice-agent:lyrics', null);
      return;
    }
    place();
    view.webContents.send('voice-agent:lyrics', pending);
    if (!view.isVisible()) view.showInactive();
  }

  function create() {
    const child = new BrowserWindow({
      parent: owner, title: '语音字幕', show: false, frame: false, transparent: true,
      focusable: false, alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
      resizable: false, movable: false, maximizable: false, minimizable: false, fullscreenable: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'captions-preload.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      },
    });
    view = child;
    child.setMenuBarVisibility(false);
    child.setIgnoreMouseEvents(true);
    child.setAlwaysOnTop(true, 'floating');
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', event => event.preventDefault());
    child.webContents.on('render-process-gone', () => child.destroy());
    child.on('closed', () => { view = undefined; ready = false; drag = undefined; });
    child.loadFile(path.join(__dirname, '../../ui/captions.html')).then(() => {
      if (child !== view || child.isDestroyed()) return;
      ready = true;
      render();
    }).catch(() => { if (!child.isDestroyed()) child.destroy(); });
  }

  function receive(event, raw) {
    if (owner.isDestroyed() || event.sender !== owner.webContents ||
        event.senderFrame !== owner.webContents.mainFrame) return;
    if (raw === null) {
      pending = null;
      render();
      return;
    }
    if (!Number.isInteger(raw?.size) || raw.size < 16 || raw.size > 48 ||
        !Number.isSafeInteger(raw.index) || raw.index < 0 || !raw.current ||
        ![raw.previous, raw.current, raw.next].every(s => typeof s === 'string' && s.length <= 128)) return;
    const { previous, current, next, size, index } = raw;
    pending = {
      previous, current, next, size, index, editing: raw.editing === true,
      currentColor: color(raw.currentColor, '#ffffff'),
      sideColor: color(raw.sideColor, '#cbd5e1'),
      backgroundColor: color(raw.backgroundColor, '#101826'),
      opacity: Number.isInteger(raw.opacity) && raw.opacity >= 0 && raw.opacity <= 100 ? raw.opacity : 78,
    };
    if (!view) create();
    else render();
  }

  function editing(event) {
    return pending?.editing && view && !owner.isDestroyed() && !view.isDestroyed() &&
      event.sender === view.webContents && event.senderFrame === view.webContents.mainFrame;
  }

  function move(event, phase, grab) {
    if (!editing(event)) return;
    if (phase === 'start') {
      if (!Number.isFinite(grab?.x) || !Number.isFinite(grab?.y) ||
          grab.x < 0 || grab.y < 0 || grab.x > 1080 || grab.y > 260) return;
      clearTimeout(recheck);
      drag = { x: Math.round(grab.x), y: Math.round(grab.y) };
      return;
    }
    if (!drag || (phase !== 'move' && phase !== 'end')) return;
    const cursor = screen.getCursorScreenPoint();
    const work = screen.getDisplayNearestPoint(cursor).workArea;
    const { width, height } = captionSize(work, pending.size);
    const x = cursor.x - drag.x;
    const y = cursor.y - drag.y;
    if (phase === 'move') {
      // On fractional DPI setPosition reuses rounded dimensions and grows
      // the window on every move. Always supply the original logical size.
      view.setBounds({ x, y, width, height });
      return;
    }
    drag = undefined;
    const centre = { x: x + width / 2, y: y + height / 2 };
    const target = captionBounds(work, pending.size, centre);
    position = { x: target.x + Math.floor(target.width / 2), y: target.y + Math.floor(target.height / 2) };
    place();
    clearTimeout(recheck);
    recheck = setTimeout(place, 120);
    savePosition(position);
  }

  function done(event) {
    if (!editing(event)) return;
    pending.editing = false;
    render();
    owner.webContents.send('captions:done');
  }

  function reset(event) {
    if (owner.isDestroyed() || event.sender !== owner.webContents ||
        event.senderFrame !== owner.webContents.mainFrame) return;
    drag = undefined;
    position = null;
    savePosition(null);
    place();
  }

  ipcMain.on('captions:drag', move);
  ipcMain.on('captions:done', done);
  ipcMain.on('captions:reset-position', reset);
  ipcMain.on('voice-agent:captions', receive);
  owner.on('move', place);
  owner.on('resize', place);
  screen.on('display-metrics-changed', place);
  screen.on('display-removed', place);
  screen.on('display-added', place);
  owner.webContents.on('did-start-loading', () => { pending = null; render(); });
  owner.webContents.on('render-process-gone', () => { pending = null; render(); });
  owner.once('closed', () => {
    clearTimeout(recheck);
    ipcMain.off('captions:drag', move);
    ipcMain.off('captions:done', done);
    ipcMain.off('captions:reset-position', reset);
    screen.off('display-removed', place);
    screen.off('display-added', place);
    ipcMain.off('voice-agent:captions', receive);
    screen.off('display-metrics-changed', place);
    if (view && !view.isDestroyed()) view.destroy();
  });
}

module.exports = { installCaptions, captionBounds };
