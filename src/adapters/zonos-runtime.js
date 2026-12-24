import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hasZonosModel, ZONOS_MODEL_FILES } from '../shared/zonos-model.js';
import { ZONOS_DEVICES } from '../shared/zonos-device.js';
import { AdapterError } from './errors.js';

const bundledRoot = fileURLToPath(new URL('../voice/zonos3/', import.meta.url));
const runtimeHash = '073203ab9d793227932e5733359ee43a4385f0c533eba04d3e67c1c8d4df1d5b';

// Pin the file list independently of the downloaded package.
const manifestHashes = new Set([
  '5fa5fcc202721ece790e95265bf9b6d6ef8a02b123d1bb99d8361177e2aa187c',
  'b256024564aa996261236ab84a99e58d025039a951ea9ece6a21389a6b0953a3', // Earlier five-voice package.
]);
const invalid = () => new AdapterError('ZONOS3_PACKAGE', 'ZONOS3 语音包不完整，请重新安装。');

async function verify(root, signal, bundled) {
  const file = path.join(root, 'manifest.json');
  if (lstatSync(file).size > 65536 || lstatSync(root).isSymbolicLink()) throw invalid();
  const data = readFileSync(file);
  const digest = createHash('sha256').update(data).digest('hex');
  if (bundled ? digest !== runtimeHash : !manifestHashes.has(digest)) throw invalid();
  await verifyFiles(root, JSON.parse(data), signal);
}

async function verifyFiles(root, files, signal) {
  if (lstatSync(root).isSymbolicLink()) throw invalid();
  for (const [name, expected] of Object.entries(files)) {
    const full = path.join(root, name);
    const info = lstatSync(full);
    if (!info.isFile() || info.size !== expected.bytes) throw invalid();
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(full, { signal, highWaterMark: 1024 * 1024 })) hash.update(chunk);
    if (hash.digest('hex') !== expected.sha256) throw invalid();
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

// Each device selection owns its own lifetime, including a pending launch.
// An external server on port 9884 is never stopped or reconfigured here.
export class ZonosRuntime {
  #directory;
  #legacy;
  #child;
  #ready;
  #lifetime = new AbortController();

  constructor(directory, device = 'auto') {
    if (!ZONOS_DEVICES.includes(device)) throw new TypeError('Unknown ZONOS3 device');
    this.device = device;
    this.#directory = directory;
    this.#legacy = path.join(directory, 'portable');
  }

  get installed() { return hasZonosModel(this.#directory) || existsSync(this.#legacy); }
  get #root() { return hasZonosModel(this.#directory) ? bundledRoot : this.#legacy; }
  get voices() { return path.join(bundledRoot, 'voices'); }
  get sox() { return path.join(this.#root, 'sox', 'sox.exe'); }

  start() {
    if (!this.#ready) {
      this.#ready = this.#launch().catch(error => {
        this.#ready = undefined;
        throw error;
      });
    }
    return this.#ready;
  }

  async #launch() {
    const signal = this.#lifetime.signal;
    const root = this.#root;
    const bundled = root === bundledRoot;
    const models = path.join(bundled ? this.#directory : root, 'model');
    try { await verify(root, signal, bundled); }
    catch {
      signal.throwIfAborted();
      if (bundled) throw new AdapterError('ZONOS3_RUNTIME', '插件内置的 ZONOS3 运行文件校验失败。');
      throw invalid();
    }
    if (bundled) {
      try { await verifyFiles(models, ZONOS_MODEL_FILES, signal); }
      catch {
        signal.throwIfAborted();
        throw new AdapterError('ZONOS3_MODEL', 'ZONOS3 模型校验失败。');
      }
    }
    const choices = this.device === 'auto' ? ['vulkan', 'cpu'] : [this.device === 'gpu' ? 'vulkan' : 'cpu'];
    for (const backend of choices) {
      signal.throwIfAborted();
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      const tmp = await mkdtemp(path.join(tmpdir(), 'dsh-zonos-'));
      let child;
      let ready = false;
      try {
        const config = {
          host: '127.0.0.1', port, backend, threads: backend === 'cpu' ? 6 : 2, lazy_load: false,
          models: [{ id: 'zonos3', family: 'zonos3', task: 'tts', mode: 'streaming',
            path: path.join(models, 'backbone-ptq.gguf').replaceAll('\\', '/') }],
        };
        const file = path.join(tmp, 'config.json');
        await writeFile(file, JSON.stringify(config));
        signal.throwIfAborted();
        const cwd = path.join(root, 'server');
        child = spawn(path.join(cwd, 'audiocpp_server.exe'), ['--config', file, '--no-ui'], {
          cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
          env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp },
        });
        this.#child = child;
        let stopped = false;
        // Device 0 can mean either CPU or GPU in /v1/models. Confirm Vulkan
        // enumeration in the pinned Windows build before reporting GPU.
        let startup = '';
        child.stderr.on('data', chunk => {
          if (!ready && startup.length < 16384) startup += chunk.toString();
        });
        child.on('error', () => { stopped = true; });
        child.once('close', () => {
          stopped = true;
          if (ready && this.#child === child) {
            this.#child = undefined;
            this.#ready = undefined;
          }
          void rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        });
        const deadline = Date.now() + 30000;
        while (!stopped && Date.now() < deadline) {
          await delay(180, undefined, { signal });
          if (stopped) break;
          try {
            const res = await fetch(url + '/v1/models', {
              signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]), redirect: 'error',
            });
            const loaded = res.ok && (await res.json()).data?.some(m =>
              m.id === 'zonos3' && m.family === 'zonos3' && m.loaded === true);
            if (loaded && !stopped) {
              if (backend === 'vulkan' && !/Found [1-9]\d* Vulkan devices?/i.test(startup)) break;
              signal.throwIfAborted();
              ready = true;
              return { url, activeDevice: backend === 'vulkan' ? 'gpu' : 'cpu' };
            }
          } catch { signal.throwIfAborted(); }
        }
      } finally {
        if (!child) await rm(tmp, { recursive: true, force: true });
        if (!ready && child) {
          if (this.#child === child) this.#child = undefined;
          if (!child.killed && child.exitCode === null) child.kill();
        }
      }
    }
    const code = { auto: 'ZONOS3_OFFLINE', gpu: 'ZONOS3_GPU', cpu: 'ZONOS3_CPU' }[this.device];
    throw new AdapterError(code, '无法在所选设备上启动本机 ZONOS3 服务。');
  }

  dispose() {
    this.#lifetime.abort();
    this.#child?.kill();
    this.#child = undefined;
  }
}
