import { EventEmitter } from 'node:events';
import path from 'node:path';
import { createConfig } from '../shared/config.js';
import { isQwenKeyError } from '../shared/qwen-key-errors.js';
import { VoiceStateMachine } from '../core/state-machine.js';
import { OfficialSpeechToTextAdapter } from '../adapters/speech-to-text-official.js';
import { OfficialTextToSpeechAdapter } from '../adapters/text-to-speech-official.js';
import { LocalTextToSpeechAdapter } from '../adapters/text-to-speech-local.js';
import { Zonos3Adapter } from '../adapters/text-to-speech-zonos3.js';
import { QwenTextToSpeechAdapter } from '../adapters/text-to-speech-qwen.js';
import { DshAgentBridge } from '../adapters/agent-bridge.js';
import { AdapterError } from '../adapters/errors.js';
import { OverlayManager, resolveElectronExecutable } from './overlay-manager.js';
import { RuntimeLog } from './runtime-log.js';
import { TtsDownload } from './tts-download.js';
import { ZonosDownload } from './zonos-download.js';
import { modelDirectories } from './model-storage.js';

const SERVICE_NAMES = Object.freeze({
  speechToText: 'speechToText',
  textToSpeech: 'textToSpeech',
  sessionController: 'sessionController',
  agents: 'agents',
});

/**
 * The plugin entry prepares local model directories on enable. Otherwise
 * looking up a service and creating an adapter happen only when a future
 * controller explicitly asks for them. In particular this file never starts
 * microphone capture, downloads a model, opens a window, creates a Session or
 * sends a DSH message by itself.
 */
export class VoiceAgentHost extends EventEmitter {
  #ctx;
  #disposed = false;
  #overlay = null;
  #overlayStarting = null;
  #overlayAbort = new AbortController();
  #resolveRuntime;
  #stateUnsubscribe = null;
  #wakeWordAvailable = false;
  #localTts = null;
  #zonos3 = null;
  #zonosDirectory;
  #ttsDirectory;
  #qwenTts = new QwenTextToSpeechAdapter(() => this.overlay);

  constructor(ctx, { config, downloadWorkerFactory, prepareModels = false, resolveRuntime = resolveElectronExecutable } = {}) {
    super();
    if (!ctx || typeof ctx.get !== 'function') {
      throw new AdapterError('INVALID_HOST', 'VoiceAgentHost 需要带 get() 的 DSH Cordis 上下文。');
    }
    this.#ctx = ctx;
    this.#resolveRuntime = resolveRuntime;
    const settings = createConfig(config);
    const models = modelDirectories({ profile: path.dirname(settings.agent.stateFile), prepare: prepareModels });
    this.#ttsDirectory = models.tts;
    this.#zonosDirectory = models.zonos3;
    this.config = settings;
    if (!config?.wake?.assetDirectory && settings.wake.assetDirectory !== models.kws) {
      this.config = createConfig({ ...settings, wake: { ...settings.wake, assetDirectory: models.kws } });
    }
    this.machine = new VoiceStateMachine();
    this.log = new RuntimeLog(path.join(path.dirname(this.config.agent.stateFile), 'runtime.log'));
    this.zonosDownload = new ZonosDownload(models.zonos3, status => this.emit('zonos-download-status', status));
    this.ttsDownload = new TtsDownload({
      directory: this.#ttsDirectory,
      workerFactory: downloadWorkerFactory,
      installed: () => this.textToSpeechAdapter('local').status().available,
      notify: status => this.emit('tts-download-status', status),
    });
  }

  get state() {
    return this.machine.state;
  }

  get disposed() {
    return this.#disposed;
  }

  get overlay() {
    return this.#overlay;
  }

  setWakeWordAvailable(available) {
    this.#wakeWordAvailable = available === true;
  }

  /** Snapshot of which optional DSH services are present; does not instantiate adapters. */
  capabilities() {
    if (this.#disposed) throw new AdapterError('HOST_DISPOSED', 'VoiceAgentHost 已释放。');
    return Object.freeze({
      speechToText: this.#ctx.get(SERVICE_NAMES.speechToText) !== undefined,
      textToSpeech: this.#ctx.get(SERVICE_NAMES.textToSpeech) !== undefined,
      sessionController: this.#ctx.get(SERVICE_NAMES.sessionController) !== undefined,
      agents: this.#ctx.get(SERVICE_NAMES.agents) !== undefined,
      wakeWord: this.#wakeWordAvailable,
      overlayWindow: this.#overlay?.running === true,
    });
  }

  speechToTextAdapter() {
    return new OfficialSpeechToTextAdapter({
      service: this.#requireService(SERVICE_NAMES.speechToText),
      providerId: this.config.asr.providerId,
      language: this.config.asr.language,
    });
  }

  textToSpeechAdapter(provider = 'official') {
    if (this.#disposed) throw new AdapterError('HOST_DISPOSED', 'VoiceAgentHost 已释放。');
    if (provider === 'zonos3') return this.#zonos3 ??= new Zonos3Adapter({ directory: this.#zonosDirectory });
    if (provider === 'qwen') return this.#qwenTts;
    if (provider === 'local') {
      return this.#localTts ??= new LocalTextToSpeechAdapter({
        directory: this.#ttsDirectory,
      });
    }
    if (provider !== 'official') throw new AdapterError('INVALID_PROVIDER', '未知的语音播报来源。');
    return new OfficialTextToSpeechAdapter({
      service: this.#requireService(SERVICE_NAMES.textToSpeech),
    });
  }

  agentBridge() {
    return new DshAgentBridge({
      sessionController: this.#requireService(SERVICE_NAMES.sessionController),
      agents: this.#requireService(SERVICE_NAMES.agents),
    });
  }

  #requireService(name) {
    if (this.#disposed) throw new AdapterError('HOST_DISPOSED', 'VoiceAgentHost 已释放。');
    const service = this.#ctx.get(name);
    if (service === undefined || service === null) {
      throw new AdapterError('SERVICE_UNAVAILABLE', `DSH 服务 ${name} 当前不可用；请确认对应官方 Bundle 已启用。`);
    }
    return service;
  }

  /**
   * Start the independent capsule window and mirror host state into it.
   * Idempotent while starting/running. This is called by the Cordis entry;
   * unit tests can construct the Host without ever calling it.
   */
  async startOverlay() {
    if (this.#disposed) throw new AdapterError('HOST_DISPOSED', 'VoiceAgentHost 已释放。');
    if (!this.config.overlay.enabled) {
      this.log.write('overlay-disabled');
      return false;
    }
    if (this.#overlayStarting) return this.#overlayStarting;
    if (this.#overlay?.running) return true;

    this.#overlayStarting = this.#launchOverlay().catch(error => {
      if (this.#disposed) return false;
      const overlay = this.#overlay;
      this.#overlay = null;
      this.#stateUnsubscribe?.();
      this.#stateUnsubscribe = null;
      const code = error?.code ?? 'OVERLAY_START_FAILED';
      const message = String(error?.message ?? error).slice(0, 500);
      this.log.write('overlay-start-failed', { code, message, stderr: overlay?.lastStderr?.slice(-1500) });
      if (overlay) {
        overlay.removeAllListeners();
        void overlay.stop().catch(() => {});
      }
      this.emit('overlay-error', { code, message });
      return false;
    }).finally(() => { this.#overlayStarting = null; });
    return this.#overlayStarting;
  }

  async #launchOverlay() {
    const electronPath = await this.#resolveRuntime({ signal: this.#overlayAbort.signal, log: this.log });
    if (this.#disposed) return false;
    const overlay = new OverlayManager({
      electronPath,
      userDataDirectory: this.config.overlay.userDataDirectory,
      // This host environment cannot start Chromium's sandbox helper
      // (0x80000003 before JS). The overlay only loads local UI files with
      // contextIsolation and no Node integration; no remote content is loaded.
      extraArgs: ['--no-sandbox'],
    });
    this.#overlay = overlay;
    this.log.write('overlay-starting');
    overlay.on('ready', (message) => {
      this.log.write('overlay-ready', { pid: message.pid ?? null });
      overlay.setState(this.machine.state);
      this.emit('overlay-ready');
    });
    overlay.on('action', (message) => {
      this.emit('overlay-action', message.action);
    });
    for (const type of ['phrase-read', 'phrase-save', 'chat-submit', 'chat-enabled', 'chat-history', 'voice-replies-enabled', 'tts-provider', 'thinking-enabled', 'reasoning-effort', 'tts-download', 'tts-cancel', 'tts-preview',
      'utterance', 'capture-empty', 'capture-error', 'audio-ended', 'audio-error', 'kws-frame']) {
      overlay.on(type, (message) => { this.emit('overlay-event', { type, ...message }); });
    }
    overlay.on('debug', ({ event, action, code }) => {
      if (event === 'qwen-key-error' && ['read', 'save', 'voice', 'clear'].includes(action) && isQwenKeyError(code)) {
        this.log.write('qwen-key-error', { action, code });
      }
    });
    overlay.on('overlay-error', (message) => {
      this.log.write('overlay-error', { code: message.code ?? 'UNKNOWN', message: String(message.message ?? '').slice(0, 500) });
      this.emit('overlay-error', message);
    });
    overlay.on('closed', (message) => {
      this.log.write('overlay-closed', { code: message.code ?? null, signal: message.signal ?? null });
      this.emit('overlay-closed', message);
    });
    this.#stateUnsubscribe ??= this.machine.subscribe((change) => {
      this.#overlay?.setState(change.to);
      this.emit('state-change', change);
    });

    await overlay.start();
    return !this.#disposed;
  }

  /** Clear subscriptions and stop the overlay child without throwing on shutdown. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#overlayAbort.abort();
    this.ttsDownload.dispose();
    this.zonosDownload.dispose();
    this.#zonos3?.dispose();
    this.#localTts?.dispose();
    this.#localTts = null;
    this.#stateUnsubscribe?.();
    this.#stateUnsubscribe = null;
    const overlay = this.#overlay;
    this.#overlay = null;
    if (overlay) {
      overlay.removeAllListeners();
      overlay.stop().catch(() => {});
    }
    this.machine.dispose();
    this.removeAllListeners();
  }
}
