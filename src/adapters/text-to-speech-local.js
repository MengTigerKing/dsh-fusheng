import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { speechSpeed } from './speech-speed.cjs';
import { AdapterError } from './errors.js';

const SAMPLE_RATE = 22050;
const CHUNK_BYTES = 32 * 1024;

function matchaAssets(directory) {
  const zh = path.join(directory, 'matcha-icefall-zh-baker');
  const en = path.join(directory, 'matcha-icefall-en_US-ljspeech');
  const vocoder = path.join(directory, 'vocos-22khz-univ.onnx');
  const model = folder => ({
    acousticModel: path.join(folder, 'model-steps-3.onnx'),
    tokens: path.join(folder, 'tokens.txt'),
    vocoder,
  });
  return {
    zh: { ...model(zh), lexicon: path.join(zh, 'lexicon.txt') },
    en: { ...model(en), dataDir: path.join(en, 'espeak-ng-data') },
    rules: ['phone.fst', 'date.fst', 'number.fst'].map(name => path.join(zh, name)),
  };
}

export function hasLocalTtsModel(directory) {
  return missingFiles(matchaAssets(directory)).length === 0;
}

function missingFiles({ zh, en, rules }) {
  const required = [zh.acousticModel, zh.tokens, zh.lexicon, ...rules, en.acousticModel, en.tokens,
    ...['phontab', 'phonindex', 'phondata', 'en_dict', 'intonations', 'lang/gmw/en', 'lang/gmw/en-US']
      .map(name => path.join(en.dataDir, name)), zh.vocoder];
  return required.filter(file => {
    try {
      const info = fs.statSync(file);
      return !info.isFile() || info.size === 0;
    } catch {
      return true;
    }
  });
}

// Matcha has separate frontends for Mandarin (lexicon + number/date FSTs)
// and English (eSpeak). Keep numbers intact and limit each inference so
// playback can begin before the whole response has been generated.
export function* localSpeechSegments(input) {
  const text = input.normalize('NFKC').replace(/’/g, "'").replace(/[\r\n。;]+/g, '.')
    .replace(/、/g, ',').replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  const tokens = text.match(/\p{Script=Han}|[a-zA-Z]+(?:['-][a-zA-Z]+)*|\d+(?:[.:/-]\d+)*%?|./gu) ?? [];
  const initial = text.match(/[a-zA-Z\p{Script=Han}]/u)?.[0];
  let language = initial && /[a-zA-Z]/.test(initial) ? 'en' : 'zh';
  let phrase = '';
  for (const token of tokens) {
    const lang = /\p{Script=Han}/u.test(token) ? 'zh' : /[a-zA-Z]/.test(token) ? 'en' : language;
    const limit = lang === 'zh' ? 40 : 150;
    let word = lang === 'zh' && token.endsWith('%') && token.length > 1 ? '百分之' + token.slice(0, -1) : token;
    if (lang !== language || phrase.length + word.length > limit) {
      if (phrase.trim()) yield { language, text: phrase.trim() };
      phrase = '';
      language = lang;
    }
    if (/^[.!?:,]$/.test(token)) {
      if (!phrase.trim()) continue;
      phrase = phrase.trimEnd() + token;
      if (/^[.!?]$/.test(token) || phrase.length >= limit / 2) {
        yield { language, text: phrase };
        phrase = '';
      }
    } else if (/^[a-zA-Z\d\p{Script=Han}]/u.test(token)) {
      while (word.length > limit) {
        yield { language, text: word.slice(0, limit) };
        word = word.slice(limit);
      }
      phrase += word;
    } else if (phrase && !phrase.endsWith(' ')) {
      phrase += ' ';
    }
  }
  if (phrase.trim()) yield { language, text: phrase.trim() };
}

/** One long-lived, lazily loaded CPU worker. No network or provider registry. */
export class LocalTextToSpeechAdapter {
  #assets;
  #worker = null;
  #workerFactory;
  #sequence = 0;
  #pending = new Map();
  #disposed = false;

  constructor({ directory, workerFactory = (url, options) => new Worker(url, options) } = {}) {
    if (typeof directory !== 'string' || !directory.trim()) {
      throw new AdapterError('INVALID_ADAPTER', '请指定本地语音合成模型目录。');
    }
    this.#assets = matchaAssets(path.resolve(directory));
    this.#workerFactory = workerFactory;
  }

  status() {
    const missing = missingFiles(this.#assets);
    const code = this.#disposed ? 'TTS_DISPOSED' : missing.length ? 'TTS_ASSETS_MISSING' : undefined;
    return Object.freeze({
      available: !code, phase: code ? 'unavailable' : 'ready', code,
      providerId: 'matcha-local', location: 'host-local', sampleRate: SAMPLE_RATE,
      encoding: 'pcm-s16le', voice: 'Baker / LJSpeech', missing,
    });
  }

  #startWorker() {
    const worker = this.#workerFactory(new URL('../voice/tts-worker.js', import.meta.url), {
      workerData: { assets: this.#assets, sampleRate: SAMPLE_RATE },
    });
    this.#worker = worker;
    worker.on('message', ({ id, pcm, code }) => {
      const request = this.#pending.get(id);
      if (!request) return; // A cancelled inference may finish in native code.
      if (code) request.reject(new AdapterError(code, '本地语音合成失败，请检查模型文件。'));
      else request.resolve(pcm);
    });
    worker.on('error', cause => this.#workerStopped(worker, cause));
    worker.on('exit', () => this.#workerStopped(worker));
    return worker;
  }

  #workerStopped(worker, cause) {
    if (this.#worker !== worker) return;
    this.#worker = null;
    const error = this.#disposed ? new AdapterError('TTS_DISPOSED', '本地语音合成已关闭。')
      : new AdapterError('TTS_WORKER_ERROR', '本地语音合成线程异常退出。', { cause });
    for (const request of this.#pending.values()) request.reject(error);
    this.#pending.clear();
  }

  async #generate(segment, signal) {
    signal?.throwIfAborted();
    if (this.#disposed) throw new AdapterError('TTS_DISPOSED', '本地语音合成已关闭。');
    const worker = this.#worker ?? this.#startWorker();
    const id = ++this.#sequence;
    const request = Promise.withResolvers();
    const abort = () => request.reject(signal.reason);
    this.#pending.set(id, request);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      worker.postMessage({ id, ...segment });
      return await request.promise;
    } finally {
      this.#pending.delete(id);
      signal?.removeEventListener('abort', abort);
    }
  }

  async *synthesize(text, { signal, speed, onSegment } = {}) {
    if (typeof text !== 'string') throw new AdapterError('INVALID_TEXT', 'synthesize 需要纯文本字符串。');
    if (!text.trim()) return;
    signal?.throwIfAborted();
    const status = this.status();
    if (!status.available) throw new AdapterError(status.code, '本地语音合成不可用。', { details: status });
    let emitted = false;
    for (const segment of localSpeechSegments(text)) {
      const pcm = await this.#generate({ ...segment, speed: speechSpeed(speed) }, signal);
      if (!(pcm instanceof Uint8Array) || !pcm.length || pcm.length % 2) {
        throw new AdapterError('INVALID_AUDIO_CHUNK', '本地语音合成返回了无效音频。');
      }
      onSegment?.(segment.text, pcm.byteLength / 2 / SAMPLE_RATE);
      for (let i = 0; i < pcm.byteLength; i += CHUNK_BYTES) {
        signal?.throwIfAborted();
        if (this.#disposed) throw new AdapterError('TTS_DISPOSED', '本地语音合成已关闭。');
        emitted = true;
        yield pcm.subarray(i, i + CHUNK_BYTES);
      }
    }
    // Punctuation/emoji-only messages have no phonemes. Complete the
    // normal playback protocol without inventing a spoken response.
    if (!emitted) yield new Uint8Array(Math.round(SAMPLE_RATE * 0.02) * 2);
  }

  async dispose() {
    this.#disposed = true;
    if (!this.#worker) return;
    const worker = this.#worker;
    this.#workerStopped(worker);
    await worker.terminate();
  }
}
