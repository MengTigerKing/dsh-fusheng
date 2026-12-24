import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';
import { VoiceAgentRuntime } from '../src/host/voice-agent-runtime.js';

test('ZONOS3 device selection, model installation and Matcha downloads are independent', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zonos-device-'));
  const ctx = new EventEmitter();
  ctx.get = () => undefined;
  const host = new VoiceAgentHost(ctx, { config: {
    agent: { stateFile: path.join(dir, 'state.json'), workspaceDirectory: path.join(dir, 'work') },
    wake: { enabled: false },
  } });
  const messages = [];
  Object.defineProperty(host, 'overlay', { value: {
    send(message) { messages.push(message); return true; },
    stopAudio() {}, stopWake() {}, cancelCapture() {},
  } });
  const runtime = new VoiceAgentRuntime({ host, ctx }).attach();
  t.after(() => { runtime.dispose(); host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const adapter = host.textToSpeechAdapter('zonos3');
  const select = device => host.emit('overlay-event', {
    type: 'tts-provider', provider: 'zonos3', device, speed: 1.2, localVoice: 'longbaiquemo',
  });
  select('cpu');
  await tick();
  assert.equal(adapter.device, 'cpu');
  assert(messages.some(m => m.type === 'zonos-download-status' && m.state === 'missing'));
  assert(messages.some(m => m.type === 'tts-status' && m.code === 'ZONOS3_MODEL'));
  select('not-a-device');
  assert.equal(adapter.device, 'cpu');
  const downloads = [];
  for (const [key, manager] of [['zonos3', host.zonosDownload], ['matcha', host.ttsDownload]]) {
    manager.start = () => downloads.push('start ' + key);
    manager.cancel = () => downloads.push('cancel ' + key);
  }
  for (const provider of ['zonos3', undefined, 'unknown']) {
    for (const type of ['tts-download', 'tts-cancel']) host.emit('overlay-event', { type, provider });
  }
  assert.deepEqual(downloads, ['start zonos3', 'cancel zonos3', 'start matcha', 'cancel matcha']);
  const pending = Promise.withResolvers();
  adapter.check = () => pending.promise;
  host.emit('zonos-download-status', { type: 'zonos-download-status', state: 'ready', percent: 100 });
  adapter.check = async () => ({ available: true, sampleRate: 44100, activeDevice: 'gpu', managed: true });
  select('gpu');
  pending.resolve({ available: true, sampleRate: 44100, activeDevice: 'cpu', managed: true });
  await tick();
  const latest = messages.findLast(m => m.type === 'tts-status');
  assert.equal(latest.activeDevice, 'gpu');
  assert.equal(adapter.device, 'gpu');
  assert.equal(adapter.voice, 'longbaiquemo');
  select(undefined);
  assert.equal(adapter.device, 'auto');
});
