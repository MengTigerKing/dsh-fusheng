import test from 'node:test';
import assert from 'node:assert/strict';
import { initNativeOverlay } from '../src/ui/native-runtime.js';

function render(t) {
  let receive;
  const ended = [], errors = [], empty = [], diagnostics = [];
  const api = {
    onMessage(fn) { receive = fn; return () => {}; },
    getState: async () => null,
    sendAudioEnded(id, stats) { ended.push(id); diagnostics.push(stats); },
    sendAudioError: error => errors.push(error),
    sendCaptureEmpty: reason => empty.push(reason),
    sendCaptureError: error => errors.push(error),
  };
  const overlay = initNativeOverlay({ api, applyState() {} });
  t.after(() => overlay.dispose());
  return { receive, ended, errors, empty, diagnostics };
}

function stubGlobal(t, name, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, name, old);
    else delete globalThis[name];
  });
}

test('finishing before mic permission resolves releases the late device and settles the capture exactly once', async t => {
  let provide, stopped = 0;
  const pending = new Promise(resolve => { provide = resolve; });
  stubGlobal(t, 'navigator', { mediaDevices: { getUserMedia: () => pending } });
  const h = render(t);
  h.receive({ type: 'capture-start' });
  h.receive({ type: 'capture-finish' });
  provide({ getTracks: () => [{ stop: () => { stopped++; } }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.empty, ['microphone-starting']);
  assert.equal(stopped, 1);
  assert.deepEqual(h.errors, []);
});

test('wake microphone reports permission denial separately from temporary device loss', async t => {
  const denied = new DOMException('denied', 'NotAllowedError');
  stubGlobal(t, 'navigator', { mediaDevices: { getUserMedia: async () => { throw denied; } } });
  const h = render(t);
  h.receive({ type: 'wake-start' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.errors.map(e => e.code), ['KWS_PERMISSION_DENIED']);
});

test('a lost or stopped wake track releases the graph even when resume is pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const tracks = [];
  let closed = 0;
  class Context {
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return this.createMediaStreamSource(); }
    createGain() { return { ...this.createMediaStreamSource(), gain: {} }; }
    async close() { closed++; }
    resume() { return new Promise(() => {}); }
  }
  stubGlobal(t, 'window', { AudioContext: Context });
  stubGlobal(t, 'navigator', { mediaDevices: { async getUserMedia() {
    const track = Object.assign(new EventTarget(), { stopped: 0, stop() { this.stopped++; } });
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  } } });
  const h = render(t);
  h.receive({ type: 'wake-start' });
  await new Promise(resolve => setImmediate(resolve));
  h.receive({ type: 'wake-stop' });
  assert.equal(tracks[0].stopped, 1);
  h.receive({ type: 'wake-start' });
  await new Promise(resolve => setImmediate(resolve));
  tracks[0].dispatchEvent(new Event('ended'));
  assert.deepEqual(h.errors, []);
  tracks[1].dispatchEvent(new Event('ended'));
  assert.deepEqual(h.errors.map(e => e.code), ['KWS_DEVICE_ENDED']);
  assert.equal(tracks[1].stopped, 1);
  assert.equal(closed, 2);
  h.receive({ type: 'capture-start' });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(8000);
  assert.equal(h.errors.at(-1).code, 'CAPTURE_DEVICE_LOST');
  assert.equal(tracks[2].stopped, 1);
  assert.equal(closed, 3);
});

test('PCM packets share a sample clock, carry split samples and only signal completion after playback', t => {
  const sources = [], ramps = [];
  let closed = 0;
  let clock = 0;
  class Context {
    get currentTime() { return clock; }
    createGain() {
      return {
        connect() {},
        gain: {
          setValueAtTime() {}, cancelScheduledValues() {},
          linearRampToValueAtTime(value, at) { ramps.push({ value, at }); },
        },
      };
    }
    createBuffer(_, size) {
      const channel = new Float32Array(size);
      return { getChannelData: () => channel };
    }
    createBufferSource() {
      const source = { start(at) { this.at = at; }, connect() {}, stop() {} };
      sources.push(source);
      return source;
    }
    async resume() {}
    async close() { closed++; }
  }
  stubGlobal(t, 'window', { AudioContext: Context });
  const h = render(t);
  const chunk = (streamId, bytes) => h.receive({
    type: 'audio-chunk', streamId, sampleRate: 24000, bytesBase64: Buffer.from(bytes).toString('base64'),
  });
  chunk('a', [0, 64, 0]);
  chunk('a', [128, 0, 32]);
  assert.equal(sources.length, 2);
  assert.equal(sources[1].at, sources[0].at + 1 / 24000);
  assert.deepEqual([...sources[1].buffer.getChannelData(0)], [-1, 0.25]);
  assert.equal(ramps.at(-1).value, 0);
  h.receive({ type: 'audio-end', streamId: 'a' });
  sources[0].onended();
  assert.deepEqual(h.ended, []);
  sources[1].onended();
  h.receive({ type: 'audio-end', streamId: 'a' });
  assert.deepEqual(h.ended, ['a']);
  assert.equal(closed, 1);
  chunk('b', [0]);
  h.receive({ type: 'audio-end', streamId: 'b' });
  assert.deepEqual(h.errors.map(e => [e.streamId, e.code]), [['b', 'EMPTY_AUDIO']]);
  assert.equal(closed, 2);
  assert.deepEqual(h.diagnostics, [{ gaps: 0, maxGapMs: 0 }]);

  // Simulate 120 ms of PCM followed by jitter, then a real underrun.
  const packet = Buffer.alloc(5760);
  chunk('c', packet);
  clock = 0.2;
  chunk('c', packet);
  assert.equal(sources[3].at, sources[2].at + 0.12);
  clock = 0.44;
  chunk('c', packet);
  assert.ok(sources[4].at > clock);
  h.receive({ type: 'audio-end', streamId: 'c' });
  for (const source of sources.slice(2)) source.onended();
  assert.deepEqual(h.ended, ['a', 'c']);
  assert.deepEqual(h.diagnostics.at(-1), { gaps: 1, maxGapMs: 125 });
});
