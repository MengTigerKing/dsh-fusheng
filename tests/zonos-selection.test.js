import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';
import { VoiceAgentRuntime } from '../src/host/voice-agent-runtime.js';

test('ZONOS3 accepts only the selected preset, passes preview speed and ignores outdated service checks', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fusheng-selection-'));
  const ctx = new EventEmitter();
  ctx.get = () => undefined;
  const host = new VoiceAgentHost(ctx, { config: {
    agent: { stateFile: path.join(dir, 'state.json'), workspaceDirectory: path.join(dir, 'work') },
    wake: { enabled: false },
  } });
  const messages = [];
  const chunks = [];
  Object.defineProperty(host, 'overlay', { value: {
    send(m) { messages.push(m); return true; },
    sendAudioChunk(id, rate) { chunks.push({ id, rate }); return true; },
    sendAudioEnd() { return true; }, stopAudio() {}, stopWake() {}, cancelCapture() {},
  } });
  const runtime = new VoiceAgentRuntime({ host, ctx }).attach();
  t.after(() => { runtime.dispose(); host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const zonos = host.textToSpeechAdapter('zonos3');
  const slow = Promise.withResolvers();
  const checks = [];
  const requests = [];
  zonos.status = () => ({ available: true, sampleRate: 44100 });
  zonos.check = async () => {
    checks.push(zonos.voice);
    return checks.length === 1 ? slow.promise : zonos.status();
  };
  zonos.synthesize = async function* (text, { speed }) {
    requests.push({ voice: this.voice, speed });
    yield Buffer.alloc(4);
  };
  const select = localVoice => host.emit('overlay-event', { type: 'tts-provider', provider: 'zonos3', speed: 1.5, localVoice });
  select('longbaiyunlin');
  select('longbaiquemo');
  select('../custom.npy');
  await tick();
  slow.resolve({ available: false, code: 'ZONOS3_OFFLINE' });
  await tick();
  assert.deepEqual(checks, ['longbaiyunlin', 'longbaiquemo']);
  assert.deepEqual(messages.filter(m => m.type === 'tts-status').map(m => m.available), [true]);
  host.emit('overlay-event', { type: 'tts-preview' });
  await tick();
  assert.deepEqual(requests, [{ voice: 'longbaiquemo', speed: 1.5 }]);
  assert.deepEqual(chunks.map(c => c.rate), [44100]);
  host.emit('overlay-event', { type: 'tts-provider', provider: 'qwen', configured: false });
  await tick();
  assert.equal(messages.filter(m => m.type === 'tts-status').at(-1).provider, 'qwen');
});
