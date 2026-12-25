import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav16MonoPcm16 } from '../src/ui/audio-codec.js';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';
import { VoiceAgentRuntime } from '../src/host/voice-agent-runtime.js';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

async function until(predicate, attempts = 100) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition was not reached');
}

class FakeKwsService extends EventEmitter {
  constructor() {
    super();
    this.keywordCount = 8;
    this.frames = 0;
    this.resets = 0;
    this.started = false;
    this.stopped = false;
  }
  async start() { this.started = true; return true; }
  async stop() { this.stopped = true; }
  pushSamples() { this.frames += 1; return true; }
  reset() { this.resets += 1; return true; }
  emitKeyword(keyword) { this.emit('keyword', keyword); }
}

function makeHarness(t, { wakeEnabled = false, ttsEnabled = true, downloadWorkerFactory } = {}) {
  fs.mkdirSync(path.join(root, '.voice-agent'), { recursive: true });
  const directory = fs.mkdtempSync(path.join(root, '.voice-agent', 'test-runtime-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionId = 'session-test-0001';
  const calls = {
    transcribe: [], followups: [], cancels: [], creates: [], renames: [], tts: [],
    captures: [], finishes: 0, stops: 0, cancelsCapture: 0, audio: [], audioEnds: [],
    wakeStarts: 0, wakeStops: 0, permissionSets: [], guidanceSections: [], guidanceDisposed: 0,
    workspaceCreates: [], workspaceAttaches: [], workspaceTitles: [],
  };
  let transcriptText = '打开记事本';
  const speechProvider = {
    id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'ready' },
  };
  const speechToText = {
    snapshot: () => ({ providers: [speechProvider], selection: {} }),
    resolve: (request) => ({ provider: { info: speechProvider }, audio: request.audio, language: request.language }),
    transcribe: async (spec, signal) => {
      calls.transcribe.push({ spec, signal });
      return { text: transcriptText, audioSeconds: 1, inferenceSeconds: 0.1 };
    },
  };
  const ttsProvider = {
    id: 'deepseek-tts', location: 'cloud', availability: { phase: 'ready' },
    voice: 'stella', voices: ['stella'], audio: { encoding: 'pcm-s16le', sampleRate: 24000 }, maxCharacters: 5000,
  };
  const ttsBytes = [Uint8Array.of(0, 1, 2, 3), Uint8Array.of(4, 5)];
  const textToSpeech = {
    snapshot: () => ({ providers: [ttsProvider], selected: 'deepseek-tts' }),
    resolve: (request) => ({ provider: { info: ttsProvider }, text: request.text, voice: 'stella' }),
    synthesize: (spec, signal) => {
      calls.tts.push(spec);
      return (async function* generate() {
        for (const chunk of ttsBytes) {
          if (signal.aborted) throw signal.reason;
          yield chunk;
        }
      })();
    },
  };
  const fakeSession = { id: sessionId };
  const permissionBySession = new Map();
  const agent = {
    status: 'idle',
    session: fakeSession,
    ctx: {
      systemPrompt: {
        section: (section) => {
          calls.guidanceSections.push(section);
          return () => { calls.guidanceDisposed += 1; };
        },
      },
    },
    followup: (message) => {
      calls.followups.push(message);
      queueMicrotask(() => {
        ctx.emit('session/event', fakeSession, { type: 'turn/start', data: { turn: calls.followups.length } });
        ctx.emit('session/event', fakeSession, { type: 'user/message', data: message });
      });
    },
    steer: () => {},
    cancel: (...args) => { calls.cancels.push(args); },
  };
  const agents = { get: (id) => (id === sessionId ? agent : undefined) };
  const permissionState = { current: 'workspace-write' };
  const permissionPresets = {
    current: (session) => {
      assert.equal(typeof session?.id, 'string');
      return session.id === fakeSession.id ? permissionState.current : permissionBySession.get(session.id) ?? 'workspace-write';
    },
    set: (session, preset) => {
      assert.equal(typeof session?.id, 'string');
      calls.permissionSets.push({ sessionId: session.id, preset });
      if (session.id === fakeSession.id) permissionState.current = preset;
      else permissionBySession.set(session.id, preset);
    },
  };
  const sessionController = {
    async create(request) { calls.creates.push(request); return { sessionId }; },
    async rename(request) { calls.renames.push(request); },
  };
  const workspaceDirectory = path.join(directory, 'workspace');
  const workspaceRecord = {
    id: 'workspace-test-0001',
    path: workspaceDirectory,
    title: 'dsh语音助手',
    sessionIds: [],
    async attachSession(id) {
      calls.workspaceAttaches.push(id);
      if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id);
    },
    async setTitle(title) {
      calls.workspaceTitles.push(title);
      this.title = title;
    },
  };
  const workspaceRegistry = {
    async create(requestedPath, title) {
      calls.workspaceCreates.push({ path: requestedPath, title });
      if (!fs.existsSync(requestedPath)) throw new Error('workspace directory does not exist');
      return workspaceRecord;
    },
    get(id) { return id === workspaceRecord.id ? workspaceRecord : undefined; },
  };
  const ctx = new EventEmitter();
  ctx.get = (name) => ({
    speechToText, textToSpeech, agents, sessionController, permissionPresets, workspaceRegistry,
  }[name]);
  const host = new VoiceAgentHost(ctx, {
    downloadWorkerFactory,
    config: {
      wake: { enabled: wakeEnabled },
      tts: { enabled: ttsEnabled },
      overlay: { enabled: false, autoStart: false },
      audio: { endSilenceMs: 500, maxUtteranceMs: 5000 },
      agent: {
        sessionTitle: '测试语音助手',
        stateFile: path.join(directory, 'state.json'),
        workspaceDirectory,
      },
    },
  });
  calls.chat = [];
  const overlay = {
    running: true,
    send(event) { calls.chat.push(event); return true; },
    startCapture(options) { calls.captures.push(options); return true; },
    yieldCaptureWhenQuiet() { calls.yields = (calls.yields ?? 0) + 1; return true; },
    finishCapture() { calls.finishes += 1; return true; },
    stopAudio() { calls.stops += 1; return true; },
    cancelCapture() { calls.cancelsCapture += 1; return true; },
    startWake() { calls.wakeStarts += 1; return true; },
    stopWake() { calls.wakeStops += 1; return true; },
    setState() { return true; },
    sendAudioChunk(streamId, sampleRate, bytes, caption) {
      calls.audio.push({ streamId, sampleRate, bytes, caption });
      return true;
    },
    sendAudioEnd(streamId) { calls.audioEnds.push(streamId); return true; },
  };
  Object.defineProperty(host, 'overlay', { value: overlay, configurable: true });
  const kws = wakeEnabled ? new FakeKwsService() : null;
  const runtime = new VoiceAgentRuntime({
    host,
    ctx,
    kwsServiceFactory: wakeEnabled ? () => kws : undefined,
  }).attach();
  // In production startOverlay wires the state machine to host state-change
  // events (and the overlay state); this harness mirrors that bridge.
  const unsubscribeState = host.machine.subscribe((change) => { host.emit('state-change', change); });
  t.after(() => unsubscribeState?.());
  t.after(() => { runtime.dispose(); host.dispose(); });
  return {
    ctx, host, runtime, calls, overlay, kws, ttsBytes, sessionId, permissionState, permissionPresets,
    workspaceDirectory, workspaceRecord, workspaceRegistry,
    setTranscript: (value) => { transcriptText = value; },
  };
}

test('overlay action → in-memory WAV → fake official ASR → new DSH session → tool state → official TTS → idle', async (t) => {
  const h = makeHarness(t);
  assert.equal(h.host.state, 'idle');

  h.host.emit('overlay-action', 'start-listening');
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.captures.length, 1);
  assert.deepEqual(h.calls.captures[0], { silenceMs: 500, maxMs: 5000, rmsThreshold: 0.012 });

  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.25, -0.25, 0]), 16000);
  h.host.emit('overlay-event', {
    type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end',
  });
  assert.equal(h.host.state, 'recognizing');
  await until(() => h.calls.followups.length === 1);
  assert.equal(h.host.state, 'thinking');
  assert.equal(h.calls.transcribe.length, 1);
  assert.equal(h.calls.followups[0].content[0].text, '打开记事本');
  assert.equal(h.calls.creates.length, 1);
  assert.equal(h.workspaceDirectory, path.join(path.dirname(h.host.config.agent.stateFile), 'workspace'));
  assert.deepEqual(h.calls.workspaceCreates, [{ path: h.workspaceDirectory, title: 'dsh语音助手' }]);
  assert.equal(h.calls.creates[0].workspaceId, h.workspaceRecord.id);
  assert.equal(h.calls.creates[0].cwd, undefined);
  assert.deepEqual(h.calls.workspaceAttaches, [h.sessionId]);
  assert.deepEqual([...h.workspaceRecord.sessionIds], [h.sessionId]);
  assert.equal(h.workspaceRecord.title, 'dsh语音助手');
  assert.equal(h.calls.renames[0].title, '测试语音助手');
  assert.equal(JSON.parse(fs.readFileSync(h.host.config.agent.stateFile, 'utf8')).sessionId, h.sessionId);
  assert.deepEqual(h.calls.permissionSets, [{ sessionId: h.sessionId, preset: 'danger-full-access' }]);
  assert.equal(h.permissionState.current, 'danger-full-access');

  const session = { id: h.sessionId };
  h.ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
  h.ctx.emit('session/event', session, { type: 'tool/call', data: {} });
  assert.equal(h.host.state, 'executing');
  h.ctx.emit('session/event', session, { type: 'tool/result', data: {} });
  assert.equal(h.host.state, 'thinking');
  h.ctx.emit('session/event', session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: 'internal' }, { type: 'text', text: '好的，已经完成。' }] } },
  });
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(h.host.state, 'speaking');
  await until(() => h.calls.audioEnds.length === 1);
  assert.equal(h.calls.tts[0].text, '好的，已经完成。');
  assert.deepEqual(h.calls.audio.filter(packet => packet.caption).map(packet => packet.caption.text), ['好的，已经完成。']);
  assert.equal(h.calls.audio.every((entry) => entry.sampleRate === 24000), true);
  assert.deepEqual(Buffer.concat(h.calls.audio.map((entry) => entry.bytes)), Buffer.concat(h.ttsBytes));

  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[0] });
  assert.equal(h.host.state, 'idle');
  await until(() => h.host.state === 'listening' && h.calls.captures.length === 2);
  assert.equal(h.calls.tts.length, 1); // continuing by voice does not replay “我在呢”

  h.setTranscript('退下');
  h.host.emit('overlay-event', {
    type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end',
  });
  await until(() => h.host.state === 'dismissed');
  await until(() => h.calls.audioEnds.length === 2);
  assert.equal(h.calls.tts.at(-1).text, '再见');
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.captures.length, 2);
  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[1] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.captures.length, 2);
});

test('interrupt cancels the active DSH turn and continuous listening resumes without submitting control text', async (t) => {
  const h = makeHarness(t);
  h.host.emit('overlay-action', 'start-listening');
  h.setTranscript('打断一下');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.2, -0.2]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 80, reason: 'vad-end' });
  await until(() => h.host.state === 'listening' && h.calls.captures.length === 2);
  assert.equal(h.calls.followups.length, 0);
  assert.equal(h.calls.creates.length, 0);

  h.setTranscript('打开记事本');
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 80, reason: 'vad-end' });
  await until(() => h.calls.followups.length === 1);
  assert.equal(h.host.state, 'thinking');
  h.host.emit('overlay-action', 'interrupt');
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.cancels.length, 1);
  assert.deepEqual(h.calls.cancels[0][0], { kind: 'user' });
  assert.ok(h.calls.stops >= 1);
  assert.ok(h.calls.cancelsCapture >= 1);
  assert.equal(h.calls.captures.length, 3);
});

test('dismiss cancels microphone capture and suppresses late ASR completions', async (t) => {
  const h = makeHarness(t);
  h.host.emit('overlay-action', 'start-listening');
  h.host.emit('overlay-action', 'dismiss');
  assert.equal(h.host.state, 'dismissed');
  assert.ok(h.calls.cancelsCapture >= 1);
  assert.equal(h.calls.transcribe.length, 0);
  await until(() => h.calls.audioEnds.length === 1);
  assert.equal(h.calls.tts.at(-1).text, '再见');
  assert.equal(h.host.state, 'dismissed');
  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[0] });
  h.host.emit('overlay-action', 'wake');
  assert.equal(h.host.state, 'waking');
  await until(() => h.calls.audioEnds.length === 2);
  assert.equal(h.calls.tts.at(-1).text, '我在呢');
  assert.equal(h.calls.captures.length, 1);
  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[1] });
  assert.equal(h.host.state, 'listening');
});

function pcm16Frame16(value) {
  const bytes = Buffer.alloc(1024 * 2);
  for (let index = 0; index < 1024; index += 1) bytes.writeInt16LE(value, index * 2);
  return bytes.toString('base64');
}

async function driveToSpeaking(h) {
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts > 0);
  assert.equal(h.host.capabilities().wakeWord, true);
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.25, -0.25, 0]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end' });
  await until(() => h.calls.followups.length === 1);
  const session = { id: h.sessionId };
  h.ctx.emit('session/event', session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在播报的回复' }] } } });
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(h.host.state, 'speaking');
  await until(() => h.calls.audioEnds.length === 1);
  await until(() => h.calls.wakeStarts >= 2);
}

test('a local wake phrase waits for quiet, speaks 我在呢, and only then opens command listening', async (t) => {
  const h = makeHarness(t, { wakeEnabled: true });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts > 0);
  h.kws.emitKeyword('你好鲸鱼');
  assert.equal(h.host.state, 'idle');
  assert.equal(h.calls.tts.length, 0);

  for (let index = 0; index < 5; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  assert.equal(h.host.state, 'waking');
  await until(() => h.calls.audioEnds.length === 1);
  assert.equal(h.calls.tts.at(-1).text, '我在呢');
  assert.equal(h.calls.captures.length, 0);
  assert.equal(h.host.state, 'waking');

  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[0] });
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.captures.length, 1);
});

test('loud speech alone does not interrupt TTS; the configured keyword does and then quietly reopens listening', async (t) => {
  const h = makeHarness(t, { wakeEnabled: true });
  await driveToSpeaking(h);
  const capturesBeforeKeyword = h.calls.captures.length;
  const stopsBeforeKeyword = h.calls.stops;

  const loud = pcm16Frame16(3000);
  for (let index = 0; index < 5; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: loud });
  assert.equal(h.host.state, 'speaking');
  assert.equal(h.calls.stops, stopsBeforeKeyword);
  assert.equal(h.calls.captures.length, capturesBeforeKeyword);

  h.kws.emitKeyword('打断一下');
  assert.equal(h.host.state, 'interrupted');
  assert.ok(h.calls.stops > stopsBeforeKeyword);
  assert.equal(h.calls.captures.length, capturesBeforeKeyword);
  for (let index = 0; index < 5; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'listening');
  assert.equal(h.calls.followups.length, 1);
  assert.equal(h.calls.captures.length, capturesBeforeKeyword + 1);
});

test('thinking and executing can be interrupted by keyword, cancel the DSH turn, and resume listening', async (t) => {
  const h = makeHarness(t, { wakeEnabled: true });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts > 0);
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.25, -0.25, 0]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end' });
  await until(() => h.calls.followups.length === 1);
  assert.equal(h.host.state, 'thinking');
  await until(() => h.calls.wakeStarts >= 2);
  assert.equal(h.calls.wakeStops, 1); // stopped only for the command-capture stream
  h.kws.emitKeyword('打断');
  assert.equal(h.host.state, 'interrupted');
  assert.equal(h.calls.cancels.length, 1);
  assert.deepEqual(h.calls.cancels[0][0], { kind: 'user' });
  assert.equal(h.calls.followups.length, 1);
  for (let index = 0; index < 5; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'listening' && h.calls.captures.length === 2);

  h.setTranscript('打开记事本');
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end' });
  await until(() => h.calls.followups.length === 2);
  assert.equal(h.host.state, 'thinking');
  h.ctx.emit('session/event', { id: h.sessionId }, { type: 'tool/call', data: {} });
  assert.equal(h.host.state, 'executing');
  const loud = pcm16Frame16(3000);
  h.setTranscript('稍等');
  for (let index = 0; index < 3; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: loud });
  for (let index = 0; index < 13; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'listening' && h.calls.transcribe.length === 3);
  assert.equal(h.calls.cancels.length, 2);
  assert.equal(h.calls.captures.length, 3);
});

test('speech during TTS stops only after local ASR confirms exactly the prompt word', async (t) => {
  const h = makeHarness(t, { wakeEnabled: true });
  await driveToSpeaking(h);
  const loud = pcm16Frame16(3000);
  h.setTranscript('今天天气不错');
  for (let index = 0; index < 3; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: loud });
  for (let index = 0; index < 13; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.calls.transcribe.length === 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.host.state, 'speaking');
  assert.equal(h.calls.followups.length, 1);

  h.setTranscript('打断一下');
  for (let index = 0; index < 3; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: loud });
  for (let index = 0; index < 13; index += 1) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'listening' && h.calls.transcribe.length === 3);
  assert.ok(h.calls.stops > 0);
  assert.equal(h.calls.followups.length, 1);
  assert.equal(h.calls.captures.length, 2);
});

test('a voice command fails closed when the full-access preset cannot be applied', async (t) => {
  const h = makeHarness(t);
  h.permissionPresets.set = () => { throw new Error('permission service refused'); };
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.25, -0.25, 0]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end' });
  await until(() => h.host.state === 'error');
  assert.equal(h.calls.followups.length, 0);
  assert.equal(h.calls.permissionSets.length, 0);
});

test('dual-track guidance is registered on the voice Agent once and is disposed by the runtime', async (t) => {
  const h = makeHarness(t);
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.25, -0.25, 0]), 16000);
  h.host.emit('overlay-event', {
    type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end',
  });
  await until(() => h.calls.followups.length === 1);
  assert.equal(h.calls.guidanceSections.length, 1);
  const section = h.calls.guidanceSections[0];
  assert.equal(section.name, 'dsh-voice-agent:dual-track');
  assert.equal(typeof section.order, 'number');
  assert.equal(section.interpolate, false);
  const guidance = section.text();
  assert.match(guidance, /前台轨/);
  assert.match(guidance, /后台轨/);
  assert.match(guidance, /subagent/);
  assert.match(guidance, /wait_agent/);
  assert.match(guidance, /结束本轮/);

  h.ctx.emit('session/event', { id: h.sessionId }, {
    type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
  });
  await until(() => h.host.state === 'listening' && h.calls.captures.length === 2);
  h.setTranscript('打开浏览器');
  h.host.emit('overlay-event', {
    type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end',
  });
  await until(() => h.calls.followups.length === 2);
  assert.equal(h.calls.guidanceSections.length, 1, 'reusing the Agent must not register a duplicate section');

  h.runtime.dispose();
  assert.equal(h.calls.guidanceDisposed, 1);
});

function setupJobs(t) {
  const h = makeHarness(t);
  const jobs = [];
  const ctx = h.ctx;
  const agents = ctx.get('agents');
  const originalGet = agents.get;
  agents.get = id => jobs.find(j => j.session.id === id) ?? originalGet(id);
  ctx.get('sessionController').create = async (options) => {
    if (options.cwd) throw Error('expected workspace group');
    const id = 'bg-' + (jobs.length + 1);
    const events = [];
    const job = {
      session: { id, ownEvents: () => events },
      status: 'running',
      sent: [], cancelled: [], additions: [], permissionAtSubmit: [],
      emit(type, data) {
        events.push({ type, data });
        ctx.emit('session/event', this.session, events.at(-1));
      },
      followup(message) {
        this.permissionAtSubmit.push(h.permissionPresets.current(this.session));
        this.sent.push(message);
        this.emit('turn/start', { turn: 1 });
        this.emit('user/message', message);
      },
      steer(message) { this.additions.push(message); },
      cancel(...args) { this.cancelled.push(args); },
      end(text, kind = 'completed') {
        this.status = 'idle';
        this.emit('assistant/message', { turn: 1, message: { content: [{ type: 'text', text }] } });
        this.emit('turn/end', { turn: 1, reason: { kind } });
      },
    };
    jobs.push(job);
    return { sessionId: id };
  };
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.2, -0.2]), 16000);
  h.say = text => {
    assert.equal(h.host.state, 'listening');
    h.setTranscript(text);
    h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64') });
  };
  h.endAudio = () => h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds.at(-1) });
  h.quiet = () => h.host.emit('overlay-event', { type: 'capture-empty', reason: 'background-quiet' });
  h.ask = async text => {
    const before = h.calls.audioEnds.length;
    h.say(text);
    await until(() => h.calls.audioEnds.length === before + 1);
    h.endAudio();
    await until(() => h.host.state === 'listening');
    return h.calls.tts.at(-1).text;
  };
  h.jobs = jobs;
  return h;
}

test('separate sidebar sessions, accurate status, targeted steer and cancel, no foreground takeover', async t => {
  const h = setupJobs(t);
  await h.ask('帮我写个个人网站');
  await h.ask('后台整理资料');
  assert.equal(h.jobs.length, 2);
  assert.deepEqual(h.calls.renames.map(r => r.sessionId), ['bg-1', 'bg-2']);
  assert.match(h.calls.renames[0].title, /后台 1.*个人网站/);
  assert.deepEqual(h.jobs.map(job => job.permissionAtSubmit), [['danger-full-access'], ['danger-full-access']]);
  assert.deepEqual(h.calls.permissionSets.filter(entry => entry.sessionId.startsWith('bg-')), [
    { sessionId: 'bg-1', preset: 'danger-full-access' },
    { sessionId: 'bg-2', preset: 'danger-full-access' },
  ]);
  assert.equal(h.calls.followups.length, 0);
  assert.equal(fs.existsSync(h.host.config.agent.stateFile), false);
  assert.match(await h.ask('现在有几个任务在执行'), /2个/);
  assert.match(await h.ask('取消后台任务'), /编号/);
  await h.ask('给一号任务补充，使用蓝色');
  assert.equal(h.jobs[0].additions[0].content[0].text, '使用蓝色');
  await h.ask('取消二号任务');
  assert.equal(h.jobs[1].cancelled.length, 1);
  assert.equal(h.jobs[0].cancelled.length, 0);
  assert.equal(h.calls.cancels.length, 0);
  h.jobs[1].end('ignored', 'aborted');
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.cancelsCapture, 0);
  assert.equal(h.calls.yields, 1);
  h.quiet();
  await until(() => h.host.state === 'speaking');
  assert.match(h.calls.tts.at(-1).text, /2号任务已停止/);
});

test('background work is not submitted when its DSH full-access preset cannot be applied', async t => {
  const h = setupJobs(t);
  h.permissionPresets.set = (session, preset) => {
    if (session.id.startsWith('bg-')) throw new Error('preset refused');
    h.permissionState.current = preset;
  };
  assert.match(await h.ask('后台写个人网站'), /无法为独立任务设置完全权限/);
  assert.equal(h.jobs.length, 1);
  assert.equal(h.jobs[0].sent.length, 0);
  assert.equal(fs.existsSync(h.host.config.agent.stateFile), false);
});

test('settlement during ASR preserves next command and serializes distinct reports after the foreground reply', async t => {
  const h = setupJobs(t);
  await h.ask('后台制作网站');
  await h.ask('后台整理资料');
  const create = h.ctx.get('sessionController');
  create.create = async () => ({ sessionId: h.sessionId });
  h.say('打开记事本');
  assert.equal(h.host.state, 'recognizing');
  h.jobs[1].end('文档整理完毕');
  h.jobs[1].end('重复回调');
  assert.equal(h.host.state, 'recognizing');
  await until(() => h.calls.followups.length === 1);
  const session = { id: h.sessionId };
  h.ctx.emit('session/event', session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '记事本已打开' }] } } });
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => h.calls.audioEnds.length === 3);
  h.endAudio();
  await until(() => h.calls.audioEnds.length === 4);
  h.jobs[0].end('网站做好了');
  assert.equal(h.calls.stops, 0);
  assert.equal(h.calls.tts.length, 4);
  h.endAudio();
  await until(() => h.calls.audioEnds.length === 5);
  assert.deepEqual(h.calls.tts.slice(2).map(s => s.text), ['记事本已打开', '2号任务已结束。文档整理完毕', '1号任务已结束。网站做好了']);
  h.host.emit('overlay-action', 'interrupt');
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.cancels.length, 0);
  assert.match(await h.ask('重播后台结果'), /网站做好了/);
  h.ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } });
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.yields ?? 0, 0);
});

test('dismissed and offline results survive reload, without submitting twice or reading manual chats', async t => {
  const h = setupJobs(t);
  await h.ask('后台写月报');
  await h.ask('后台写周报');
  h.host.emit('overlay-action', 'dismiss');
  await until(() => h.calls.audioEnds.length === 3);
  h.endAudio();
  h.jobs[0].end('已经准备好');
  assert.equal(h.host.state, 'dismissed');
  h.runtime.dispose();
  h.jobs[1].end('failure', 'error');
  const next = new VoiceAgentRuntime({ host: h.host, ctx: h.ctx }).attach();
  t.after(() => next.dispose());
  h.host.emit('overlay-action', 'wake');
  await until(() => h.calls.audioEnds.length === 4);
  h.endAudio();
  h.quiet();
  await until(() => h.calls.audioEnds.length === 5);
  h.endAudio();
  await until(() => h.calls.audioEnds.length === 6);
  assert.match(h.calls.tts[4].text, /已经准备好/);
  assert.match(h.calls.tts[5].text, /未能完成/);
  assert.equal(h.jobs.length, 2);
  assert.equal(h.jobs[1].sent.length, 1);
  assert.equal(h.jobs[1].cancelled.length, 0);
});

test('ASR interrupt can carry the next instruction and skips the long command silence timeout', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  await driveToSpeaking(h);
  h.setTranscript('打断一下，打开浏览器');
  for (let i = 0; i < 3; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(3000) });
  for (let i = 0; i < 6; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.calls.followups.length === 2);
  assert.equal(h.calls.followups[1].content[0].text, '打开浏览器');
  assert.equal(h.calls.cancels.length, 0);
});

test('an existing voice Session is attached to the auto-created dsh语音助手 group and legacy titles are corrected', async (t) => {
  const h = makeHarness(t);
  fs.writeFileSync(
    h.host.config.agent.stateFile,
    `${JSON.stringify({ version: 1, sessionId: h.sessionId })}\n`,
    'utf8',
  );
  h.workspaceRecord.title = '旧分组';
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.from([0, 0.25, -0.25, 0]), 16000);
  h.host.emit('overlay-event', {
    type: 'utterance', audioBase64: Buffer.from(wav).toString('base64'), durationMs: 120, reason: 'vad-end',
  });
  await until(() => h.calls.followups.length === 1);
  assert.equal(h.calls.creates.length, 0, 'the stored voice Session is reused');
  assert.deepEqual(h.calls.workspaceCreates, [{ path: h.workspaceDirectory, title: 'dsh语音助手' }]);
  assert.deepEqual(h.calls.workspaceTitles, ['dsh语音助手']);
  assert.deepEqual(h.calls.workspaceAttaches, [h.sessionId]);
  assert.deepEqual([...h.workspaceRecord.sessionIds], [h.sessionId]);
  assert.equal(h.workspaceRecord.title, 'dsh语音助手');
});

test('speech immediately following KWS interrupt is retained until its own silence boundary', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  await driveToSpeaking(h);
  h.setTranscript('一下，打开浏览器');
  h.kws.emitKeyword('打断');
  for (let i = 0; i < 10; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(2600) });
  for (let i = 0; i < 10; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.calls.followups.length === 2);
  assert.equal(h.calls.followups[1].content[0].text, '打开浏览器');
});

test('a live interrupt keyword drops the unfinished command and listens for the next one', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts > 0);
  h.host.emit('overlay-action', 'start-listening');
  assert.equal(h.host.state, 'listening');
  const cancelledBefore = h.calls.cancelsCapture;
  h.kws.emitKeyword('打断');
  assert.equal(h.host.state, 'interrupted');
  assert.ok(h.calls.cancelsCapture > cancelledBefore);
  assert.equal(h.calls.wakeStarts, 2);
  for (let i = 0; i < 5; i++) {
    h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  }
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.captures.length, 2);
  assert.equal(h.calls.transcribe.length, 0);
  assert.equal(h.calls.followups.length, 0);
});

test('silent frames keep wake alive, a stalled device reconnects while dismissed and can wake again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const h = makeHarness(t, { wakeEnabled: true, ttsEnabled: false });
  const silence = () => h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  h.host.emit('overlay-action', 'start-listening');
  h.kws.emitKeyword('退下');
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.wakeStarts, 2);
  for (let i = 0; i < 10; ++i) {
    silence();
    t.mock.timers.tick(4000);
  }
  assert.equal(h.calls.wakeStops, 1);
  t.mock.timers.tick(8000);
  assert.equal(h.calls.wakeStops, 2);
  assert.match(h.calls.chat.at(-1).detail, /重连/);
  t.mock.timers.tick(1500);
  assert.equal(h.calls.wakeStarts, 3);
  silence();
  assert.deepEqual(h.calls.chat.at(-1), { type: 'wake-status', detail: '' });
  h.kws.emitKeyword('你好鲸鱼');
  for (let i = 0; i < 6; ++i) silence();
  await until(() => h.host.state === 'listening');
  assert.equal(h.calls.captures.length, 2);
  assert.equal(h.calls.wakeStops, 3);
  t.mock.timers.tick(16000);
  assert.equal(h.calls.wakeStarts, 3, 'command capture should own the only microphone');
});

test('disconnected wake devices retry with backoff and stop retrying when the overlay closes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const h = makeHarness(t, { wakeEnabled: true, ttsEnabled: false });
  const disconnect = () => h.host.emit('overlay-event', { type: 'capture-error', code: 'KWS_DEVICE_ENDED' });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  for (const delay of [1500, 3000, 6000, 12000, 24000, 30000, 30000]) {
    const starts = h.calls.wakeStarts;
    disconnect();
    disconnect();
    h.host.emit('overlay-action', 'dismiss');
    t.mock.timers.tick(delay - 1);
    assert.equal(h.calls.wakeStarts, starts);
    t.mock.timers.tick(1);
    assert.equal(h.calls.wakeStarts, starts + 1);
  }
  h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  disconnect();
  t.mock.timers.tick(1500);
  assert.equal(h.calls.wakeStarts, 9);
  disconnect();
  h.host.emit('overlay-closed', {});
  t.mock.timers.tick(60000);
  assert.equal(h.calls.wakeStarts, 9);
});

test('permission denial stops wake retries across state changes until an explicit new capture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const h = makeHarness(t, { wakeEnabled: true, ttsEnabled: false });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  h.host.emit('overlay-event', { type: 'capture-error', code: 'KWS_PERMISSION_DENIED' });
  assert.match(h.calls.chat.at(-1).detail, /允许麦克风/);
  h.host.emit('overlay-action', 'dismiss');
  t.mock.timers.tick(60000);
  assert.equal(h.calls.wakeStarts, 1);
  h.host.emit('overlay-action', 'wake');
  await until(() => h.host.state === 'listening');
  h.host.emit('overlay-event', { type: 'capture-error', code: 'NotAllowedError' });
  assert.equal(h.host.state, 'error');
  t.mock.timers.tick(60000);
  assert.equal(h.calls.wakeStarts, 1);
  h.host.emit('overlay-action', 'retry');
  h.host.emit('overlay-action', 'dismiss');
  assert.equal(h.calls.wakeStarts, 2);
});

test('a failed command still accepts a new wake word, including after a KWS worker restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const h = makeHarness(t, { wakeEnabled: true, ttsEnabled: false });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  h.host.emit('overlay-action', 'start-listening');
  h.host.emit('overlay-event', { type: 'capture-error', code: 'NotReadableError' });
  assert.equal(h.host.state, 'error');
  assert.equal(h.calls.wakeStarts, 2);
  h.kws.emit('kws-error');
  assert.equal(h.host.capabilities().wakeWord, false);
  assert.equal(h.kws.stopped, true);
  t.mock.timers.tick(1500);
  await until(() => h.calls.wakeStarts === 3);
  assert.equal(h.host.capabilities().wakeWord, true);
  h.kws.emitKeyword('你好鲸鱼');
  for (let i = 0; i < 6; ++i) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'listening');
});

test('a live dismiss keyword cancels command recording immediately without submitting the audio', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts > 0);
  h.host.emit('overlay-action', 'start-listening');
  assert.equal(h.calls.captures[0].detectControls, true);
  assert.equal(h.calls.wakeStops, 1);
  const seen = [];
  h.kws.pushSamples = samples => seen.push(samples);
  h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(2600) });
  assert.equal(seen.length, 1);
  h.kws.emitKeyword('你好鲸鱼');
  assert.equal(h.host.state, 'listening');
  h.kws.emitKeyword('你退下');
  assert.equal(h.host.state, 'dismissed');
  assert.ok(h.calls.cancelsCapture > 0);
  h.host.emit('overlay-event', { type: 'capture-empty', reason: 'no-speech' });
  await until(() => h.calls.audioEnds.length === 1);
  assert.equal(h.calls.tts[0].text, '再见');
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.transcribe.length, 0);
  assert.equal(h.calls.followups.length, 0);
});

test('dismiss variants recognized during playback stay local', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  await driveToSpeaking(h);
  h.setTranscript('你退一下。');
  for (let i = 0; i < 4; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(2600) });
  for (let i = 0; i < 6; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'dismissed');
  assert.equal(h.calls.followups.length, 1);
});

function typeChat(h, text) {
  h.host.emit('overlay-event', { type: 'chat-submit', text });
}

function voiceReplies(h, enabled) {
  h.host.emit('overlay-event', { type: 'voice-replies-enabled', enabled });
}

test('silent wake, voice and typed turns keep chat and continuous listening, without synthesizing acknowledgments', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  voiceReplies(h, false);
  assert.equal(h.host.config.tts.enabled, true);
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  h.kws.emitKeyword('你好鲸鱼');
  for (let i = 0; i < 6; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.host.state === 'listening');
  const audio = encodeWav16MonoPcm16(new Float32Array([0.1, -0.1]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(audio).toString('base64') });
  await until(() => h.calls.followups.length === 1);
  typeChat(h, '继续');
  reply(h, '已打开');
  await until(() => h.calls.followups.length === 2);
  reply(h, '收到');
  await until(() => h.host.state === 'listening');
  assert.equal(h.calls.captures.length, 2);
  assert.deepEqual(h.calls.chat.filter(e => e.item?.role === 'assistant').map(e => e.item.text), ['已打开', '收到']);
  h.host.emit('overlay-action', 'dismiss');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.tts.length, 0);
  assert.equal(h.calls.audio.length, 0);
  voiceReplies(h, true);
  h.host.emit('overlay-action', 'wake');
  await until(() => h.calls.audioEnds.length === 1);
  assert.equal(h.calls.tts[0].text, '我在呢');
});

test('muting an acknowledgment stops playback and leaves the correct recording state', async t => {
  const h = makeHarness(t);
  h.host.emit('overlay-action', 'dismiss');
  await until(() => h.calls.audioEnds.length === 1);
  const stops = h.calls.stops;
  voiceReplies(h, false);
  assert.equal(h.calls.stops, stops + 1);
  assert.equal(h.host.state, 'dismissed');
  voiceReplies(h, true);
  h.host.emit('overlay-action', 'wake');
  await until(() => h.calls.audioEnds.length === 2);
  assert.equal(h.host.state, 'waking');
  voiceReplies(h, false);
  assert.equal(h.host.state, 'listening');
  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds.at(-1) });
  assert.equal(h.calls.captures.length, 1);
});

test('muting while the provider is streaming cancels synthesis without dropping text or delayed chunks leaking through', async t => {
  const h = makeHarness(t);
  const gate = Promise.withResolvers();
  let aborted;
  h.ctx.get('textToSpeech').synthesize = async function* (spec, signal) {
    aborted = signal;
    yield Uint8Array.of(0, 1);
    await gate.promise;
    yield Uint8Array.of(2, 3);
  };
  h.host.emit('overlay-action', 'start-listening');
  const audio = encodeWav16MonoPcm16(new Float32Array([0.1, -0.1]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(audio).toString('base64') });
  await until(() => h.calls.followups.length === 1);
  reply(h, '回复正文');
  await until(() => h.calls.audio.length === 1);
  const stops = h.calls.stops;
  voiceReplies(h, false);
  assert.equal(aborted.aborted, true);
  assert.equal(h.calls.stops, stops + 1);
  voiceReplies(h, true);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.audio.length, 1);
  assert.equal(h.calls.audioEnds.length, 0);
  assert.equal(h.calls.chat.at(-1).item.text, '回复正文');
  assert.equal(h.calls.cancels.length, 0);
});

test('muted background reports appear once in chat without interrupting capture or playing later, and remain replayable', async t => {
  const h = setupJobs(t);
  voiceReplies(h, false);
  h.say('后台整理文档');
  await until(() => h.jobs[0]?.sent.length === 1 && h.host.state === 'listening');
  h.jobs[0].end('整理完成');
  assert.equal(h.calls.chat.filter(e => e.item?.source === 'report').length, 1);
  assert.equal(h.calls.yields ?? 0, 0);
  voiceReplies(h, true);
  h.quiet();
  await until(() => h.host.state === 'listening');
  assert.equal(h.calls.tts.length, 0);
  assert.match(await h.ask('重播后台结果'), /整理完成/);
});

test('the user preference cannot override a disabled TTS service', async t => {
  const h = makeHarness(t, { ttsEnabled: false });
  voiceReplies(h, false);
  voiceReplies(h, true);
  h.host.emit('overlay-action', 'dismiss');
  await new Promise(resolve => setImmediate(resolve));
  h.host.emit('overlay-action', 'wake');
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.tts.length, 0);
  assert.equal(h.host.config.tts.enabled, false);
});

function reply(h, text, turn = h.calls.followups.length) {
  const session = { id: h.sessionId };
  const content = [{ type: 'reasoning', text: 'private' }, { type: 'text', text }];
  h.ctx.emit('session/event', session, { type: 'assistant/message', data: { turn, message: { content } } });
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
}

test('official preview uses the configured DSH voice and stops without starting a conversation', async t => {
  const { host, calls, ttsBytes } = makeHarness(t);
  const send = (type, data) => host.emit('overlay-event', { type, ...data });
  send('tts-provider', { provider: 'official' });
  assert.equal(calls.chat.findLast(m => m.type === 'tts-status')?.available, true);
  send('tts-preview');
  await until(() => calls.audioEnds.length === 1);
  assert.equal(calls.tts[0].voice, 'stella');
  assert.deepEqual(calls.audio.map(a => a.bytes), ttsBytes);
  assert.equal(calls.audio[0].sampleRate, 24000);
  const active = () => calls.chat.findLast(m => m.type === 'tts-preview-status')?.active;
  assert.equal(active(), true);
  send('tts-preview', { stop: true });
  assert.equal(active(), false);
  assert.ok(calls.stops > 0);
  send('tts-preview');
  await until(() => calls.audioEnds.length === 2);
  send('audio-ended', { streamId: calls.audioEnds[0] });
  assert.equal(active(), true);
  send('audio-ended', { streamId: calls.audioEnds[1] });
  assert.equal(active(), false);
  assert.equal(calls.creates.length, 0);
  assert.equal(calls.captures.length, 0);
});

test('a local voice choice never sends text to official TTS and switching cancels active playback', async t => {
  const h = makeHarness(t);
  const original = h.host.textToSpeechAdapter.bind(h.host);
  const spoken = [];
  const local = {
    status: () => ({ available: true, sampleRate: 22050 }),
    async *synthesize(text, { signal }) {
      spoken.push({ text, signal });
      yield Uint8Array.of(1, 0, 2, 0);
    },
  };
  h.host.textToSpeechAdapter = provider => provider === 'local' ? local : original(provider);
  h.host.emit('overlay-event', { type: 'tts-provider', provider: 'local' });
  h.host.emit('overlay-action', 'dismiss');
  await until(() => h.calls.audioEnds.length === 1);
  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[0] });
  h.host.emit('overlay-action', 'wake');
  await until(() => h.calls.audioEnds.length === 2);
  assert.deepEqual(spoken.map(item => item.text), ['再见', '我在呢']);
  assert.ok(h.calls.audio.every(chunk => chunk.sampleRate === 22050));
  h.host.emit('overlay-event', { type: 'tts-provider', provider: 'official' });
  assert.ok(spoken[1].signal.aborted);
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.tts.length, 0);
  h.host.emit('overlay-action', 'dismiss');
  await until(() => h.calls.tts.length === 1);
  assert.equal(h.calls.tts[0].text, '再见');
});

test('ZONOS3 preview, voice changes and failures stay on the selected local provider', async t => {
  const h = makeHarness(t);
  const adapter = h.host.textToSpeechAdapter('zonos3');
  const requests = [];
  adapter.check = async () => adapter.status();
  adapter.status = () => ({ available: true, sampleRate: 44100 });
  adapter.synthesize = async function* (text, options) {
    requests.push({ ...options, voice: this.voice });
    if (requests.length > 1) throw Object.assign(new Error(), { code: 'ZONOS3_OFFLINE' });
    yield Buffer.from([1, 0, 2, 0]);
  };
  const select = localVoice => h.host.emit('overlay-event', { type: 'tts-provider', provider: 'zonos3', localVoice, speed: 1.2 });
  select('longbaiquemo');
  h.host.emit('overlay-event', { type: 'tts-preview' });
  await until(() => h.calls.audioEnds.length === 1);
  assert.equal(requests[0].speed, 1.2);
  assert.equal(requests[0].cue, undefined);
  assert.equal(requests[0].voice, 'longbaiquemo');
  assert.equal(h.calls.audio[0].sampleRate, 44100);
  assert.equal(h.calls.audio[0].caption.speed, 1.2);
  assert.match(h.calls.audio[0].caption.text, /今天想聊点什么/);
  select('../voice.wav');
  assert.equal(requests[0].signal.aborted, false);
  select('longfengyutong');
  assert.equal(requests[0].signal.aborted, true);
  h.host.emit('overlay-action', 'dismiss');
  await until(() => requests.length === 2);
  assert.equal(requests[1].voice, 'longfengyutong');
  assert.equal(requests[1].cue, 'dismiss');
  assert.equal(requests[1].speed, 1.2);
  h.host.emit('overlay-action', 'wake');
  await until(() => h.host.state === 'listening');
  assert.equal(requests[2].cue, 'wake');
  assert.ok(h.calls.chat.some(m => m.code === 'ZONOS3_OFFLINE'));
  assert.equal(h.calls.tts.length, 0);
  assert.equal(h.calls.chat.some(m => m.type === 'qwen-speak'), false);
});

test('ZONOS3 waits for the matching wake audio to finish before listening', async t => {
  const h = makeHarness(t);
  const adapter = h.host.textToSpeechAdapter('zonos3');
  const spoken = [];
  adapter.check = async () => adapter.status();
  adapter.status = () => ({ available: true, sampleRate: 44100 });
  adapter.synthesize = async function* (text, { cue, speed }) {
    spoken.push([text, cue, speed]);
    yield Buffer.alloc(24000);
    yield Buffer.alloc(16000);
  };
  h.host.emit('overlay-event', { type: 'tts-provider', provider: 'zonos3', localVoice: 'dec24_4', speed: 1.2 });
  h.host.emit('overlay-action', 'dismiss');
  await until(() => h.calls.audioEnds.length === 1);
  const ended = streamId => h.host.emit('overlay-event', { type: 'audio-ended', streamId });
  ended(h.calls.audioEnds[0]);
  h.host.emit('overlay-action', 'wake');
  await until(() => h.calls.audioEnds.length === 2);
  assert.deepEqual(spoken, [['再见', 'dismiss', 1.2], ['我在呢', 'wake', 1.2]]);
  assert.equal(h.host.state, 'waking');
  ended(h.calls.audioEnds[0]);
  assert.equal(h.host.state, 'waking');
  ended(h.calls.audioEnds[1]);
  await until(() => h.host.state === 'listening');
  assert.equal(h.calls.tts.length, 0);
});

test('Qwen preview is cancellable and a missing key never sends a reply to the official provider', async t => {
  const h = makeHarness(t);
  const overlay = Object.assign(new EventEmitter(), h.overlay);
  Object.defineProperty(h.host, 'overlay', { value: overlay, configurable: true });
  const send = (type, extra) => h.host.emit('overlay-event', { type, ...extra });
  send('tts-provider', { provider: 'qwen', configured: false });
  send('tts-preview');
  await until(() => h.calls.chat.some(m => m.type === 'tts-preview-status' && m.code === 'QWEN_KEY_MISSING'));
  send('tts-provider', { provider: 'qwen', configured: false, keyError: 'QWEN_KEY_DECRYPT' });
  send('tts-preview');
  await until(() => h.calls.chat.some(m => m.type === 'tts-preview-status' && m.code === 'QWEN_KEY_DECRYPT'));
  assert.equal(h.calls.chat.some(m => m.type === 'qwen-speak'), false);
  send('tts-provider', { provider: 'qwen', configured: true, speed: 1.4 });
  send('tts-provider', { provider: 'qwen', configured: true, changed: true });
  send('tts-preview');
  const request = h.calls.chat.find(m => m.type === 'qwen-speak');
  assert.ok(request);
  assert.equal(request.speed, 1.4);
  assert.ok(!Object.hasOwn(request, 'segmented'));
  overlay.emit('qwen-audio', { id: 'stale', pcm: 'AAAAAA==' });
  overlay.emit('qwen-audio', { id: request.id, pcm: 'AQACAA==' });
  await until(() => h.calls.audio.length === 1);
  assert.equal(h.calls.audio[0].sampleRate, 24000);
  assert.deepEqual([...h.calls.audio[0].bytes], [1, 0, 2, 0]);
  send('tts-provider', { provider: 'qwen', configured: false, changed: true });
  await until(() => h.calls.chat.some(m => m.type === 'qwen-cancel' && m.id === request.id));
  assert.equal(overlay.listenerCount('qwen-audio'), 0);
  h.host.emit('overlay-action', 'dismiss');
  await until(() => h.host.state === 'dismissed');
  h.host.emit('overlay-action', 'wake');
  await until(() => h.host.state === 'listening');
  assert.equal(h.calls.tts.length, 0);
});

test('provider checks are offline and downloads accept no path or URL from the overlay', async t => {
  const workers = [];
  const h = makeHarness(t, {
    downloadWorkerFactory(url, options) {
      const worker = new EventEmitter();
      worker.terminate = async () => { worker.stopped = true; };
      workers.push({ url, options, worker });
      return worker;
    },
  });
  const emit = (type, extra) => h.host.emit('overlay-event', { type, ...extra });
  const latest = () => h.calls.chat.findLast(m => m.type === 'tts-download-status');
  for (const provider of ['local', 'official']) {
    emit('tts-provider', { provider });
    assert.deepEqual(latest(), { type: 'tts-download-status', state: 'missing', percent: 0 });
    assert.equal(h.calls.chat.at(-1).type, 'tts-status');
  }
  assert.equal(workers.length, 0);
  emit('tts-download', { url: 'https://example.invalid', directory: 'elsewhere' });
  emit('tts-download');
  assert.equal(latest().state, 'downloading');
  await until(() => workers.length === 1);
  const first = workers[0];
  assert.equal(fileURLToPath(first.url), path.join(root, 'scripts', 'download-tts.mjs'));
  assert.deepEqual(first.options.workerData, {
    directory: path.join(path.dirname(h.host.config.agent.stateFile), 'voice', 'tts'),
  });
  first.worker.emit('message', { percent: 34 });
  emit('tts-provider', { provider: 'local' });
  assert.deepEqual(latest(), { type: 'tts-download-status', state: 'downloading', percent: 34 });
  emit('tts-cancel');
  assert.equal(first.worker.stopped, true);
  assert.equal(latest().state, 'cancelled');
  emit('tts-download');
  first.worker.emit('message', { verified: true });
  first.worker.emit('exit', 1);
  await until(() => workers.length === 2);
  assert.equal(latest().state, 'downloading');
  workers[1].worker.emit('error', new Error('offline'));
  assert.equal(latest().state, 'error');
  emit('tts-download');
  await until(() => workers.length === 3);
  h.host.textToSpeechAdapter = () => ({ status: () => ({ available: true, sampleRate: 22050 }) });
  workers[2].worker.emit('message', { verified: true });
  assert.deepEqual(latest(), { type: 'tts-download-status', state: 'ready', percent: 100 });
  assert.deepEqual(h.calls.chat.at(-1), { type: 'tts-status', provider: 'local', available: true });
  emit('tts-provider', { provider: 'official' });
  assert.equal(latest().state, 'ready');
  assert.equal(workers.length, 3);
});

test('disposing a runtime or host stops downloads and discards late worker messages', async t => {
  for (const owner of ['runtime', 'host']) {
    const worker = new EventEmitter();
    let started = false;
    worker.terminate = async () => { worker.stopped = true; };
    const h = makeHarness(t, { downloadWorkerFactory: () => { started = true; return worker; } });
    h.host.emit('overlay-event', { type: 'tts-download' });
    await until(() => started);
    h[owner].dispose();
    assert.equal(worker.stopped, true);
    const previous = h.calls.chat.length;
    worker.emit('message', { percent: 50 });
    worker.emit('message', { verified: true });
    assert.equal(h.calls.chat.length, previous);
  }
});

test('a missing local model permits wake and recording without cloud synthesis', async t => {
  const h = makeHarness(t);
  h.host.emit('overlay-event', { type: 'tts-provider', provider: 'local' });
  assert.deepEqual(h.calls.chat.at(-1), { type: 'tts-status', provider: 'local', available: false,
    code: undefined });
  h.host.emit('overlay-action', 'dismiss');
  await new Promise(resolve => setImmediate(resolve));
  h.host.emit('overlay-action', 'wake');
  assert.equal(h.host.state, 'listening');
  assert.equal(h.calls.tts.length, 0);
  assert.equal(h.calls.captures.length, 1);
  const wav = encodeWav16MonoPcm16(new Float32Array([0.2, -0.2]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64') });
  await until(() => h.calls.followups.length === 1);
  reply(h, '测试文字');
  await until(() => h.host.state === 'listening');
  assert.ok(h.calls.chat.some(m => m.item?.text === '测试文字'));
  assert.equal(h.calls.tts.length, 0);
});

test('DSH progress belongs to its own turn, can be hidden again, and never enters speech', async t => {
  const h = makeHarness(t);
  h.host.emit('overlay-event', { type: 'thinking-enabled', enabled: true });
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(new Float32Array([0.2, -0.2]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64') });
  await until(() => h.calls.followups.length === 1);
  const session = { id: h.sessionId };
  const chunk = { type: 'reasoning-delta', text: '正在核对日程' };
  h.ctx.emit('session/event', session, { type: 'assistant/chunk', data: { turn: 2, chunk } });
  assert.equal(h.calls.chat.some(m => m.type === 'chat-progress'), false);
  h.ctx.emit('session/event', session, { type: 'assistant/chunk', data: { turn: 1, chunk } });
  assert.equal(h.calls.chat.at(-1).text, chunk.text);
  const content = [{ type: 'thinking', text: '日程已核对' }, { type: 'text', text: '下午开会' }];
  h.ctx.emit('session/event', session, { type: 'assistant/message', data: { turn: 1, message: { content } } });
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => h.calls.tts.length === 1);
  assert.equal(h.calls.tts[0].text, '下午开会');
  assert.equal(h.calls.chat.at(-1).item.progress, '日程已核对');
  h.host.emit('overlay-event', { type: 'thinking-enabled', enabled: false });
  h.host.emit('overlay-event', { type: 'chat-history' });
  assert.equal(h.calls.chat.at(-1).items.at(-1).progress, undefined);
});

test('typed exchanges use the voice session, serialize replies and respect silent dismissal', async t => {
  const h = makeHarness(t);
  typeChat(h, '退下');
  assert.equal(h.host.state, 'dismissed');
  typeChat(h, '第一条');
  typeChat(h, '第二条');
  await until(() => h.calls.followups.length === 1);
  reply(h, '收到第一条');
  await until(() => h.calls.followups.length === 2);
  reply(h, '收到第二条');
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.creates.length, 1);
  assert.equal(h.calls.captures.length, 0);
  assert.equal(h.calls.tts.length, 0);
  assert.deepEqual(h.calls.chat.filter(e => e.item?.role === 'assistant').map(e => e.item.text), ['收到第一条', '收到第二条']);
});

test('a spoken command finishes before queued text, then listening resumes without an extra TTS turn', async t => {
  const h = makeHarness(t);
  h.host.emit('overlay-action', 'start-listening');
  typeChat(h, '排队');
  assert.equal(h.calls.yields, 1);
  const audio = encodeWav16MonoPcm16(new Float32Array([0.1, -0.1]), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(audio).toString('base64') });
  await until(() => h.calls.followups.length === 1);
  reply(h, '已打开');
  await until(() => h.calls.audioEnds.length === 1);
  h.host.emit('overlay-event', { type: 'audio-ended', streamId: h.calls.audioEnds[0] });
  await until(() => h.calls.followups.length === 2);
  reply(h, '文字回复');
  await until(() => h.host.state === 'listening');
  assert.deepEqual(h.calls.followups.map(m => m.content[0].text), ['打开记事本', '排队']);
  assert.deepEqual(h.calls.tts.map(tts => tts.text), ['已打开']);
  assert.deepEqual(h.calls.chat.filter(e => e.item?.source === 'voice').map(e => e.item.text), ['打开记事本', '已打开']);
});

test('history resolves cold voice sessions, excludes interrupted turns and never mirrors tool or reasoning blocks', async t => {
  const h = makeHarness(t);
  typeChat(h, '这次的问题');
  await until(() => h.calls.followups.length === 1);
  reply(h, '这次的回复');
  const agent = h.ctx.get('agents').get(h.sessionId);
  const exchange = (text, kind) => [
    { type: 'turn/start' },
    { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'tool/result', data: { content: [{ type: 'text', text: 'tool' }] } },
    { type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'reasoning', text: 'internal' }, { type: 'text', text: '旧回复' }] } } },
    { type: 'turn/end', data: { reason: { kind } } },
  ];
  agent.session.ownEvents = () => [...exchange('被打断', 'aborted'), ...exchange('旧问题', 'completed')];
  h.ctx.get('agents').get = () => undefined;
  h.ctx.get('sessionController').resolveAgent = async id => id === h.sessionId ? { agent } : null;
  for (let i = 1; i <= 2; i++) {
    h.host.emit('overlay-event', { type: 'chat-history' });
    await until(() => h.calls.chat.filter(m => m.type === 'chat-history').length === i);
    assert.deepEqual(h.calls.chat.at(-1).items.map(m => m.text), ['旧问题', '旧回复', '这次的问题', '这次的回复']);
  }
  h.host.emit('overlay-event', { type: 'chat-enabled', enabled: false });
  const count = h.calls.chat.length;
  typeChat(h, '已关闭');
  h.host.emit('overlay-event', { type: 'chat-history' });
  assert.equal(h.calls.chat.length, count);
  assert.equal(h.host.state, 'idle');
});

test('denial is reported once and interrupt cancels queued text as well as the active request', async t => {
  const h = makeHarness(t);
  typeChat(h, '打开计算器');
  typeChat(h, '不要执行的消息');
  await until(() => h.calls.followups.length === 1);
  for (const type of ['tool/ptc-dispatch', 'tool/result']) {
    h.ctx.emit('session/event', { id: h.sessionId }, { type, data: { turn: 1, error: { code: 'APP_ACCESS_DENIED' } } });
  }
  assert.equal(h.calls.chat.filter(m => m.item?.source === 'permission').length, 1);
  typeChat(h, '打断');
  reply(h, '迟来的消息');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.followups.length, 1);
  assert.equal(h.calls.cancels.length, 1);
  assert.ok(!h.calls.chat.some(e => e.item?.text === '迟来的消息'));
  assert.equal(h.calls.captures.length, 0);
});

test('a background result arrives once in chat while dismissed and is still available for replay', async t => {
  const h = setupJobs(t);
  typeChat(h, '退下');
  typeChat(h, '后台整理文档');
  await until(() => h.jobs[0]?.sent.length === 1 && h.host.state === 'dismissed');
  h.jobs[0].end('文档已经整理好');
  h.host.emit('overlay-event', { type: 'chat-history' });
  const messages = h.calls.chat.at(-1).items;
  assert.equal(messages.filter(m => m.source === 'report').length, 1);
  assert.match(messages.at(-1).text, /文档已经整理好/);
  assert.equal(h.calls.tts.length, 0);
});

test('wake device failure cannot interrupt typing and stale audio errors do not stop a new stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const h = makeHarness(t, { wakeEnabled: true });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  typeChat(h, '简短回复');
  await until(() => h.calls.followups.length === 1);
  h.host.emit('overlay-event', { type: 'capture-error', code: 'KWS_MICROPHONE_ERROR' });
  assert.equal(h.host.state, 'thinking');
  reply(h, '已收到');
  assert.equal(h.host.state, 'idle');
  assert.equal(h.calls.captures.length, 0);
  assert.equal(h.calls.tts.length, 0);
  t.mock.timers.tick(1500);
  assert.equal(h.calls.wakeStarts, 2);
  h.kws.emitKeyword('你好鲸鱼');
  for (let i = 0; i < 6; i++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  await until(() => h.calls.audioEnds.length === 1);
  h.host.emit('overlay-event', { type: 'audio-error', streamId: 'old', code: 'AUDIO_PLAYBACK_FAILED' });
  assert.equal(h.host.state, 'waking');
});

test('the text backlog is bounded and the ninth waiting draft can be retried', async t => {
  const h = makeHarness(t);
  typeChat(h, '当前问题');
  await until(() => h.calls.followups.length === 1);
  for (let n = 1; n <= 9; n++) typeChat(h, '排队' + n);
  assert.equal(h.calls.chat.at(-1).type, 'chat-notice');
  assert.equal(h.calls.chat.at(-1).draft, '排队9');
  typeChat(h, '退下');
  assert.equal(h.host.state, 'dismissed');
  assert.equal(h.calls.followups.length, 1);
});

test('an amendment checks permissions again and never steers when verification fails', async t => {
  const h = setupJobs(t);
  await h.ask('后台整理文档');
  h.permissionPresets.current = () => 'workspace-write';
  assert.match(await h.ask('给一号任务补充，添加日期'), /无法为独立任务设置完全权限/);
  assert.equal(h.jobs[0].additions.length, 0);
});

test('a typed request after a pending wake does not wait for room silence', async t => {
  const h = makeHarness(t, { wakeEnabled: true });
  h.host.emit('overlay-ready');
  await until(() => h.calls.wakeStarts === 1);
  h.kws.emitKeyword('你好鲸鱼');
  typeChat(h, '文字继续');
  await until(() => h.calls.followups.length === 1);
  h.kws.emitKeyword('打断');
  for (let n = 0; n < 6; n++) h.host.emit('overlay-event', { type: 'kws-frame', pcmBase64: pcm16Frame16(0) });
  assert.equal(h.calls.captures.length, 0);
  assert.equal(h.calls.tts.length, 0);
  assert.equal(h.calls.cancels.length, 1);
  typeChat(h, '可以继续吗');
  await until(() => h.calls.followups.length === 2);
  reply(h, '可以');
  assert.equal(h.host.state, 'idle');
});
