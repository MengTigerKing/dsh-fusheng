import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalKwsService } from '../src/voice/local-kws-service.js';
import { DEFAULT_PHRASES } from '../src/shared/phrase-settings.js';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';
import { VoiceAgentRuntime } from '../src/host/voice-agent-runtime.js';

test('a new install can load all default phrases offline despite an incomplete user model', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'fusheng-offline-'));
  const original = process.env.DSH_HOME;
  t.after(() => {
    if (original === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = original;
    rmSync(home, { force: true, recursive: true });
  });
  process.env.DSH_HOME = home;
  const partial = path.join(home, 'dsh-voice-agent', 'voice', 'kws');
  mkdirSync(partial, { recursive: true });
  writeFileSync(path.join(partial, 'tokens.txt'), '');
  const { kwsDirectory } = await import('../src/shared/data-paths.js?fresh');
  assert.equal(path.resolve(kwsDirectory), path.resolve(fileURLToPath(new URL('../src/voice/kws/', import.meta.url))));
  assert.ok(DEFAULT_PHRASES.wakeWords.includes('大肥鱼'));
  assert.ok(DEFAULT_PHRASES.wakeWords.includes('你好大肥鱼'));
  const service = new LocalKwsService({ assetDirectory: kwsDirectory, ...DEFAULT_PHRASES });
  t.after(() => service.stop());
  await service.start();
  assert.ok(service.ready);
  assert.ok(service.pushSamples(new Float32Array(1024)));
});

test('wake recovers from lost audio, respects permission denial and stops when the window closes', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fusheng-retry-'));
  const ctx = new EventEmitter();
  ctx.get = () => undefined;
  const host = new VoiceAgentHost(ctx, { config: {
    agent: { stateFile: path.join(dir, 'state.json'), workspaceDirectory: path.join(dir, 'workspace') },
    tts: { enabled: false },
  } });
  let arms = 0;
  const notices = [];
  const overlay = {
    startWake() { arms++; return true; }, stopWake() {}, stopAudio() {}, cancelCapture() {},
    send(m) { if (m.type === 'wake-status') notices.push(m.detail); return true; },
  };
  Object.defineProperty(host, 'overlay', { value: overlay });
  const createKws = () => Object.assign(new EventEmitter(), {
    async start() {}, async stop() {}, pushSamples() {}, reset() {},
  });
  const runtime = new VoiceAgentRuntime({ host, ctx, kwsServiceFactory: createKws }).attach();
  t.after(() => { runtime.dispose(); host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  host.emit('overlay-ready');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(arms, 1);
  const tick = ms => t.mock.timers.tick(ms);
  const silence = () => host.emit('overlay-event', { type: 'kws-frame', pcmBase64: Buffer.alloc(2048).toString('base64') });
  for (let i = 0; i < 32; i++) { silence(); tick(1000); }
  assert.equal(arms, 1);
  tick(8000);
  tick(1600);
  assert.equal(arms, 2);
  silence();
  assert.equal(notices.at(-1), '');
  const fail = code => host.emit('overlay-event', { type: 'capture-error', code });
  fail('KWS_DEVICE_ENDED');
  tick(1600);
  assert.equal(arms, 3);
  fail('KWS_PERMISSION_DENIED');
  tick(60000);
  assert.equal(arms, 3);
  assert.match(notices.at(-1), /允许麦克风/);
  host.emit('overlay-closed', {});
  tick(60000);
  assert.equal(arms, 3);
});
