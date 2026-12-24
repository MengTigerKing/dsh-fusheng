import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import preferencesModule from '../src/shared/overlay-preferences.cjs';
import os from 'node:os';
import path from 'node:path';
import captions from '../src/overlay/electron-app/captions.cjs';

const primary = { x: 0, y: 0, width: 1920, height: 1080 };
const left = { x: -1200, y: -100, width: 1200, height: 850 };
const frame = { previous: '上一句', current: '正在播放', next: '下一句', index: 1, size: 28 };
function sender(win) {
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
}

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsh-caption-'));
  const ipcMain = new EventEmitter();
  const screen = new EventEmitter();
  screen.getDisplayMatching = () => ({ workArea: primary });
  screen.getDisplayNearestPoint = point => ({ workArea: point.x < 0 ? left : primary });
  screen.getCursorScreenPoint = () => screen.cursor;
  let child;
  class Window extends EventEmitter {
    constructor() {
      super();
      this.bounds = { x: 40, y: 30, width: 88, height: 88 };
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler() {},
        send: (channel, data) => { this.channel = channel; this.data = data; },
      });
      child = this;
    }
    setIgnoreMouseEvents(value) { this.ignoring = value; }
    setAlwaysOnTop() {}
    setMenuBarVisibility() {}
    async loadFile() {}
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = bounds; }
    isDestroyed() { return !!this.closed; }
    isVisible() { return !!this.visible; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.closed = true; this.emit('closed'); }
  }
  const start = async () => {
    const owner = new Window();
    const prefs = preferencesModule.preferences(directory);
    captions.installCaptions(owner, {
      position: prefs.snapshot().position, savePosition: position => prefs.update({ position }),
    }, { ipcMain, screen, BrowserWindow: Window });
    const show = value => ipcMain.emit('voice-agent:captions', sender(owner), value);
    show(frame);
    await Promise.resolve();
    return { owner, child, show };
  };
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { start, ipcMain, screen, file: path.join(directory, 'voice-preferences.json') };
}

test('caption adjustments only accept the owner, preserve zero opacity and restore click-through on done', async t => {
  const { start, ipcMain } = fixture(t);
  const { owner, child, show } = await start();
  assert.equal(child.ignoring, true);
  assert.equal(child.data.opacity, 78);
  ipcMain.emit('voice-agent:captions', sender(child), { ...frame, editing: true });
  assert.equal(child.ignoring, true);
  show({ ...frame, editing: true, opacity: 0, currentColor: '#fc0022', backgroundColor: 'invalid' });
  assert.equal(child.ignoring, false);
  assert.equal(child.data.currentColor, '#fc0022');
  assert.equal(child.data.backgroundColor, '#101826');
  assert.equal(child.data.opacity, 0);
  ipcMain.emit('captions:done', sender(owner));
  assert.equal(child.ignoring, false);
  ipcMain.emit('captions:done', sender(child));
  assert.equal(child.ignoring, true);
  assert.equal(owner.channel, 'captions:done');
  show(null);
  assert.equal(child.visible, false);
  owner.destroy();
  assert.equal(ipcMain.listenerCount('captions:drag'), 0);
});

test('drag across monitors persists only the position, clamps after disconnect and supports reset', async t => {
  const { start, screen, ipcMain, file } = fixture(t);
  const { owner, child, show } = await start();
  const initial = child.getBounds();
  const drag = phase => ipcMain.emit('captions:drag', sender(child), phase, { x: 40, y: 25 });
  screen.cursor = { x: initial.x + 40, y: initial.y + 25 };
  drag('start');
  drag('end');
  assert.equal(existsSync(file), false);
  show({ ...frame, editing: true });
  drag('start');
  // Simulate Windows reporting rounded-up dimensions after each move.
  for (let x = 70; x >= -860; x -= 5) {
    child.bounds.width++;
    child.bounds.height++;
    screen.cursor = { x, y: 370 };
    drag('move');
    assert.deepEqual(child.getBounds(), { ...initial, x: x - 40, y: 345 });
  }
  child.bounds.width += 100;
  child.bounds.height += 100;
  drag('end');
  assert.deepEqual(child.getBounds(), { ...initial, x: -900, y: 345 });
  drag('start');
  screen.cursor = { x: -1199, y: -98 };
  drag('move');
  drag('end');
  assert.equal(child.bounds.x, left.x);
  assert.equal(child.bounds.y, left.y);
  const moved = child.getBounds();
  owner.destroy();
  const restored = await start();
  assert.deepEqual(restored.child.bounds, moved);
  screen.getDisplayNearestPoint = () => ({ workArea: primary });
  screen.emit('display-removed');
  assert.equal(restored.child.bounds.x, 0);
  ipcMain.emit('captions:reset-position', sender(restored.owner));
  assert.deepEqual(restored.child.bounds, initial);
  restored.owner.destroy();
  const reset = await start();
  assert.deepEqual(reset.child.bounds, initial);
  reset.owner.destroy();
});

test('the host persists validated caption and speech choices without other browser data', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsh-prefs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const prefs = preferencesModule.preferences(directory);
  const valid = {
    'dsh-voice-agent.captions.opacity.v1': '0',
    'dsh-voice-agent.captions.currentColor.v1': '#ddff44',
    'dsh-voice-agent.zonos3.voice.v1': 'longcanlianwang',
    'dsh-voice-agent.tts-speed.zonos3.v1': '1.2',
    'dsh-voice-agent.tts-provider.v1': 'zonos3',
    position: { x: -1200, y: 450 },
  };
  assert(prefs.update(valid));
  prefs.update({ 'dsh-voice-agent.captions.opacity.v1': '101', position: { x: 1.5, y: 2 },
    'dsh-voice-agent.zonos3.voice.v1': 'unknown', 'dsh-voice-agent.avatar.v1': 'data:image', text: 'example' });
  assert.deepEqual(preferencesModule.preferences(directory).snapshot(), valid);
});

test('large text stays inside small work areas and default placement avoids the voice bar', () => {
  const work = { x: -480, y: 10, width: 480, height: 235 };
  assert.deepEqual(captions.captionBounds(work, 48, { x: 888, y: -120 }), work);
  const bar = { x: 760, y: 880, width: 584, height: 88 };
  const bounds = captions.captionBounds(primary, 28, null, bar);
  assert.ok(bounds.y + bounds.height < bar.y);
});
