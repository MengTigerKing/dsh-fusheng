import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';
import { VoiceAgentRuntime } from '../src/host/voice-agent-runtime.js';
import { encodeWav16MonoPcm16 } from '../src/ui/audio-codec.js';

function setup(t, cold = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'voice-archive-'));
  const stateFile = path.join(dir, 'state.json');
  if (cold) writeFileSync(stateFile, JSON.stringify({ version: 1, sessionId: 'old' }));
  const ctx = new EventEmitter();
  const agents = new Map(), sent = [], titles = [], events = [], restored = [];
  const workspace = { id: 'ws', sessionIds: [], attachSession(id) { this.sessionIds.push(id); } };
  const registry = { create: async () => workspace, archivedSessionIds: cold ? ['old'] : [] };
  let counter = 0;
  const controller = {
    async create(location) {
      assert.deepEqual(location, { workspaceId: 'ws' });
      const session = { id: 'main-' + ++counter };
      const emit = (type, data) => ctx.emit('session/event', session, { type, data: { turn: 1, ...data } });
      agents.set(session.id, {
        session, followup(message) {
          assert.equal(session.preset, 'danger-full-access');
          assert.ok(!registry.archivedSessionIds.includes(session.id));
          sent.push({ id: session.id, text: message.content[0].text, finish(text) {
            emit('assistant/message', { message: { content: [{ type: 'text', text }] } });
            emit('turn/end', { reason: { kind: 'completed' } });
          } });
          emit('turn/start', {});
          emit('user/message', { message });
        },
      });
      return { sessionId: session.id };
    },
    async rename(req) { titles.push(req); },
    async resolveAgent(id) { restored.push(id); return { agent: agents.get(id) }; },
  };
  ctx.get = name => ({
    agents, sessionController: controller, workspaceRegistry: registry,
    permissionPresets: { current: s => s.preset, set: (s, p) => { s.preset = p; } },
  })[name];
  const host = new VoiceAgentHost(ctx, { config: {
    wake: { enabled: false }, tts: { enabled: false },
    agent: { stateFile, workspaceDirectory: path.join(dir, 'work') },
  } });
  Object.defineProperty(host, 'overlay', { value: {
    startCapture: () => true, send(m) { events.push(m); }, stopWake() {}, cancelCapture() {}, stopAudio() {},
  } });
  const off = host.machine.subscribe(c => host.emit('state-change', c));
  const runtime = new VoiceAgentRuntime({ host, ctx }).attach();
  t.after(() => { off(); runtime.dispose(); host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  return {
    host, ctx, runtime, agents, controller, registry, restored, titles, events, sent,
    id: () => JSON.parse(readFileSync(stateFile, 'utf8')).sessionId,
    chat: text => host.emit('overlay-event', { type: 'chat-submit', text }),
    archive(id) {
      registry.archivedSessionIds.push(id);
      ctx.emit('workspace/session-archived', { sessionId: id });
    },
  };
}

test('DSH archive creates one empty main session immediately, ignoring other sessions and late events', async t => {
  const h = setup(t);
  h.chat('第一句');
  await tick();
  h.sent[0].finish('第一条回复');
  h.chat('后台整理资料');
  await tick();
  h.archive(h.sent[1].id);
  await tick();
  assert.equal(h.id(), 'main-1');
  h.archive('main-1');
  h.archive('main-1');
  await tick();
  assert.equal(h.id(), 'main-3');
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.titles.at(-1), { sessionId: 'main-3', title: 'DSH 语音助手' });
  assert.ok(h.registry.archivedSessionIds.includes('main-1'));
  h.chat('继续问');
  await tick();
  assert.equal(h.sent[2].id, 'main-3');
  h.sent[0].finish('迟到的回复');
  assert.equal(h.host.state, 'thinking');
  h.sent[2].finish('正常回复');
  assert.equal(h.host.state, 'idle');
  h.runtime.dispose();
  assert.equal(h.ctx.listenerCount('workspace/session-archived'), 0);
});

test('overlay readiness replaces an archived selection even without chat or a new command', async t => {
  const h = setup(t, true);
  assert.equal(h.id(), 'old');
  h.host.emit('overlay-ready');
  h.host.emit('overlay-ready');
  await tick();
  assert.equal(h.id(), 'main-1');
  assert.equal(h.titles.length, 1);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.restored, []);
});

test('archive during restoration discards the stale agent before attaching it or sending', async t => {
  const h = setup(t);
  h.chat('开始');
  await tick();
  h.sent[0].finish('好');
  const stale = h.agents.get(h.id());
  h.agents.delete(h.id());
  const gate = Promise.withResolvers();
  h.controller.resolveAgent = () => gate.promise;
  h.chat('继续');
  await tick();
  h.archive('main-1');
  gate.resolve({ agent: stale });
  await tick();
  assert.equal(h.id(), 'main-2');
  assert.deepEqual(h.sent.map(m => [m.id, m.text]), [['main-1', '开始'], ['main-2', '继续']]);
  assert.equal(h.titles.length, 2);
});

test('missed event during an active turn releases the queue on the next typed input', async t => {
  const h = setup(t);
  h.chat('处理中');
  await tick();
  h.registry.archivedSessionIds.push(h.id());
  h.chat('下一条');
  await tick();
  assert.deepEqual(h.sent.map(m => [m.id, m.text]), [['main-1', '处理中'], ['main-2', '下一条']]);
  h.sent[1].finish('完毕');
  assert.equal(h.host.state, 'idle');
});

test('an archive while the plugin is offline is detected before history, even with concurrent input', async t => {
  const h = setup(t, true);
  h.host.emit('overlay-event', { type: 'chat-history' });
  h.chat('你好');
  await tick();
  assert.deepEqual(h.restored, []);
  assert.equal(h.titles.length, 1);
  assert.equal(h.sent[0].id, h.id());
});

test('an interrupted DSH turn may have no turn/end, and must not be replayed', async t => {
  const h = setup(t);
  h.chat('执行一次');
  await tick();
  h.chat('第二句');
  h.archive(h.id());
  await tick();
  assert.deepEqual(h.sent.map(m => [m.id, m.text]), [['main-1', '执行一次'], ['main-2', '第二句']]);
  h.sent[1].finish('完成');
  assert.equal(h.host.state, 'idle');
});

test('a missed archive event is caught before reuse, including a cached agent', async t => {
  const h = setup(t);
  h.chat('第一句');
  await tick();
  h.sent[0].finish('好');
  h.registry.archivedSessionIds.push(h.id());
  h.chat('第二句');
  await tick();
  assert.equal(h.sent[1]?.id, 'main-2');
  assert.equal(h.id(), 'main-2');
});

test('archive during voice execution releases the foreground and keeps listening', async t => {
  const h = setup(t);
  h.host.speechToTextAdapter = () => ({ transcribe: async () => '查询进度' });
  h.host.emit('overlay-action', 'start-listening');
  const wav = encodeWav16MonoPcm16(Float32Array.of(.2, -.2), 16000);
  h.host.emit('overlay-event', { type: 'utterance', audioBase64: Buffer.from(wav).toString('base64') });
  await tick();
  h.ctx.emit('session/event', { id: h.id() }, { type: 'tool/call', data: { turn: 1 } });
  assert.equal(h.host.state, 'executing');
  h.archive(h.id());
  await tick();
  assert.equal(h.host.state, 'listening');
  assert.equal(h.id(), 'main-2');
  assert.equal(h.sent.length, 1);
});

test('no archive write-queue deadlock, no duplicate creation, and recovery after transient creation failure', async t => {
  const h = setup(t);
  h.chat('第一句');
  await tick();
  h.sent[0].finish('好');
  const create = h.controller.create;
  h.controller.create = async () => { throw Error('temporarily unavailable'); };
  h.registry.archivedSessionIds.push(h.id());
  const [listener] = h.ctx.listeners('workspace/session-archived');
  assert.equal(listener({ sessionId: h.id() }), undefined);
  await tick();
  h.controller.create = create;
  h.chat('再次提问');
  await tick();
  assert.equal(h.sent[1].id, 'main-2');
  assert.equal(h.sent.length, 2);
});

test('archive during effort lookup sends an unsent message only to the replacement', async t => {
  const h = setup(t);
  h.chat('初次提问');
  await tick();
  h.sent[0].finish('好');
  const gate = Promise.withResolvers();
  const agent = h.agents.get(h.id());
  agent.model = { current: () => ({ provider: 'test', model: 'test' }), select() {} };
  agent.ctx = { llm: { resolveModelInfo: () => gate.promise } };
  h.host.emit('overlay-event', { type: 'reasoning-effort', effort: 'low' });
  h.chat('还未发出');
  await tick();
  assert.equal(h.sent.length, 1);
  h.archive(h.id());
  gate.resolve({});
  await tick();
  assert.deepEqual(h.sent.map(m => m.id), ['main-1', 'main-2']);
  assert.equal(h.sent[1].text, '还未发出');
});
