import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Zonos3Adapter } from '../src/adapters/text-to-speech-zonos3.js';
import { ZONOS_VOICES } from '../src/shared/zonos-voices.js';
import { encodeWav16MonoPcm16 } from '../src/ui/audio-codec.js';

const origin = 'http://127.0.0.1:9884';
const needsSox = { skip: spawnSync('sox', ['--version'], { windowsHide: true }).status !== 0 && 'requires SoX' };
const models = (mode = 'streaming') => Response.json({ data: [{ id: 'zonos3', family: 'zonos3', mode }] });
const wav = (...samples) => Buffer.from(encodeWav16MonoPcm16(samples, 44100));
const audio = samples => Buffer.from(encodeWav16MonoPcm16(samples, 44100)).toString('base64');
const event = (...samples) => 'data: ' + JSON.stringify({ type: 'task.stream.event', event: { audio: audio(samples) } }) + '\r\n\r\n';
const finish = (...samples) => 'data: ' + JSON.stringify({ type: 'task.stream.done', result: { audio: audio(samples) } }) + '\n\ndata: [DONE]\n\n';
const collect = async stream => Buffer.concat(await Array.fromAsync(stream));

function embedding() {
  const b = Buffer.alloc(128 + 192 * 4);
  b.write('\x93NUMPY\x01\x00', 0, 'latin1');
  b.writeUInt16LE(118, 8);
  b.write("{'descr': '<f4', 'fortran_order': False, 'shape': (192,), }".padEnd(117) + '\n', 10);
  b.writeFloatLE(.25, 128);
  return b;
}

function presetDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonos3-presets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const id of ZONOS_VOICES) fs.writeFileSync(path.join(dir, id + '.npy'), embedding());
  return dir;
}

test('ZONOS3 streams unchanged PCM through SoX at 1x without replaying the final WAV', needsSox, async t => {
  const directory = presetDirectory(t);
  const body = new TransformStream();
  const writer = body.writable.getWriter();
  const adapter = new Zonos3Adapter({ directory, request: async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url === origin + '/v1/models') return models();
    assert.equal(url, origin + '/v1/tasks/stream');
    const request = JSON.parse(init.body);
    assert.equal(request.stream_format, 'sse');
    assert.equal(request.request.text, '测试');
    assert.equal('voice_ref' in request.request, false);
    assert.equal(request.request.options.speaker_embedding_file, path.join(directory, 'longbaixiuyun.npy'));
    assert.equal(request.request.options.speaking_rate_bps, 15);
    return new Response(body.readable);
  } });
  const stream = adapter.synthesize('测试', { speed: 1, signal: AbortSignal.timeout(5000) });
  const pending = stream.next();
  // Fill the real SoX pipe without sending the completion marker.
  const first = Array(11025).fill(.5);
  const second = Array(11025).fill(-.125);
  const line = event(...first);
  await writer.write(Buffer.from(line.slice(0, 21)));
  await writer.write(Buffer.from(line.slice(21)));
  await writer.write(Buffer.from(event(...second)));
  const head = await pending;
  assert(!head.done && head.value.length > 0);
  const rest = collect(stream);
  await writer.write(Buffer.from(finish(...first, ...second)));
  assert(Buffer.concat([head.value, await rest]).equals(wav(...first, ...second).subarray(44)));
});

test('ZONOS3 gives the short dismissal both syllables and keeps normal reply settings separate', needsSox, async t => {
  const requests = [];
  const syllable = Array(11025).fill(.25);
  const end = Array(11025).fill(-.25);
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models();
    requests.push(JSON.parse(init.body).request);
    return new Response(event(...syllable) + event(...end) + finish(...syllable, ...end));
  } });
  t.after(() => adapter.dispose());
  const original = wav(...syllable, ...end).subarray(44);
  const farewell = await collect(adapter.synthesize('再见', { cue: 'dismiss', speed: 1 }));
  assert.deepEqual(farewell, original);
  const faster = await collect(adapter.synthesize('再见', { cue: 'dismiss', speed: 1.5 }));
  assert(Math.abs(faster.length - original.length / 1.5) < 8);
  assert(faster.readInt16LE(faster.length - 256) < 0);
  await collect(adapter.synthesize('再见'));
  const [normal, fast, reply] = requests;
  assert.equal(normal.text, '再见。');
  assert.equal(normal.options.speaking_rate_bps, 9);
  assert(Number.isInteger(normal.seed));
  assert.deepEqual(fast, normal);
  assert.equal(reply.text, '再见');
  assert.equal(reply.options.speaking_rate_bps, 15);
  assert.equal(reply.seed, undefined);
});

test('ZONOS3 preserves the wake tail without applying the farewell preset or changing normal speech', needsSox, async t => {
  const requests = [];
  const packet = Array(11025).fill(.25);
  const tail = Array(8085).fill(-.25);
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models();
    requests.push(JSON.parse(init.body).request);
    return new Response(event(...packet).repeat(3) + event(...tail) + finish(...packet, ...packet, ...packet, ...tail));
  } });
  t.after(() => adapter.dispose());
  adapter.voice = 'dec24_4';
  const wake = await collect(adapter.synthesize('我在呢', { cue: 'wake', speed: 1 }));
  assert.deepEqual(wake, wav(...packet, ...packet, ...packet, ...tail).subarray(44));
  const fast = await collect(adapter.synthesize('我在呢', { cue: 'wake', speed: 1.2 }));
  assert(Math.abs(fast.length - wake.length / 1.2) < 8);
  assert(fast.readInt16LE(fast.length - 256) < 0);
  await collect(adapter.synthesize('再见', { cue: 'dismiss' }));
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].text, '我在呢。');
  assert.notEqual(requests[0].seed, requests[2].seed);
  assert.equal(requests[0].options.speaker_embedding_file, requests[2].options.speaker_embedding_file);
  assert.equal(requests[0].options.speaking_rate_bps, 10);
});

test('ZONOS3 never plays unprocessed audio when SoX is missing, even at 1x', async t => {
  const directory = presetDirectory(t);
  const { spawn } = childProcess;
  const sox = t.mock.method(childProcess, 'spawn', (_file, args, options) =>
    spawn(path.join(directory, 'missing-sox'), args, options));
  syncBuiltinESMExports();
  t.after(() => {
    sox.mock.restore();
    syncBuiltinESMExports();
  });
  const adapter = new Zonos3Adapter({ directory, request: async url =>
    url.endsWith('/models') ? models() : new Response(event(.5) + finish(.5)) });
  for (const speed of [1, 1.5]) {
    await assert.rejects(adapter.synthesize('测试', { speed }).next(), { code: 'ZONOS3_TEMPO' });
    assert.equal(sox.mock.calls.at(-1).arguments[0], 'sox');
  }
});

test('ZONOS3 offline requests use the selected registered preset', needsSox, async t => {
  const directory = presetDirectory(t);
  const requests = [];
  const adapter = new Zonos3Adapter({ directory, request: async (url, init) => {
    if (url === origin + '/v1/models') return models('offline');
    assert.equal(url, origin + '/v1/audio/speech');
    const body = JSON.parse(init.body);
    assert.equal('voice_ref' in body, false);
    requests.push(body.options.speaker_embedding_file);
    return new Response(wav(.25));
  } });
  for (const id of ZONOS_VOICES) {
    adapter.voice = id;
    assert.deepEqual(await collect(adapter.synthesize('你好')), wav(.25).subarray(44));
    assert.equal(requests.at(-1), path.join(directory, id + '.npy'));
  }
  assert.equal(requests.length, ZONOS_VOICES.length);
});

test('a standalone service can select bundled presets missing from its old voice folder', needsSox, async t => {
  const directory = presetDirectory(t);
  const requested = [];
  const adapter = new Zonos3Adapter({ directory, request: async (url, init) => {
    if (url.endsWith('/models')) return models('offline');
    requested.push(JSON.parse(init.body).options.speaker_embedding_file);
    return new Response(wav(.2, .2));
  } });
  t.after(() => adapter.dispose());
  for (const id of ZONOS_VOICES) fs.unlinkSync(path.join(directory, id + '.npy'));
  for (const id of ZONOS_VOICES) {
    adapter.voice = id;
    assert.equal((await adapter.check()).available, true);
    await collect(adapter.synthesize('你好'));
    assert.equal(requested.at(-1), path.resolve(import.meta.dirname, '../src/voice/zonos3/voices', id + '.npy'));
  }
});

test('unregistered ZONOS3 voices never trigger unconditioned speech', async t => {
  const directory = presetDirectory(t);
  const adapter = new Zonos3Adapter({ directory, request: () => assert.fail('unexpected request') });
  fs.writeFileSync(path.join(directory, 'custom.npy'), embedding());
  for (const id of ['', 'custom', '../voice']) {
    adapter.voice = id;
    assert.equal((await adapter.check()).code, 'ZONOS3_VOICE');
    await assert.rejects(collect(adapter.synthesize('你好')), { code: 'ZONOS3_VOICE' });
  }
});

test('invalid speaker vectors never reach the synthesis service', async t => {
  const directory = presetDirectory(t);
  const adapter = new Zonos3Adapter({ directory, request: () => assert.fail('unexpected request') });
  const file = path.join(directory, adapter.voice + '.npy');
  const invalid = embedding();
  invalid.writeFloatLE(NaN, 128);
  for (const contents of [Buffer.alloc(896), embedding().subarray(0, 895), embedding().fill(0, 128), invalid]) {
    fs.writeFileSync(file, contents);
    assert.equal(adapter.status().code, 'ZONOS3_VOICE');
    await assert.rejects(collect(adapter.synthesize('你好')), { code: 'ZONOS3_VOICE' });
  }
});

test('a damaged portable package cannot run a binary or fall back to the legacy service', async t => {
  const directory = presetDirectory(t);
  const pkg = path.join(directory, 'portable');
  fs.mkdirSync(path.join(pkg, 'voices'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'voices', ZONOS_VOICES[0] + '.npy'), embedding());
  fs.writeFileSync(path.join(pkg, 'manifest.json'), '{}');
  let count = 0;
  const adapter = new Zonos3Adapter({ directory, request: () => { count++; return models(); } });
  assert.equal((await adapter.check()).code, 'ZONOS3_PACKAGE');
  await assert.rejects(collect(adapter.synthesize('你好', { speed: 1.5 })), { code: 'ZONOS3_PACKAGE' });
  assert.equal(count, 0);
  adapter.dispose();
});

test('ZONOS3 rejects partial streams and wrong PCM formats', needsSox, async t => {
  const directory = presetDirectory(t);
  for (const response of [new Response(event(.25)), new Response('data: [DONE]\n\n'),
    new Response(finish(.25).replace(audio([.25]), 'YWJj'))]) {
    const adapter = new Zonos3Adapter({ directory, request: async url => url.endsWith('/models') ? models() : response });
    await assert.rejects(collect(adapter.synthesize('测试')), { code: 'ZONOS3_FAILED' });
  }
});

test('ZONOS3 rejects unavailable services', async t => {
  const directory = presetDirectory(t);
  const failed = new Zonos3Adapter({ directory, request: async url =>
    url.endsWith('/models') ? models() : new Response(null, { status: 500 }) });
  await assert.rejects(collect(failed.synthesize('测试')), { code: 'ZONOS3_FAILED' });
  const offline = new Zonos3Adapter({ directory, request: async url => {
    assert.equal(url, origin + '/v1/models');
    return Response.json({ data: [] });
  } });
  assert.equal((await offline.check()).code, 'ZONOS3_OFFLINE');
  await assert.rejects(collect(offline.synthesize('测试')), { code: 'ZONOS3_OFFLINE' });
});

test('ZONOS3 keeps a short reply together and breaks longer replies at sentence boundaries', needsSox, async t => {
  const submitted = [];
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models('offline');
    submitted.push(JSON.parse(init.body).input);
    return new Response(wav(.25));
  } });
  const short = '甲'.repeat(81) + '。' + '乙'.repeat(81) + '。';
  assert.deepEqual(await collect(adapter.synthesize(short)), wav(.25).subarray(44));
  assert.deepEqual(submitted, [short]);
  submitted.length = 0;
  const long = ('甲'.repeat(114) + '。' + '乙'.repeat(115) + '！').repeat(2);
  const captions = [];
  await collect(adapter.synthesize(long, { onSegment: part => captions.push(part) }));
  assert.deepEqual(captions, submitted);
  assert.equal(submitted.join(''), long);
  assert(submitted.length > 1);
  assert(submitted.every(part => /[。！]$/u.test(part) && [...part].length <= 180));
});

test('ZONOS3 matches active levels and fades only sentence joins regardless of packet sizes', needsSox, async t => {
  const directory = presetDirectory(t);
  const text = '语音测试'.repeat(30) + '。';
  const first = Array(22050).fill(.25);
  const second = Array(22050).fill(-.125, 0, 11025).fill(0, 11025);
  const render = async (part, split) => {
    const segments = [first, part];
    const adapter = new Zonos3Adapter({ directory, request: async url => {
      if (url.endsWith('/models')) return models();
      const samples = segments.shift();
      return new Response(event(...samples.slice(0, split)) + event(...samples.slice(split)) + finish(...samples));
    } });
    return collect(adapter.synthesize(text.repeat(2)));
  };
  const out = await render(second, 7351);
  assert.equal(out.length, (first.length + second.length) * 2);
  assert(out.equals(await render(second, 11025)));
  const join = first.length * 2;
  const level = out.readInt16LE(join - 4096);
  assert(level > 7000);
  assert(Math.abs(20 * Math.log10(-out.readInt16LE(join + 4096) / level)) < 2);
  assert(Math.abs(out.readInt16LE(join - 2)) < level / 10);
  assert(Math.abs(out.readInt16LE(join)) < level / 10);
  assert(out.subarray(join + 11025 * 2).every(byte => byte === 0));
  const quiet = await render(Array(22050).fill(.0002), 7351);
  assert.equal(quiet.readInt16LE(join + 4096), wav(.0002).readInt16LE(44));
  const withPeak = Array(22050).fill(.1);
  withPeak[2048] = -.95;
  const limited = await render(withPeak, 7351);
  const peak = limited.readInt16LE(join + 4096);
  assert(peak < -30000 && peak > -32768);
});

test('ZONOS3 starts a long reply before the first segment ends and can cancel during level matching', needsSox, async t => {
  const abort = new AbortController();
  const requests = [];
  const samples = Array(11025).fill(.25);
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models();
    requests.push(JSON.parse(init.body).request);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(event(...samples) + event(...samples)));
        if (requests.length === 1) {
          setImmediate(() => controller.enqueue(Buffer.from(finish(...samples))));
        } else {
          init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
          setImmediate(() => abort.abort());
        }
      },
    }));
  } });
  const stream = adapter.synthesize(('甲'.repeat(119) + '。').repeat(3), { signal: abort.signal });
  assert((await stream.next()).value.length > 0);
  assert.equal(requests.length, 1);
  await assert.rejects(collect(stream), { name: 'AbortError' });
  assert.equal(requests.length, 2);
  assert(Number.isInteger(requests[0].seed));
  assert.equal(requests[0].seed, requests[1].seed);
});

test('ZONOS3 interruption stops queued text and cancels the local synthesis request', needsSox, async t => {
  const abort = new AbortController();
  const submitted = [];
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models();
    submitted.push(init);
    return new Response(event(.5) + event(.25) + finish(.5, .25));
  } });
  const stream = adapter.synthesize('一句很长的回复。'.repeat(80), { signal: abort.signal });
  await stream.next();
  abort.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].signal.aborted, true);
});

test('ZONOS3 speed changes retain the last audio packet and the same model conditioning', needsSox, async t => {
  const calls = [];
  const quiet = Array(11025).fill(0);
  const end = Array(11025).fill(.25);
  const packets = event(...quiet).repeat(3) + event(...end) + finish(...quiet, ...quiet, ...quiet, ...end);
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models();
    calls.push(JSON.parse(init.body).request.options);
    return new Response(packets);
  } });
  for (const speed of [1, 1.5, 2, .5]) {
    const chunks = await Array.fromAsync(adapter.synthesize('你好，今天想聊点什么？', { speed }));
    assert(chunks.every(c => c.length <= 32768 && c.length % 2 === 0));
    const out = Buffer.concat(chunks);
    assert.deepEqual(calls.at(-1), calls[0]);
    assert.equal(out.length, 88200 / speed);
    assert(out.subarray(0, out.length / 2).every(byte => byte === 0));
    assert(out.readInt16LE(Math.floor(out.length * .45) * 2) > 7000);
  }
});

test('ZONOS3 can interrupt a speed-adjusted stream before the final WAV', needsSox, async t => {
  const abort = new AbortController();
  let requestSignal;
  const adapter = new Zonos3Adapter({ directory: presetDirectory(t), request: async (url, init) => {
    if (url.endsWith('/models')) return models();
    requestSignal = init.signal;
    const packet = event(...Array(11025).fill(.125));
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(packet.repeat(4))); },
    }));
  } });
  const stream = adapter.synthesize('测试', { speed: 1.5, signal: abort.signal });
  assert((await stream.next()).value.length > 0);
  abort.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  assert(requestSignal.aborted);
});
