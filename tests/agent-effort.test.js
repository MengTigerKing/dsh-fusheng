import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DshAgentBridge } from '../src/adapters/agent-bridge.js';
import { BackgroundTasks } from '../src/host/background-tasks.js';

const isCurrent = () => true;
const modelInfo = (...ids) => ({ reasoning: { efforts: ids.map(id => ({ id })) } });

function fixture(provider = 'deepseek-account', info = modelInfo('off', 'low', 'high', 'max')) {
  let selection = Object.freeze({ provider, model: 'test-model' });
  const events = [];
  const llm = { resolveModelInfo: async () => info };
  const agent = {
    status: 'idle',
    ctx: { get: name => name === 'llm' ? llm : undefined },
    model: {
      current: () => selection,
      select(value) { selection = Object.freeze(value); events.push(['select', value]); },
    },
    followup(message) { events.push(['followup', message]); },
    steer(message) { events.push(['steer', message]); },
  };
  const agents = new Map([['s', agent]]);
  const sessionController = { create() {}, selectModel() { assert.fail('changed the global DSH default'); } };
  const bridge = new DshAgentBridge({ agents, sessionController });
  return { agent, agents, events, bridge, llm };
}

test('native effort reaches the selected model before each user message, without changing the prompt', async () => {
  const { bridge, events, llm } = fixture();
  const expected = [];
  for (const effort of ['off', 'low', 'high', 'max']) {
    const messageId = await bridge.submit('s', '原文', {
      messageId: effort, reasoningEffort: effort,
      onSubmitting() { events.push(['submitting']); },
      onEffortFallback() { assert.fail('native effort should be used'); },
    });
    assert.equal(messageId, effort);
    expected.push(['select', { provider: 'deepseek-account', model: 'test-model', reasoningEffort: effort }],
      ['submitting'], ['followup', {
        id: effort, role: 'user', content: [{ type: 'text', text: '原文' }], source: { kind: 'user' },
      }]);
  }
  assert.deepEqual(events, expected);
  llm.resolveModelInfo = () => assert.fail('unexpected lookup');
  assert.equal(bridge.submit('s', 'legacy', { messageId: 'legacy' }), 'legacy');
  assert.throws(() => bridge.submit('s', 'bad', { reasoningEffort: 'ultra' }), { code: 'INVALID_INPUT' });
  assert.equal(events.length, expected.length + 1);
});

test('instant replies select low only when off is missing, without changing an active turn', async () => {
  const { agent, bridge, events } = fixture('custom', modelInfo('low', 'high'));
  const fallbacks = [];
  const options = { reasoningEffort: 'off', onEffortFallback: info => fallbacks.push(info) };
  await bridge.submit('s', '快问', options);
  assert.equal(agent.model.current().reasoningEffort, 'low');
  await bridge.submit('s', '正常回复', { reasoningEffort: 'high' });
  agent.status = 'running';
  await bridge.submit('s', '排队', options);
  assert.equal(agent.model.current().reasoningEffort, 'high');
  assert.deepEqual(fallbacks, [{ requested: 'off', effective: 'low' }, { requested: 'off', effective: 'high' }]);
  assert.equal(events.filter(([kind]) => kind === 'followup').length, 3);
});

test('a model without the requested level keeps its own default and reports the fallback', async () => {
  const { bridge, events } = fixture('custom', {
    reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' },
  });
  const fallbacks = [];
  await bridge.submit('s', 'one', { reasoningEffort: 'low', onEffortFallback: info => fallbacks.push(info) });
  assert.deepEqual(events.map(([type]) => type), ['followup']);
  assert.deepEqual(fallbacks, [{ requested: 'low', effective: 'high' }]);
});

test('disabled thinking, unavailable metadata and active turns preserve the existing selection', async () => {
  const { bridge, agent, events, llm } = fixture('deepseek-official', modelInfo('off'));
  const options = { reasoningEffort: 'max' };
  await bridge.submit('s', 'off', options);
  llm.resolveModelInfo = async () => { throw Error('unavailable'); };
  await bridge.submit('s', 'unknown', options);
  agent.status = 'running';
  llm.resolveModelInfo = async () => modelInfo('max');
  await bridge.submit('s', 'queued', options);
  await bridge.submit('s', 'amend', { ...options, delivery: 'steer' });
  assert.deepEqual(events.map(([type]) => type), ['followup', 'followup', 'followup', 'steer']);
});

test('cancellation and manual model changes during lookup prevent stale selections', async () => {
  const { bridge, agent, events, llm } = fixture();
  let current = true;
  const pending = Promise.withResolvers();
  llm.resolveModelInfo = () => pending.promise;
  const request = bridge.submit('s', 'cancel', {
    reasoningEffort: 'max', isCurrent: () => current,
    onSubmitting() { assert.fail('cancelled'); },
  });
  current = false;
  pending.resolve(modelInfo('max'));
  assert.equal(await request, undefined);
  assert.deepEqual(events, []);
  const another = bridge.submit('s', 'second', { reasoningEffort: 'max' });
  agent.model.select({ provider: 'other', model: 'manual' });
  await another;
  assert.deepEqual(agent.model.current(), { provider: 'other', model: 'manual' });
  assert.equal(events.at(-1)[0], 'followup');
});

function tasksFixture(t) {
  const { agent, agents, events, bridge, llm } = fixture();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-agent-effort-'));
  const tasks = new BackgroundTasks({
    host: { config: { agent: { stateFile: path.join(dir, 'state.json') } }, log: { write() {} }, agentBridge: () => bridge },
    ctx: { get: name => name === 'agents' ? agents : undefined },
    ensureAccess() {}, onReport() {},
  });
  t.after(() => { tasks.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const start = () => tasks.start({ sessionId: 's', text: '后台任务', isCurrent, reasoningEffort: 'max' });
  return { agent, events, tasks, llm, start };
}

test('background jobs select effort on start and resumption, keeping the active turn unchanged on steer', async t => {
  const { tasks, agent, events, start } = tasksFixture(t);
  await start();
  assert.equal(agent.model.current().reasoningEffort, 'max');
  tasks.observe('s', { type: 'user/message', data: { turn: 1, message: events.at(-1)[1] } });
  const amend = { kind: 'amend', number: 1, text: '追加' };
  await tasks.control(amend, isCurrent, 'low');
  assert.equal(agent.model.current().reasoningEffort, 'max');
  tasks.observe('s', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await tasks.control(amend, isCurrent, 'high');
  assert.equal(agent.model.current().reasoningEffort, 'high');
  assert.deepEqual(events.map(([type]) => type), ['select', 'followup', 'steer', 'select', 'followup']);
});

test('cancelling a background task during lookup stops it before it enters the inbox', async t => {
  const { tasks, llm, events, start } = tasksFixture(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  llm.resolveModelInfo = () => { started.resolve(); return pending.promise; };
  const request = start();
  await started.promise;
  pending.resolve(modelInfo('max'));
  const cancel = tasks.control({ kind: 'cancel', number: 1 }, isCurrent);
  assert.match(await cancel, /已取消/);
  assert.equal(await request, undefined);
  assert.deepEqual(events, []);
  assert.match(await tasks.control({ kind: 'status', number: 1 }, isCurrent), /已停止/);
});
