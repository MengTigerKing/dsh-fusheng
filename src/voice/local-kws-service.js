import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AdapterError } from '../adapters/errors.js';
import { expectedKwsFiles } from '../adapters/local-kws-placeholder.js';
import { buildKeywordLines, loadKwsTokens } from './kws-keywords.js';

/**
 * Host-side local KWS service. The sherpa-onnx KeywordSpotter runs in a
 * worker thread so continuous audio inference never blocks DSH's event loop.
 * Only 16 kHz mono PCM float frames are passed in memory; nothing is recorded.
 */
export class LocalKwsService extends EventEmitter {
  #options;
  #worker = null;
  #starting = null;
  #ready = false;
  #stopping = false;
  #keywordsFile = null;
  #keywordCount = 0;

  constructor({
    assetDirectory,
    chunkSize = 8,
    threshold = 0.25,
    score = 1,
    wakeWords = [],
    interruptWords = [],
    dismissWords = [],
    keywordsFile,
    workerFactory = (url, options) => new Worker(url, options),
    readyTimeoutMs = 20000,
  } = {}) {
    super();
    if (typeof assetDirectory !== 'string' || assetDirectory.length === 0) {
      throw new AdapterError('INVALID_ADAPTER', 'LocalKwsService 需要 assetDirectory。');
    }
    this.#options = {
      assetDirectory,
      chunkSize,
      threshold,
      score,
      wakeWords,
      interruptWords,
      dismissWords,
      keywordsFile,
      workerFactory,
      readyTimeoutMs,
    };
  }

  get ready() {
    return this.#ready;
  }

  get keywordCount() {
    return this.#keywordCount;
  }

  get keywordsFile() {
    return this.#keywordsFile;
  }

  async start() {
    if (this.#ready) return true;
    if (this.#starting) return this.#starting;
    this.#starting = this.#start().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #start() {
    this.#stopping = false;
    const options = this.#options;
    const files = expectedKwsFiles(options.assetDirectory, options.chunkSize);
    const missing = Object.entries(files).filter(([, file]) => !fs.existsSync(file)).map(([name]) => name);
    if (missing.length > 0) {
      throw new AdapterError('KWS_ASSETS_MISSING', `本地 KWS 资产不完整：缺少 ${missing.join(', ')}。`);
    }
    const tokens = loadKwsTokens(files.tokens);
    const phrases = [
      ...options.wakeWords,
      ...options.interruptWords,
      ...options.dismissWords,
    ];
    const lines = buildKeywordLines(phrases, tokens);
    if (lines.length === 0) throw new AdapterError('KWS_NO_KEYWORDS', '没有可用的本地 KWS 关键词。');
    const keywordsFile = options.keywordsFile
      ?? path.join(os.tmpdir(), `dsh-voice-agent-kws-${process.pid}-${Date.now()}.txt`);
    fs.writeFileSync(keywordsFile, `${lines.join('\n')}\n`, 'utf8');
    this.#keywordsFile = keywordsFile;
    this.#keywordCount = lines.length;

    const keywordSpotterConfig = {
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
        tokens: files.tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
      keywordsFile,
      keywordsScore: options.score,
      keywordsThreshold: options.threshold,
    };
    let worker;
    try {
      worker = options.workerFactory(new URL('./kws-worker.js', import.meta.url), {
        workerData: { keywordSpotterConfig },
      });
    } catch (cause) {
      this.#cleanupKeywordsFile();
      throw new AdapterError('KWS_WORKER_START_FAILED', `无法启动本地 KWS 线程：${cause.message}`, { cause });
    }
    this.#worker = worker;

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        finish(new AdapterError('KWS_START_TIMEOUT', `本地 KWS 在 ${options.readyTimeoutMs}ms 内未就绪。`));
      }, options.readyTimeoutMs);
      timer.unref?.();
      worker.on('message', (message) => {
        if (message?.type === 'ready') {
          this.#ready = true;
          finish();
          this.emit('ready');
        } else if (message?.type === 'init-error') {
          finish(new AdapterError('KWS_INIT_FAILED', `本地 KWS 初始化失败：${String(message.message).slice(0, 300)}`));
        } else if (message?.type === 'keyword') {
          this.emit('keyword', message.keyword);
        } else if (message?.type === 'runtime-error') {
          this.emit('kws-error', { message: String(message.message).slice(0, 500) });
        }
      });
      worker.on('error', (cause) => {
        finish(new AdapterError('KWS_WORKER_ERROR', `本地 KWS 线程错误：${cause.message}`, { cause }));
        this.emit('kws-error', { message: cause.message });
      });
      worker.on('exit', (code) => {
        this.#ready = false;
        if (!this.#stopping) this.emit('kws-error', { message: `本地 KWS 线程退出（code=${code}）` });
        finish(new AdapterError('KWS_WORKER_EXITED', `本地 KWS 在就绪前退出（code=${code}）。`));
      });
    }).catch((error) => {
      this.#ready = false;
      if (this.#worker === worker) this.#worker = null;
      try { worker.terminate(); } catch { /* ignore */ }
      this.#cleanupKeywordsFile();
      throw error;
    });
    return true;
  }

  /** Feed a 16 kHz mono Float32Array frame. Returns false if not ready. */
  pushSamples(samples) {
    if (!this.#ready || !this.#worker || !(samples instanceof Float32Array) || samples.length === 0) return false;
    try {
      this.#worker.postMessage({ type: 'audio', samples });
      return true;
    } catch {
      return false;
    }
  }

  /** Clear the keyword stream so audio from a previous turn cannot leak in. */
  reset() {
    if (!this.#ready || !this.#worker) return false;
    try {
      this.#worker.postMessage({ type: 'reset' });
      return true;
    } catch {
      return false;
    }
  }

  async stop() {
    this.#stopping = true;
    this.#ready = false;
    const worker = this.#worker;
    this.#worker = null;
    this.#cleanupKeywordsFile();
    if (!worker) return;
    try { worker.postMessage({ type: 'close' }); } catch { /* ignore */ }
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    const timeout = new Promise((resolve) => { setTimeout(resolve, 800).unref?.(); });
    await Promise.race([exited, timeout]);
    if (worker.exitCode === null) {
      try { await worker.terminate(); } catch { /* ignore */ }
    }
  }

  #cleanupKeywordsFile() {
    const file = this.#keywordsFile;
    this.#keywordsFile = null;
    if (file !== null) {
      try { fs.unlinkSync(file); } catch { /* already removed or never written */ }
    }
  }
}
