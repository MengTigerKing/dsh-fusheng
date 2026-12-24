import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZONOS_VOICES } from '../shared/zonos-voices.js';
import { AdapterError } from './errors.js';
import { speechSpeed } from './speech-speed.cjs';
import { ZonosRuntime } from './zonos-runtime.js';
import { ZONOS_DEVICES } from '../shared/zonos-device.js';
import { splitZonosText, ZonosSegmentMatcher } from './zonos-segments.js';

const origin = 'http://127.0.0.1:9884';
const sampleRate = 44100;
const failed = () => new AdapterError('ZONOS3_FAILED', '本地 ZONOS3 返回的音频不可用。');
const offline = () => new AdapterError('ZONOS3_OFFLINE', '未连接到本机 ZONOS3 服务。');
const noVoice = () => new AdapterError('ZONOS3_VOICE', '所选 ZONOS3 预设音色不可用。');
const tempoError = () => new AdapterError('ZONOS3_TEMPO', '本地 ZONOS3 音频处理失败，请检查 SoX。');

// audio.cpp exports a single little-endian float32 speaker vector per preset.
function validEmbedding(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size < 10 + 192 * 4 || info.size > 4096) return false;
  const data = readFileSync(file);
  if (data.toString('latin1', 0, 6) !== '\x93NUMPY' || ![1, 2, 3].includes(data[6])) return false;
  const start = data[6] === 1 ? 10 : 12;
  const offset = start + (start === 10 ? data.readUInt16LE(8) : data.readUInt32LE(8));
  if (offset + 192 * 4 !== data.length) return false;
  const header = data.toString('ascii', start, offset);
  if (!/['"]descr['"]\s*:\s*['"]<f4['"]/.test(header) ||
      !/['"]shape['"]\s*:\s*\(\s*(?:1\s*,\s*)?192\s*,?\s*\)/.test(header)) return false;
  let nonzero = false;
  for (let i = offset; i < data.length; i += 4) {
    const value = data.readFloatLE(i);
    if (!Number.isFinite(value)) return false;
    if (value !== 0) nonzero = true;
  }
  return nonzero;
}

// audio.cpp sends a separate 44.1 kHz mono PCM16 WAV for each event.
function pcm(wav) {
  if (wav.length <= 44 || wav.length % 2 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== sampleRate || wav.readUInt16LE(34) !== 16 ||
      wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44) throw failed();
  return wav.subarray(44);
}

async function* audioEvents(response, prebuffer) {
  let pending = '';
  let played = false;
  let first;
  // Each audio.cpp SSE data line is a complete JSON message. HTTP chunks can split it anywhere.
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    if (pending.length > 24 * 1024 * 1024) throw failed();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') throw failed(); // Missing task.stream.done
      const { type, event, result } = JSON.parse(data);
      if (type === 'task.stream.done') {
        if (first) yield first;
        // result.audio repeats all the chunks. Only play it if there were none.
        if (!played) yield pcm(Buffer.from(result.audio, 'base64'));
        return;
      }
      if (type !== 'task.stream.event' || event?.error) throw failed();
      if (event.audio) {
        const chunk = pcm(Buffer.from(event.audio, 'base64'));
        // A new voice can take longer to produce its second packet than the
        // first packet lasts. Start those streams with two packets queued.
        if (!played && prebuffer) first = chunk;
        else {
          if (first) yield first;
          first = undefined;
          yield chunk;
        }
        played = true;
      }
    }
  }
  throw failed();
}

// Keep the tempo filter alive across SSE packets. Closing stdin flushes its last
// overlap window, so drain stdout before signaling the end of this utterance.
async function* changeTempo(parts, factor, signal, executable, bufferBytes = 4096) {
  const format = ['-t', 'raw', '-r', String(sampleRate), '-c', '1', '-b', '16', '-e', 'signed', '-L', '-'];
  const child = spawn(executable, ['-q', '-D', '--buffer', String(bufferBytes), ...format, ...format, 'tempo', '-s', String(factor)], {
    windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  let sourceError;
  const input = pipeline(Readable.from(parts, { objectMode: false }), child.stdin, { signal }).catch(error => {
    sourceError = error;
    child.kill();
  });
  let total = 0;
  let extra;
  try {
    for await (const chunk of child.stdout) {
      signal.throwIfAborted();
      // A pipe read may split an individual PCM16 sample.
      const bytes = extra ? Buffer.concat([extra, chunk]) : chunk;
      const size = bytes.length - bytes.length % 2;
      extra = size === bytes.length ? undefined : bytes.subarray(size);
      total += size;
      if (size) yield bytes.subarray(0, size);
    }
    if (!await exited) {
      if (sourceError instanceof AdapterError) throw sourceError;
      throw tempoError();
    }
    await input;
    if (sourceError) throw sourceError;
    if (!total || extra) throw tempoError();
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

export class Zonos3Adapter {
  voice = ZONOS_VOICES[0];
  #fetch;
  #directory;
  #runtime;
  #lastVoice;
  #externalReady = false;
  #lifetime = new AbortController();

  constructor({ directory, request = globalThis.fetch }) {
    this.#fetch = request;
    this.#directory = directory;
    this.#runtime = new ZonosRuntime(directory);
  }

  get device() { return this.#runtime.device; }

  set device(value) {
    if (!ZONOS_DEVICES.includes(value)) throw new TypeError('Unknown ZONOS3 device');
    if (value !== this.device) this.release(value);
  }

  release(device = this.device) {
    this.#runtime.dispose();
    this.#runtime = new ZonosRuntime(this.#directory, device);
    this.#lastVoice = undefined;
    this.#externalReady = false;
  }

  #embeddingFile() {
    if (!ZONOS_VOICES.includes(this.voice)) throw noVoice();
    // Old portable installs can have a smaller preset library. Use the
    // plugin presets for both managed layouts and keep standalone overrides.
    const filename = this.voice + '.npy';
    const standalone = path.join(this.#directory, filename);
    const file = !this.#runtime.installed && existsSync(standalone)
      ? standalone : path.join(this.#runtime.voices, filename);
    try {
      if (validEmbedding(file)) return file;
    } catch { /* No random voice fallback when a preset is missing. */ }
    throw noVoice();
  }

  status() {
    if (!this.#externalReady && !this.#runtime.installed && ZONOS_VOICES.includes(this.voice)
      && !ZONOS_VOICES.some(id => existsSync(path.join(this.#directory, id + '.npy')))) {
      return { available: false, sampleRate, code: 'ZONOS3_MODEL' };
    }
    try { this.#embeddingFile(); }
    catch { return { available: false, sampleRate, code: 'ZONOS3_VOICE' }; }
    return { available: !this.#lifetime.signal.aborted, sampleRate, providerId: 'zonos3', location: 'host-local' };
  }

  async #model(signal) {
    const runtime = this.#runtime;
    const managed = runtime.installed;
    if (!managed && runtime.device !== 'auto') {
      throw new AdapterError('ZONOS3_EXTERNAL', '请先下载本地模型，再切换推理设备。');
    }
    const { url, activeDevice } = managed ? await runtime.start() : { url: origin };
    signal.throwIfAborted();
    const res = await this.#fetch(url + '/v1/models', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]), redirect: 'error',
    });
    if (!res.ok) throw offline();
    const model = (await res.json()).data?.find(m => m.id === 'zonos3' && m.family === 'zonos3');
    if (!model) throw offline();
    return { mode: model.mode, url, sox: managed ? runtime.sox : 'sox', managed, activeDevice };
  }

  async check() {
    const status = this.status();
    // A standalone server can use the plugin's presets even in a fresh
    // data directory. Probe it in auto mode before prompting for a download.
    const probe = status.code === 'ZONOS3_MODEL' && this.device === 'auto';
    if (!status.available && !probe) return status;
    try {
      const { activeDevice, managed } = await this.#model(this.#lifetime.signal);
      this.#externalReady = !managed;
      return { ...this.status(), activeDevice, managed };
    } catch (error) {
      this.#externalReady = false;
      if (probe) return status;
      return { available: false, sampleRate, code: error instanceof AdapterError ? error.code : 'ZONOS3_OFFLINE' };
    }
  }

  async *synthesize(text, { signal, speed, cue, onSegment } = {}) {
    if (typeof text !== 'string' || !text.trim()) throw new AdapterError('INVALID_TEXT', '缺少朗读文字。');
    const active = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    active.throwIfAborted();
    const embeddingFile = this.#embeddingFile();
    let model;
    try {
      model = await this.#model(active);
    } catch (error) {
      active.throwIfAborted();
      if (error instanceof AdapterError) throw error;
      throw offline();
    }
    const streaming = model.mode === 'streaming';
    const endpoint = streaming ? '/v1/tasks/stream' : '/v1/audio/speech';
    const factor = speechSpeed(speed);
    const options = {
      // This is a generation condition. High values can omit entire words.
      speaking_rate_bps: 15,
      speaker_mode: 'embedding',
      speaker_embedding_file: embeddingFile,
    };
    const common = { language: 'zh', options };
    // Short prompts can end early without punctuation. Condition them
    // separately from regular replies, then apply the user's speed in SoX.
    const shortCue = cue === 'wake' || cue === 'dismiss';
    if (shortCue) {
      text += '。';
      options.speaking_rate_bps = cue === 'wake' ? 10 : 9;
      // The farewell seed for this preset can turn “呢” into “吗” on wake.
      common.seed = cue === 'dismiss' && this.voice === 'dec24_4' ? 42 : 1234;
      common.max_tokens = 48;
    }
    const segments = splitZonosText(text);
    const matcher = segments.length > 1 ? new ZonosSegmentMatcher(factor) : null;
    // Reuse the sampler's starting state for all requests in this reply.
    if (matcher) common.seed = Math.floor(Math.random() * 0x80000000);
    for (const [index, part] of segments.entries()) {
      active.throwIfAborted();
      if (!shortCue) onSegment?.(part);
      const timeout = AbortSignal.timeout(90000);
      const cancel = new AbortController();
      const requestSignal = AbortSignal.any([active, timeout, cancel.signal]);
      try {
        const body = streaming
          ? { model: 'zonos3', request: { ...common, text: part }, stream_format: 'sse' }
          : { model: 'zonos3', ...common, input: part, response_format: 'wav' };
        const response = await this.#fetch(model.url + endpoint, {
          method: 'POST', redirect: 'error', signal: requestSignal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!response.ok) throw failed();
        const parts = streaming ? audioEvents(response, embeddingFile !== this.#lastVoice)
          : [pcm(Buffer.from(await response.arrayBuffer()))];
        // Each 48-frame cue fits in one SoX input buffer. On Windows
        // this lets SoX read to EOF before its output pipe can fill.
        const output = changeTempo(parts, factor, requestSignal, model.sox, shortCue ? 524288 : 4096);
        const audio = matcher
          ? matcher.process(output, index === 0, index === segments.length - 1, requestSignal)
          : output;
        for await (const buffer of audio) {
          for (let i = 0; i < buffer.length; i += 32768) {
            requestSignal.throwIfAborted();
            yield buffer.subarray(i, i + 32768);
          }
        }
        this.#lastVoice = embeddingFile;
      } catch (error) {
        active.throwIfAborted();
        if (timeout.aborted) throw new AdapterError('ZONOS3_TIMEOUT', '本地 ZONOS3 合成超时。');
        if (error instanceof AdapterError) throw error;
        throw failed();
      } finally {
        cancel.abort();
      }
    }
  }

  dispose() {
    this.#lifetime.abort();
    this.#runtime.dispose();
  }
}
