import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';
import { VoiceAgentRuntime } from '../src/host/voice-agent-runtime.js';
import { encodeWav16MonoPcm16 } from '../src/ui/audio-codec.js';
import { HANDOFF } from '../src/core/dual-track.js';

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-conversation-'));
  const ctx = new EventEmitter();
  const agents = new Map();
  const sent = [];
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: ['off', 'low', 'high', 'max'].map(id => ({ id })) } }) };
  const services = {
    agents, permissionPresets: { current: () => 'danger-full-access', set() {} },
    sessionController: {
      async create() {
        const session = { id: 's' + agents.size };
        let guidance;
        const systemPrompt = { section(section) { guidance = section; } };
        let selected = { provider: 'deepseek-official', model: 'test' };
        const emit = (type, data) => ctx.emit('session/event', session, { type, data });
        agents.set(session.id, {
          session, ctx: { llm, systemPrompt }, status: 'idle',
          model: { current: () => selected, select: value => { selected = value; } },
          followup(message) {
            const turn = sent.length + 1;
            sent.push({
              id: session.id, text: message.content[0].text, effort: selected.reasoningEffort,
              guidance: guidance?.text(),
              finish(text) {
                emit('assistant/message', { turn, message: { content: [{ type: 'text', text }] } });
                emit('turn/end', { turn, reason: { kind: 'completed' } });
              },
            });
            emit('turn/start', { turn });
            emit('user/message', { message, turn });
          },
          cancel() { cancellations++; },
        });
        return { sessionId: session.id };
      },
    },
  };
  let cancellations = 0;
  ctx.get = key => services[key];
  const host = new VoiceAgentHost(ctx, { config: {
    tts: { enabled: false }, wake: { enabled: false },
    agent: { stateFile: path.join(dir, 'state.json'), workspaceDirectory: path.join(dir, 'work') },
  } });
  const runtime = new VoiceAgentRuntime({ host, ctx }).attach();
  const off = host.machine.subscribe(change => host.emit('state-change', change));
  t.after(() => { off(); runtime.dispose(); host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  return {
    host, sent, llm, cancellations: () => cancellations,
    select: effort => host.emit('overlay-event', { type: 'reasoning-effort', effort }),
    chat: text => host.emit('overlay-event', { type: 'chat-submit', text }),
  };
}

test('queued text and a handoff keep the effort selected when each message was sent', async t => {
  const h = harness(t);
  h.select('low');
  h.chat('第一条');
  h.select('max');
  h.chat('第二条');
  h.select('high');
  await tick();
  assert.equal(h.sent.length, 1);
  h.sent[0].finish('收到');
  await tick();
  h.sent[1].finish(HANDOFF);
  await tick();
  h.select('invalid');
  h.chat('后台整理资料');
  await tick();
  assert.deepEqual(h.sent.map(({ id, text, effort }) => [id, text, effort]), [
    ['s0', '第一条', 'low'], ['s0', '第二条', 'max'], ['s1', '第二条', 'max'], ['s2', '整理资料', 'high'],
  ]);
});

test('instant guidance follows queued messages, with no carryover to later turns or background prompts', async t => {
  const h = harness(t);
  h.select('off');
  h.chat('第一条');
  h.select('high');
  h.chat('第二条');
  h.select('off');
  await tick();
  assert.equal(h.sent[0].effort, 'off');
  assert.match(h.sent[0].guidance, /先说结论|直接说结论/);
  h.sent[0].finish('一');
  await tick();
  assert.equal(h.sent[1].effort, 'high');
  assert.doesNotMatch(h.sent[1].guidance, /即时回复/);
  h.sent[1].finish('二');
  h.chat('后台整理资料');
  await tick();
  assert.equal(h.sent[2].effort, 'off');
  assert.equal(h.sent[2].guidance, undefined);
});

test('a voice utterance keeps its original effort through asynchronous transcription with chat closed', async t => {
  const h = harness(t);
  Object.defineProperty(h.host, 'overlay', { value: {
    startCapture: () => true, stopAudio() {}, stopWake() {}, cancelCapture() {}, send() {},
  } });
  const asr = Promise.withResolvers();
  let warmed = 0;
  h.host.speechToTextAdapter = () => ({ transcribe: () => asr.promise, warmup() { warmed++; } });
  h.host.emit('overlay-event', { type: 'chat-enabled', enabled: false });
  h.select('off');
  h.host.emit('overlay-action', 'start-listening');
  assert.equal(warmed, 1);
  const wav = encodeWav16MonoPcm16(Float32Array.of(.1, -.1), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64') });
  assert.equal(h.host.state, 'recognizing');
  h.select('low');
  asr.resolve('语音测试');
  await tick();
  assert.equal(h.sent[0]?.effort, 'off');
  assert.match(h.sent[0].guidance, /即时回复/);
});

test('dismissal during model lookup neither submits nor cancels a different turn', async t => {
  const h = harness(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  h.llm.resolveModelInfo = () => { started.resolve(); return gate.promise; };
  h.select('low');
  h.chat('等等');
  await started.promise;
  h.chat('退下');
  gate.resolve({ reasoning: { efforts: [{ id: 'low' }] } });
  await tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.cancellations(), 0);
});
