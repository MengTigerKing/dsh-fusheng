import test from 'node:test';
import assert from 'node:assert/strict';
import { OfficialSpeechToTextAdapter } from '../src/adapters/speech-to-text-official.js';
import { AdapterError } from '../src/adapters/errors.js';

function fixture(overrides = {}) {
  const calls = { snapshot: 0, resolve: [], transcribe: [] };
  const provider = {
    id: 'sensevoice-local',
    name: 'local SenseVoice',
    location: 'host-local',
    preparation: { phase: 'ready' },
    ...overrides.provider,
  };
  const cloud = {
    id: 'deepseek-asr',
    name: 'cloud ASR',
    location: 'cloud',
    preparation: { phase: 'ready' },
  };
  const service = {
    snapshot() {
      calls.snapshot += 1;
      return { providers: overrides.providers ?? [cloud, provider], selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' } };
    },
    resolve(request) {
      calls.resolve.push(request);
      const resolvedProvider = overrides.resolvedProvider ?? provider;
      return { provider: { info: resolvedProvider }, audio: request.audio, language: request.language };
    },
    async transcribe(spec, signal) {
      calls.transcribe.push({ spec, signal });
      if (overrides.transcribe) return overrides.transcribe(spec, signal);
      return { text: '打开记事本', audioSeconds: 1.25, inferenceSeconds: 0.31 };
    },
  };
  const adapter = new OfficialSpeechToTextAdapter({
    service,
    providerId: 'sensevoice-local',
    language: 'zh',
  });
  return { adapter, provider, cloud, service, calls };
}

test('uses the explicitly named host-local provider and returns its final text', async () => {
  const { adapter, provider, calls } = fixture();
  const audio = Uint8Array.from([1, 2, 3, 4]);
  const controller = new AbortController();
  assert.deepEqual(adapter.status(), {
    available: true,
    providerId: 'sensevoice-local',
    location: 'host-local',
    phase: 'ready',
  });
  const text = await adapter.transcribe(audio, { signal: controller.signal });
  assert.equal(text, '打开记事本');
  assert.equal(calls.resolve.length, 1);
  assert.deepEqual(Object.keys(calls.resolve[0]).sort(), ['audio', 'language', 'providerId']);
  assert.equal(calls.resolve[0].audio, audio);
  assert.equal(calls.resolve[0].providerId, 'sensevoice-local');
  assert.equal(calls.resolve[0].language, 'zh');
  assert.notEqual(calls.resolve[0].providerId, 'auto');
  assert.equal(calls.transcribe.length, 1);
  assert.equal(calls.transcribe[0].spec.provider.info, provider);
  assert.equal(calls.transcribe[0].signal, controller.signal);
});

test('warmup only starts cached local SenseVoice and never submits audio or triggers a download', async () => {
  const { adapter, provider, service, calls } = fixture();
  const prepared = [];
  service.prepare = id => prepared.push(id);
  for (const phase of ['unprepared', 'failed', 'waking', 'ready', 'standby']) {
    provider.preparation.phase = phase;
    await adapter.warmup();
  }
  provider.location = 'cloud';
  await adapter.warmup();
  assert.deepEqual(prepared, ['sensevoice-local']);
  assert.equal(calls.transcribe.length, 0);
  assert.equal(calls.resolve.length, 0);
});

test('allows the recordable preparation phases documented by DSH', () => {
  for (const phase of ['ready', 'standby', 'waking']) {
    const { adapter, provider } = fixture();
    provider.preparation.phase = phase;
    assert.equal(adapter.status().available, true, phase);
  }
  for (const phase of ['unprepared', 'downloading', 'checking', 'loading', 'failed', 'unavailable', 'cancelled']) {
    const { adapter, provider } = fixture();
    provider.preparation.phase = phase;
    const status = adapter.status();
    assert.equal(status.available, false, phase);
    assert.equal(status.code, 'PROVIDER_NOT_READY', phase);
  }
});

test('missing local provider fails closed before resolve or transcribe', async () => {
  const { adapter, cloud, calls } = fixture({ providers: [] });
  adapter.service.snapshot = () => ({ providers: [cloud], selection: { providerId: 'deepseek-asr' } });
  assert.equal(adapter.status().code, 'PROVIDER_NOT_FOUND');
  await assert.rejects(
    adapter.transcribe(Uint8Array.of(1)),
    (error) => error instanceof AdapterError && error.code === 'PROVIDER_NOT_FOUND',
  );
  assert.equal(calls.resolve.length, 0);
  assert.equal(calls.transcribe.length, 0);
});

test('a cloud provider with the expected id is rejected before any audio is resolved', async () => {
  const { adapter, provider, calls } = fixture();
  provider.location = 'cloud';
  const status = adapter.status();
  assert.equal(status.available, false);
  assert.equal(status.code, 'PROVIDER_NOT_LOCAL');
  await assert.rejects(
    adapter.transcribe(Uint8Array.of(1)),
    (error) => error instanceof AdapterError && error.code === 'PROVIDER_NOT_LOCAL',
  );
  assert.equal(calls.resolve.length, 0);
  assert.equal(calls.transcribe.length, 0);
});

test('a registry answer changed to cloud after resolve is caught by the second check', async () => {
  const cloudInfo = { id: 'sensevoice-local', name: 'renamed cloud', location: 'cloud' };
  const { adapter, calls } = fixture({ resolvedProvider: cloudInfo });
  assert.equal(adapter.status().available, true);
  await assert.rejects(
    adapter.transcribe(Uint8Array.of(1)),
    (error) => error instanceof AdapterError && error.code === 'PROVIDER_NOT_LOCAL',
  );
  assert.equal(calls.resolve.length, 1);
  assert.equal(calls.transcribe.length, 0);
});

test('auto routing is refused at construction time', () => {
  const service = fixture().service;
  assert.throws(
    () => new OfficialSpeechToTextAdapter({ service, providerId: 'auto' }),
    (error) => error instanceof AdapterError && error.code === 'PROVIDER_NOT_ALLOWED',
  );
  assert.throws(() => new OfficialSpeechToTextAdapter(), (error) => error.code === 'INVALID_ADAPTER');
});

test('invalid audio and aborted calls never reach the provider', async () => {
  const { adapter, calls } = fixture();
  await assert.rejects(adapter.transcribe(new Uint8Array()), (error) => error.code === 'INVALID_AUDIO');
  await assert.rejects(adapter.transcribe('not bytes'), (error) => error.code === 'INVALID_AUDIO');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(adapter.transcribe(Uint8Array.of(1), { signal: controller.signal }), (error) => error.name === 'AbortError');
  assert.equal(calls.resolve.length, 0);
  assert.equal(calls.transcribe.length, 0);
});

test('provider failures are wrapped while caller cancellation is preserved', async () => {
  const boom = new Error('sensevoice worker exited');
  const failed = fixture({ transcribe: async () => { throw boom; } });
  await assert.rejects(
    failed.adapter.transcribe(Uint8Array.of(1)),
    (error) => error instanceof AdapterError && error.code === 'TRANSCRIPTION_FAILED' && error.cause === boom,
  );

  const abort = new DOMException('user canceled', 'AbortError');
  const canceled = fixture({ transcribe: async () => { throw abort; } });
  await assert.rejects(canceled.adapter.transcribe(Uint8Array.of(1)), (error) => error === abort);

  const malformed = fixture({ transcribe: async () => ({ text: 42 }) });
  await assert.rejects(malformed.adapter.transcribe(Uint8Array.of(1)), (error) => error.code === 'INVALID_TRANSCRIPT');
});

test('a custom abort reason is preserved (not reported as a provider failure)', async () => {
  let cancelReason;
  const controller = new AbortController();
  const f = fixture({
    transcribe: async () => {
      cancelReason = new Error('user pressed interrupt');
      controller.abort('interrupt');
      throw cancelReason;
    },
  });
  // The signal becomes aborted while the provider is awaiting, and the thrown
  // value is not a DOMException named AbortError. Cancellation still wins.
  await assert.rejects(
    f.adapter.transcribe(Uint8Array.of(1), { signal: controller.signal }),
    (error) => error === cancelReason,
  );
});
