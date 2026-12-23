import path from 'node:path';
import { statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { AdapterError } from './errors.js';
import { speechSpeed } from './speech-speed.cjs';
import { QwenGpu } from './qwen-gpu.js';

const failure = () => new AdapterError('LOCAL_QWEN_FAILED', '本地千问合成失败。');

function isFile(file) {
  try {
    const info = statSync(file);
    return info.isFile() && info.size > 0;
  } catch { return false; }
}

function engineEnvironment() {
  const env = { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|pathext|systemroot|windir|localappdata|appdata|userprofile|temp|tmp|programfiles|programdata|cuda_path|systemdrive|comspec)$/i.test(key)) env[key] = value;
  }
  return env;
}

// Keep pauses in normal replies and bound the amount of speech queued per request.
export function* qwenLocalSegments(text) {
  let pending = '';
  for (const ch of text.trim()) {
    pending += ch;
    if (pending.length >= 100 || (pending.length >= 36 && /[，,。！!？?；;\n]/u.test(ch))) {
      if (pending.trim()) yield pending.trim();
      pending = '';
    }
  }
  if (pending.trim()) yield pending.trim();
}

export class LocalQwenAdapter {
  voice = 'en_voice';
  #child;
  #pending;
  #disposed = false;

  constructor({ directory = process.env.DSH_QWEN_TTS_HOME, spawnEngine = spawn, gpu = new QwenGpu() } = {}) {
    this.gpu = gpu;
    // Never execute files from the working directory or a network share.
    this.directory = typeof directory === 'string' && (process.platform === 'win32'
      ? /^[A-Za-z]:[\\/]/.test(directory) : path.isAbsolute(directory)) ? path.resolve(directory) : null;
    this.spawnEngine = spawnEngine;
  }

  #interpreter() {
    if (!this.directory) return;
    return ['python/python.exe', '.venv/Scripts/python.exe']
      .map(name => path.join(this.directory, name)).find(isFile);
  }

  status() {
    const code = this.#disposed ? 'TTS_DISPOSED'
      : this.gpu.state !== 'ready' ? 'LOCAL_QWEN_GPU_' + this.gpu.state.toUpperCase()
      : !this.directory ? 'LOCAL_QWEN_HOME'
      : !isFile(path.join(this.directory, 'qwen-local.py')) || !this.#interpreter() ? 'LOCAL_QWEN_MISSING'
      : undefined;
    return { available: !code, code, providerId: 'qwen3-tts-local', location: 'host-local',
      encoding: 'pcm-s16le', sampleRate: 24000 };
  }

  #start() {
    const bridge = path.join(this.directory, 'qwen-local.py');
    const child = this.spawnEngine(this.#interpreter(), ['-u', bridge], {
      cwd: this.directory, env: engineEnvironment(), windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#child = child;
    const fail = () => {
      if (child === this.#child) this.#stop(failure());
    };
    child.once('error', fail);
    child.once('exit', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('close', fail);
    lines.on('line', line => {
      if (child !== this.#child) return;
      const request = this.#pending;
      if (!request) return fail();
      try {
        const message = JSON.parse(line);
        if (message.error || typeof message.pcm !== 'string' || !message.pcm.length ||
            message.pcm.length > 16000000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(message.pcm)) return fail();
        const pcm = Buffer.from(message.pcm, 'base64');
        if (!pcm.length || pcm.length % 2) return fail();
        request.resolve(pcm);
      } catch { fail(); }
    });
    return child;
  }

  #stop(error) {
    const child = this.#child;
    this.#child = null;
    this.#pending?.reject(error);
    this.#pending = null;
    child?.stdin.destroy();
    if (child && child.exitCode == null && !child.killed) child.kill();
  }

  async #generate(text, speed, voice, signal) {
    signal?.throwIfAborted();
    if (this.#disposed || this.#pending) throw failure();
    const request = Promise.withResolvers();
    this.#pending = request;
    const abort = () => this.#stop(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => this.#stop(new AdapterError('LOCAL_QWEN_TIMEOUT', '本地千问合成超时。')), 90000);
    try {
      try {
        const child = this.#child ?? this.#start();
        child.stdin.write(JSON.stringify({ text, speed, voice }) + '\n');
      } catch { this.#stop(failure()); }
      return await request.promise;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (this.#pending === request) this.#pending = null;
    }
  }

  async *synthesize(text, { signal, speed } = {}) {
    signal?.throwIfAborted();
    await this.gpu.check();
    signal?.throwIfAborted();
    const status = this.status();
    if (!status.available) throw new AdapterError(status.code,
      this.gpu.state === 'ready' ? '请检查 DSH_QWEN_TTS_HOME 和本机语音引擎。' : '无法确认有可用显卡，本地千问已禁用。');
    if (typeof text !== 'string' || !text.trim()) throw new AdapterError('INVALID_TEXT', '缺少朗读文字。');
    const voice = this.voice;
    for (const segment of qwenLocalSegments(text)) {
      const pcm = await this.#generate(segment, speechSpeed(speed), voice, signal);
      for (let i = 0; i < pcm.length; i += 32768) {
        signal?.throwIfAborted();
        if (this.#disposed) throw failure();
        yield pcm.subarray(i, i + 32768);
      }
    }
  }

  dispose() {
    this.#disposed = true;
    this.#stop(new AdapterError('TTS_DISPOSED', '本地千问已关闭。'));
  }
}
