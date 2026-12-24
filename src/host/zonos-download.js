import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { Agent, get } from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { hasZonosModel, ZONOS_MODEL_FILES } from '../shared/zonos-model.js';

const base = 'https://huggingface.co/Zyphra/ZONOS3-Mini/resolve/8843977b1f3340c2bd8d7082692809ad5189e33c/gguf/';
const failure = code => Object.assign(new Error(code), { code });

// Keep the user's HTTPS proxy local to this download instead of changing the host's global agent.
async function requestFile(url, { signal, agent }) {
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== 'https:' || !/(^|\.)(huggingface\.co|hf\.co)$/.test(url.hostname)) break;
    const response = await new Promise((resolve, reject) => {
      get(url, { agent, signal }, resolve).once('error', reject);
    });
    if (response.statusCode === 200) return response;
    response.destroy();
    if (![301, 302, 303, 307, 308].includes(response.statusCode) || !response.headers.location) break;
    url = new URL(response.headers.location, url);
  }
  throw failure('ZONOS3_DOWNLOAD');
}

async function receive(job, name, expected, target, progress) {
  const timeout = new AbortController();
  const signal = AbortSignal.any([job.signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), 60000);
  try {
    const stream = await job.request(new URL(name, base), { signal, agent: job.agent });
    const hash = createHash('sha256');
    let bytes = 0;
    await pipeline(stream, async function* (source) {
      for await (const chunk of source) {
        timer.refresh();
        bytes += chunk.length;
        if (bytes > expected.bytes) throw failure('ZONOS3_DOWNLOAD_INTEGRITY');
        hash.update(chunk);
        progress(chunk.length);
        yield chunk;
      }
    }, createWriteStream(path.join(target, name), { flags: 'wx' }), { signal });
    if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) {
      throw failure('ZONOS3_DOWNLOAD_INTEGRITY');
    }
  } finally {
    clearTimeout(timer);
  }
}

// Keep partial weights in a unique directory on the same volume. Only publish
// the whole set after every stream is closed and its size and digest match.
async function install(directory, files, request, signal, progress) {
  const target = path.join(directory, 'model');
  await mkdir(directory, { recursive: true });
  try {
    await lstat(target);
    throw failure('ZONOS3_DOWNLOAD_TARGET');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  signal.throwIfAborted();
  const temp = await mkdtemp(path.join(directory, '.zonos-download-'));
  const agent = new Agent({ proxyEnv: process.env, keepAlive: true });
  let installed = false;
  try {
    for (const [name, file] of Object.entries(files)) {
      signal.throwIfAborted();
      await receive({ agent, request, signal }, name, file, temp, progress);
    }
    signal.throwIfAborted();
    await rename(temp, target);
    installed = true;
  } finally {
    agent.destroy();
    if (!installed) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export class ZonosDownload {
  #directory;
  #notify;
  #request;
  #files;
  #total;
  #state = 'missing';
  #bytes = 0;
  #code;
  #controller;
  #disposed = false;

  constructor(directory, onStatus, { files = ZONOS_MODEL_FILES, request = requestFile } = {}) {
    this.#directory = directory;
    this.#notify = onStatus;
    this.#request = request;
    this.#files = files;
    this.#total = Object.values(files).reduce((sum, item) => sum + item.bytes, 0);
  }

  status() {
    if (!this.#controller) {
      if (hasZonosModel(this.#directory, this.#files)) {
        this.#state = 'ready';
        this.#bytes = this.#total;
        this.#code = undefined;
      } else if (this.#state === 'ready') {
        this.#state = 'missing';
        this.#bytes = 0;
      }
    }
    const percent = this.#state === 'ready' ? 100 : Math.min(99, Math.floor(100 * this.#bytes / this.#total));
    return {
      type: 'zonos-download-status', state: this.#state, bytes: this.#bytes, total: this.#total, percent,
      ...(this.#code && { code: this.#code }),
    };
  }

  async start() {
    if (this.#disposed) return;
    if (this.#controller || this.status().state === 'ready') return this.#notify(this.status());
    this.#controller = new AbortController();
    const { signal } = this.#controller;
    this.#bytes = 0;
    this.#state = 'downloading';
    this.#code = undefined;
    let percent = 0;
    try {
      this.#notify(this.status());
      await install(this.#directory, this.#files, this.#request, signal, delta => {
        this.#bytes += delta;
        const next = Math.floor(100 * this.#bytes / this.#total);
        if (next <= percent || next >= 100 || signal.aborted) return;
        percent = next;
        this.#notify(this.status());
      });
      this.#state = 'ready';
    } catch (error) {
      this.#state = signal.aborted ? 'cancelled' : 'error';
      if (!signal.aborted) {
        this.#code = error.code === 'ENOSPC' ? 'ZONOS3_DOWNLOAD_DISK'
          : ['ZONOS3_DOWNLOAD_INTEGRITY', 'ZONOS3_DOWNLOAD_TARGET'].includes(error.code)
            ? error.code : 'ZONOS3_DOWNLOAD';
      }
    } finally {
      this.#controller = undefined;
      if (!this.#disposed) this.#notify(this.status());
    }
  }

  cancel() {
    this.#controller?.abort();
  }

  dispose() {
    this.#disposed = true;
    this.cancel();
  }
}
