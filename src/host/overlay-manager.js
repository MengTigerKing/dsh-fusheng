import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterError } from '../adapters/errors.js';
import preferencesModule from '../shared/overlay-preferences.cjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OVERLAY_APP_DIR = path.resolve(HERE, '..', 'overlay', 'electron-app');

/**
 * Resolve the generic Electron binary from this project's own npm dependency.
 * `DSH_VOICE_AGENT_ELECTRON` is an explicit development-only override.
 */
export function resolveElectronExecutable({ override } = {}) {
  const configured = override ?? process.env.DSH_VOICE_AGENT_ELECTRON;
  let candidate = configured;
  if (candidate === undefined || candidate === '') {
    try {
      candidate = createRequire(import.meta.url)('electron');
    } catch (cause) {
      throw new AdapterError(
        'OVERLAY_RUNTIME_MISSING',
        '未找到独立 Electron 运行时。请在项目目录运行 npm install（本工程已声明 electron 依赖）。',
        { cause },
      );
    }
  }
  if (typeof candidate !== 'string' || candidate.length === 0 || !existsSync(candidate)) {
    throw new AdapterError('OVERLAY_RUNTIME_MISSING', `Electron 可执行文件不存在：${String(candidate)}`);
  }
  return candidate;
}

const CHILD_ENV_ALLOWLIST = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'TEMP', 'TMP', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS',
]);

function cleanChildEnvironment(parentEnvironment) {
  // Do not hand the overlay arbitrary DSH environment variables. The Host
  // itself runs under Electron's Node mode; ELECTRON_RUN_AS_NODE is not in
  // the allowlist, so the child starts as the GUI Electron app.
  const environment = {};
  for (const [key, value] of Object.entries(parentEnvironment)) {
    if (CHILD_ENV_ALLOWLIST.has(key.toUpperCase()) && value !== undefined) environment[key] = value;
  }
  environment.DSH_VOICE_AGENT_OVERLAY = '1';
  return environment;
}

function delay(milliseconds) {
  return new Promise((resolve) => { setTimeout(resolve, milliseconds).unref(); });
}

function tokenMatches(received, expected) {
  if (typeof received !== 'string') return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Owns one generic-Electron child process for the capsule window.
 *
 * The control channel is a TCP server bound only to 127.0.0.1 on an ephemeral
 * port. The child gets the port and a fresh random token through environment
 * variables and must send the token in its first NDJSON hello message. There
 * is no listening external interface, no shell interpolation, no DSH
 * credential passed to the child, and no DSH app.asar loaded.
 */
export class OverlayManager extends EventEmitter {
  #child = null;
  #server = null;
  #socket = null;
  #starting = null;
  #stopping = false;
  #ready = false;
  #stderr = '';
  #readyDeferred = null;
  #readyTimer = null;
  #options;
  #preferences;

  constructor({
    electronPath,
    appDir = OVERLAY_APP_DIR,
    userDataDirectory,
    env = process.env,
    spawnImpl = spawn,
    extraArgs = [],
    readyTimeoutMs = 20000,
    stderrLimit = 12000,
  } = {}) {
    super();
    if (typeof electronPath !== 'string' || electronPath.length === 0) {
      throw new AdapterError('INVALID_ADAPTER', 'OverlayManager 需要 electronPath。');
    }
    if (userDataDirectory !== undefined && (typeof userDataDirectory !== 'string' || userDataDirectory.length === 0)) {
      throw new AdapterError('INVALID_ADAPTER', 'OverlayManager 的 userDataDirectory 必须是非空字符串或省略。');
    }
    this.#options = { electronPath, appDir, userDataDirectory, env, spawnImpl, extraArgs, readyTimeoutMs, stderrLimit };
  }

  get running() {
    return this.#child !== null && this.#ready && this.#socket !== null && this.#socket.destroyed === false;
  }

  get lastStderr() {
    return this.#stderr;
  }

  /**
   * Start the overlay window and resolve after its authenticated 'ready'
   * message. Calling start again while running resolves immediately.
   */
  start() {
    if (this.running) return Promise.resolve();
    if (this.#starting) return this.#starting;
    this.#starting = this.#startInner().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #startInner() {
    this.#stopping = false;
    this.#ready = false;
    this.#stderr = '';
    const options = this.#options;

    if (!existsSync(options.electronPath)) {
      throw new AdapterError('OVERLAY_RUNTIME_MISSING', `Electron 可执行文件不存在：${options.electronPath}`);
    }
    if (!existsSync(path.join(options.appDir, 'main.cjs'))) {
      throw new AdapterError('OVERLAY_APP_MISSING', `悬浮条 Electron 应用目录不完整：${options.appDir}`);
    }
    if (options.userDataDirectory !== undefined) {
      try {
        mkdirSync(options.userDataDirectory, { recursive: true });
      } catch (cause) {
        throw new AdapterError('OVERLAY_DATA_DIR_FAILED', `无法创建悬浮条独立数据目录：${options.userDataDirectory}`, { cause });
      }
    }

    const token = randomBytes(32).toString('hex');
    const server = net.createServer((socket) => this.#acceptSocket(socket, token));
    await new Promise((resolve, reject) => {
      const onError = (cause) => { server.removeListener('listening', onListening); reject(cause); };
      const onListening = () => { server.removeListener('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    }).catch((cause) => {
      try { server.close(); } catch { /* ignore */ }
      throw new AdapterError('OVERLAY_LISTEN_FAILED', `无法建立悬浮条本机控制通道：${cause.message}`, { cause });
    });
    this.#server = server;
    server.on('error', (cause) => {
      this.emit('overlay-error', { code: 'OVERLAY_LISTEN_ERROR', message: cause.message });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      this.#closeTransport();
      throw new AdapterError('OVERLAY_LISTEN_FAILED', '悬浮条控制通道没有返回端口。');
    }

    this.#preferences = preferencesModule.preferences(options.userDataDirectory);
    const environment = {
      ...cleanChildEnvironment(options.env),
      DSH_VOICE_AGENT_PREFERENCES: JSON.stringify(this.#preferences.snapshot()),
      DSH_VOICE_AGENT_OVERLAY_PORT: String(address.port),
      DSH_VOICE_AGENT_OVERLAY_TOKEN: token,
    };
    let child;
    try {
      child = options.spawnImpl(
        options.electronPath,
        [
          ...(options.userDataDirectory === undefined ? [] : [`--user-data-dir=${options.userDataDirectory}`]),
          ...options.extraArgs,
          // Electron accepts an entry-script path directly. Passing the main
          // script instead of a package directory avoids relying on its
          // package metadata during startup.
          path.join(options.appDir, 'main.cjs'),
        ],
        { env: environment, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false },
      );
    } catch (cause) {
      this.#closeTransport();
      throw new AdapterError('OVERLAY_SPAWN_FAILED', `无法启动悬浮条窗口：${cause.message}`, { cause });
    }
    this.#child = child;

    const readyPromise = new Promise((resolve, reject) => {
      this.#readyDeferred = { resolve, reject };
    });
    this.#readyTimer = setTimeout(() => {
      this.#settleReady(new AdapterError('OVERLAY_START_TIMEOUT', `悬浮条窗口在 ${options.readyTimeoutMs}ms 内未报告 ready。`));
      try { child.kill(); } catch { /* ignore */ }
    }, options.readyTimeoutMs);
    this.#readyTimer.unref?.();

    child.once('error', (cause) => {
      this.#settleReady(new AdapterError('OVERLAY_SPAWN_FAILED', `悬浮条窗口启动失败：${cause.message}`, { cause }));
    });
    child.once('exit', (code, signal) => { this.#handleExit(child, code, signal); });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (text) => {
      this.#stderr = `${this.#stderr}${text}`.slice(-options.stderrLimit);
    });

    try {
      await readyPromise;
    } catch (error) {
      this.#ready = false;
      this.#closeTransport();
      try { child.kill(); } catch { /* ignore */ }
      if (this.#child === child) this.#child = null;
      throw error;
    }
  }

  #closeTransport() {
    if (this.#readyTimer !== null) {
      clearTimeout(this.#readyTimer);
      this.#readyTimer = null;
    }
    const socket = this.#socket;
    this.#socket = null;
    if (socket && !socket.destroyed) socket.destroy();
    const server = this.#server;
    this.#server = null;
    if (server) {
      try { server.close(); } catch { /* ignore */ }
    }
  }

  #settleReady(error) {
    const deferred = this.#readyDeferred;
    if (!deferred) return;
    this.#readyDeferred = null;
    if (this.#readyTimer !== null) {
      clearTimeout(this.#readyTimer);
      this.#readyTimer = null;
    }
    if (error) deferred.reject(error);
    else deferred.resolve();
  }

  #acceptSocket(socket, expectedToken) {
    if (this.#socket !== null && this.#socket.destroyed === false) {
      socket.destroy();
      return;
    }
    this.#socket = socket;
    socket.setEncoding('utf8');
    socket.setNoDelay?.(true);
    let buffer = '';
    let authenticated = false;

    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authenticated) {
          if (message?.type === 'hello' && tokenMatches(message.token, expectedToken)) {
            authenticated = true;
          } else {
            this.emit('overlay-error', { code: 'OVERLAY_AUTH_FAILED', message: '悬浮条控制通道收到无效握手。' });
            socket.destroy();
            return;
          }
          continue;
        }
        this.#dispatchClientMessage(message);
      }
    });
    socket.on('error', () => { /* the child exit handler reports the actionable state */ });
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = null;
    });
  }

  #dispatchClientMessage(message) {
    if (message === null || typeof message !== 'object' || typeof message.type !== 'string') return;
    if (message.type === 'preferences') {
      if (!this.#preferences?.update(message.patch)) this.send({ type: 'preference-error' });
      return;
    }
    if (message.type === 'ready') {
      if (this.#ready) return;
      this.#ready = true;
      this.#settleReady();
      this.emit('ready', message);
      return;
    }
    if (message.type === 'fatal') {
      this.emit('overlay-error', { code: 'OVERLAY_FATAL', message: typeof message.message === 'string' ? message.message.slice(0, 500) : 'overlay fatal error' });
      return;
    }
    if (message.type === 'debug') {
      this.emit('debug', message);
      return;
    }
    if (message.type === 'tts-download' || message.type === 'tts-cancel') {
      if (message.provider === 'zonos3') this.emit(message.type, { type: message.type, provider: 'zonos3' });
      else if (message.provider === undefined) this.emit(message.type, { type: message.type });
      return;
    }
    if (['action', 'phrase-read', 'phrase-save', 'chat-submit', 'chat-enabled', 'chat-history', 'voice-replies-enabled', 'tts-provider', 'thinking-enabled', 'reasoning-effort', 'tts-preview', 'qwen-audio',
      'utterance', 'capture-empty', 'capture-error', 'audio-ended', 'audio-error', 'kws-frame'].includes(message.type)) {
      this.emit(message.type, message);
    }
  }

  #handleExit(child, code, signal) {
    if (child !== this.#child) return;
    this.#child = null;
    this.#ready = false;
    const wasStopping = this.#stopping;
    this.#closeTransport();
    this.#settleReady(new AdapterError(
      'OVERLAY_EXITED_EARLY',
      `悬浮条窗口在 ready 前退出（code=${code}, signal=${signal}）。${this.#stderr ? ` ${this.#stderr.slice(-800)}` : ''}`,
    ));
    if (!wasStopping) this.emit('closed', { code, signal });
  }

  /** Low-level send. Returns false before the authenticated socket exists. */
  send(message) {
    const socket = this.#socket;
    if (!socket || socket.destroyed || socket.writable === false) return false;
    try {
      socket.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  setState(state, detail) {
    return this.send(detail === undefined ? { type: 'state', state } : { type: 'state', state, detail });
  }

  startCapture(options) {
    return this.send({ type: 'capture-start', options });
  }

  cancelCapture() {
    return this.send({ type: 'capture-cancel' });
  }

  startWake() {
    return this.send({ type: 'wake-start' });
  }

  stopWake() {
    return this.send({ type: 'wake-stop' });
  }

  yieldCaptureWhenQuiet() {
    return this.send({ type: 'capture-yield' });
  }

  finishCapture() {
    return this.send({ type: 'capture-finish' });
  }

  stopAudio() {
    return this.send({ type: 'audio-stop' });
  }

  sendAudioChunk(streamId, sampleRate, bytes, caption) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return false;
    return this.send({
      type: 'audio-chunk',
      ...(caption && { caption }),
      streamId: String(streamId),
      sampleRate,
      bytesBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    });
  }

  sendAudioEnd(streamId) {
    return this.send({ type: 'audio-end', streamId: String(streamId) });
  }

  /** Graceful shutdown; falls back to kill after a bounded wait. */
  async stop({ graceMs = 1500 } = {}) {
    this.#stopping = true;
    if (this.#starting) await this.#starting.catch(() => {});
    this.#settleReady(new AdapterError('OVERLAY_STOPPED', '悬浮条已由宿主停止。'));
    const child = this.#child;
    if (!child) {
      this.#closeTransport();
      return;
    }
    this.send({ type: 'shutdown' });
    this.#socket?.end();
    this.#ready = false;
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(graceMs),
      ]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* ignore */ }
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(500),
      ]);
    }
    if (this.#child === child) this.#child = null;
    this.#closeTransport();
  }
}
