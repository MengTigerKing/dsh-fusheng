import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterInterrupt } from '../shared/phrase-settings.js';
import { PhraseStore, validatePhrases, voiceMatcher } from './phrase-store.js';
import { BackgroundTasks } from './background-tasks.js';
import { ChatProgress } from './chat-progress.js';
import path from 'node:path';
import { AdapterError } from '../adapters/errors.js';
import { speechSpeed } from '../adapters/speech-speed.cjs';
import { ZONOS_VOICES } from '../shared/zonos-voices.js';
import { ZONOS_DEVICES } from '../shared/zonos-device.js';
import { REASONING_EFFORTS } from '../shared/reasoning-effort.js';
import { VoiceEvent } from '../core/state-machine.js';
import { routeTranscript } from '../core/transcript-router.js';
import {
  DUAL_TRACK_GUIDANCE,
  INSTANT_REPLY_GUIDANCE,
  DUAL_TRACK_SECTION_NAME,
  DUAL_TRACK_SECTION_ORDER,
  HANDOFF, taskIntent,
} from '../core/dual-track.js';
import { createUtteranceClassifier, normalizeForMatching } from '../shared/control-phrases.js';
import { VoiceState } from '../shared/states.js';
import { encodeWav16MonoPcm16 } from '../ui/audio-codec.js';
import { LocalKwsService } from '../voice/local-kws-service.js';

export const FULL_ACCESS_PERMISSION_PRESET = 'danger-full-access';
export const WAKE_ACK_TEXT = '我在呢';
export const DISMISS_ACK_TEXT = '再见';

const INTERRUPTIBLE = new Set([
  VoiceState.WAKING,
  VoiceState.LISTENING,
  VoiceState.RECOGNIZING,
  VoiceState.THINKING,
  VoiceState.EXECUTING,
  VoiceState.SPEAKING,
]);
const INTERRUPT_ACTIVE_STATES = new Set([
  VoiceState.THINKING,
  VoiceState.EXECUTING,
  VoiceState.SPEAKING,
]);
const WAKEABLE = new Set([VoiceState.IDLE, VoiceState.DISMISSED, VoiceState.INTERRUPTED, VoiceState.ERROR]);
const WAKE_RETRY_MS = 1500;

function sleep(milliseconds) {
  return new Promise((resolve) => { setTimeout(resolve, milliseconds); });
}

function extractAssistantText(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function sessionIdentity(session) {
  return session?.id ?? session?.sessionId ?? null;
}

function kwsFrameToFloat32(pcmBase64) {
  const bytes = Buffer.from(pcmBase64, 'base64');
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const samples = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = bytes.readInt16LE(index * 2) / 0x8000;
  }
  return samples;
}

/**
 * Host-side voice-turn controller. It is the only writer of high-level
 * transitions caused by overlay actions, ASR results and DSH session events.
 * All real I/O goes through the adapters on VoiceAgentHost; no microphone or
 * audio recording is persisted here.
 */
export class VoiceAgentRuntime {
  #host;
  #ctx;
  #classify;
  #voiceMatch;
  #unsubscribe = [];
  #disposed = false;
  #asrAbort = null;
  #ttsAbort = null;
  #voiceRepliesEnabled = true;
  #ttsProvider = 'official';
  #ttsStatusRequest = 0;
  #ttsSpeed = 1;
  #showThinking = false;
  #reasoningEffort;
  #lastEffortNotice;
  #ttsStreamId = null;
  #ttsStreamSequence = 0;
  #activeRun = null;
  #typed = null;
  #textQueue = [];
  #chat = [];
  #chatEnabled = true;
  #historyRevision = 0;
  #seenReports = new WeakSet();
  #loadedHistory = false;
  #tasks;
  #playingReport = null;
  #frontTurn = null;
  #voiceSessionId = null;
  #retiredSessionId = null;
  #sessionPending = null;
  #taskWorkspace = null;
  #taskWorkspacePending = null;
  #guidedAgents = new WeakSet();
  #guidanceDisposers = [];
  #kws = null;
  #kwsReady = false;
  #kwsStarting = null;
  #wakeArmed = false;
  #wakeTimer = null;
  #lastWakeFrame = 0;
  #wakeRetryMs = WAKE_RETRY_MS;
  #wakePermissionDenied = false;
  #wakeStatus = '';
  #overlayConnected = false;
  #receivedWakeAudio = false;
  #lastKwsWake = 0;
  #pendingWake = false;
  #kwsQuietSamples = 0;
  #pendingInterruptRelisten = false;
  #postInterruptFrames = [];
  #postInterruptSamples = 0;
  #relistenTimer = null;
  #continuousListening = false;
  #continueListeningQueued = false;
  #interruptCapture = null;
  #interruptRecent = [];
  #interruptVoicedStreak = 0;
  #interruptCheckPending = false;
  #interruptAsrAbort = null;
  #phrases;
  #phraseStore;
  #savingPhrases = false;
  #matchedInterrupt = '';
  #interruptWords;
  #kwsServiceFactory;

  constructor({ host, ctx, kwsServiceFactory } = {}) {
    if (!host || !ctx) throw new AdapterError('INVALID_ADAPTER', 'VoiceAgentRuntime 需要 host 与 DSH ctx。');
    this.#host = host;
    this.#ctx = ctx;
    this.#kwsServiceFactory = kwsServiceFactory ?? ((options) => new LocalKwsService(options));
    this.#phraseStore = new PhraseStore(host.config);
    try {
      this.#applyPhrases(this.#phraseStore.read());
    } catch {
      this.#applyPhrases(this.#phraseStore.defaults);
      host.log.write('phrase-settings-invalid');
    }
    this.#voiceSessionId = this.#readStoredSession();
    this.#tasks = new BackgroundTasks({
      host, ctx, onReport: (item) => this.#scheduleReport(item),
      ensureAccess: (id, agent) => this.#ensureFullAccess(id, agent),
    });
  }

  attach() {
    const listen = (event, listener) => {
      this.#host.on(event, listener);
      this.#unsubscribe.push(() => this.#host.off(event, listener));
    };
    listen('overlay-action', (action) => { void this.#onAction(action); });
    listen('overlay-event', (event) => { void this.#onOverlayEvent(event); });
    listen('zonos-download-status', status => {
      if (this.#disposed) return;
      this.#host.overlay?.send?.(status);
      if (status.state === 'ready' && this.#ttsProvider === 'zonos3') void this.#sendTtsStatus('zonos3');
    });
    listen('tts-download-status', status => {
      if (this.#disposed) return;
      this.#host.overlay?.send?.(status);
      if (status.state === 'ready' && this.#ttsProvider === 'local') {
        this.#host.overlay?.send?.({ type: 'tts-status', provider: 'local', available: true });
      }
    });
    listen('overlay-ready', () => { this.#onOverlayReady(); });
    listen('overlay-closed', (details) => {
      this.#overlayConnected = false;
      this.#clearWakeTimer();
      this.#wakeArmed = false;
      this.#pendingWake = false;
      this.#clearRelisten();
      this.#continuousListening = false;
      if (INTERRUPTIBLE.has(this.#host.state)) this.#interrupt('overlay-closed');
      this.#host.log.write('controller-overlay-closed', { code: details?.code ?? null });
    });
    listen('overlay-error', (details) => {
      this.#host.log.write('controller-overlay-error', { code: details?.code ?? 'UNKNOWN' });
    });
    listen('state-change', (change) => {
      if (this.#ttsStreamId?.startsWith('preview-')) this.#finishPlayback();
      if (INTERRUPT_ACTIVE_STATES.has(change.from) !== INTERRUPT_ACTIVE_STATES.has(change.to)) this.#resetInterruptMonitor();
      this.#host.log.write('state', { from: change.from, to: change.to, type: change.type, epoch: change.epoch });
      this.#kws?.reset();
      this.#syncKws();
      if (change.to === VoiceState.IDLE && this.#continuousListening) this.#queueContinueListening();
      if (change.to === VoiceState.DISMISSED && change.type !== VoiceEvent.TEXT_DISMISSED && change.reason !== 'typed-dismiss') this.#queueDismissAck();
      if (change.to === VoiceState.IDLE || change.to === VoiceState.ERROR || change.type === VoiceEvent.TEXT_DISMISSED) this.#drainTextSoon();
    });

    if (typeof this.#ctx.on === 'function') {
      const subscribe = (type, listener) => {
        const dispose = this.#ctx.on(type, listener);
        this.#unsubscribe.push(typeof dispose === 'function' ? dispose : () => this.#ctx.off?.(type, listener));
      };
      subscribe('session/event', (session, event) => this.#onSessionEvent(session, event));
      // DSH dispatches inside the workspace write queue. Never return a promise
      // that waits on creating or attaching another session from this listener.
      subscribe('workspace/session-archived', event => { this.#onArchive(event?.sessionId); });
    }
    void this.#tasks.restore();
    this.#host.log.write('background-sessions-ready', { version: 5 });
    return this;
  }

  async start() {
    const started = await this.#host.startOverlay();
    if (started && !this.#disposed) void this.#prepareTaskWorkspace();
    return started;
  }

  #onOverlayReady() {
    this.#overlayConnected = true;
    this.#wakeStatus = '';
    this.#wakePermissionDenied = false;
    this.#wakeRetryMs = WAKE_RETRY_MS;
    this.#host.log.write('controller-ready', { overlayWindow: this.#host.capabilities().overlayWindow });
    this.#checkArchive();
    void this.#prepareTaskWorkspace();
    for (const kind of ['speechToText', 'textToSpeech']) {
      try {
        const status = kind === 'speechToText'
          ? this.#host.speechToTextAdapter().status()
          : this.#host.textToSpeechAdapter(this.#ttsProvider).status();
        this.#host.log.write(`${kind}-status`, {
          available: status.available === true,
          code: status.code ?? undefined,
          phase: status.phase ?? undefined,
          providerId: status.providerId ?? undefined,
          location: status.location ?? undefined,
        });
      } catch (error) {
        this.#host.log.write(`${kind}-unavailable`, {
          code: error?.code ?? 'UNKNOWN',
          message: String(error?.message ?? error).slice(0, 300),
        });
      }
    }
    this.#sendPhrases();
    void this.#startKws();
  }

  #applyPhrases(phrases) {
    this.#phrases = phrases;
    this.#classify = createUtteranceClassifier(phrases);
    this.#voiceMatch = voiceMatcher(phrases);
    this.#interruptWords = new Set(phrases.interruptWords.map(normalizeForMatching));
  }

  #sendPhrases(status = '', error = false) {
    if (!this.#disposed) this.#host.overlay?.send?.({
      type: 'phrase-settings', phrases: this.#phrases, defaults: this.#phraseStore.defaults, status, error,
    });
  }

  async #loadKws(phrases) {
    const { assetDirectory, chunkSize, threshold, score } = this.#host.config.wake;
    const service = this.#kwsServiceFactory({ assetDirectory, chunkSize, threshold, score, ...phrases });
    service.on('keyword', keyword => {
      if (this.#kws === service) this.#onKwsKeyword(keyword);
    });
    service.on('kws-error', () => {
      if (this.#disposed || this.#kws !== service) return;
      this.#host.log.write('kws-error');
      this.#kws = null;
      this.#kwsReady = false;
      this.#pendingWake = false;
      this.#host.setWakeWordAvailable(false);
      this.#syncKws();
      void service.stop().catch(() => {});
      this.#setWakeStatus('唤醒服务正在重启');
      this.#retryWake();
    });
    try {
      await service.start();
      return service;
    } catch (error) {
      await service.stop().catch(() => {});
      throw error;
    }
  }

  #activateKws(service) {
    const old = this.#kws;
    this.#kws = service;
    this.#kwsReady = true;
    if (!this.#wakePermissionDenied) this.#setWakeStatus('');
    this.#host.setWakeWordAvailable(true);
    this.#host.log.write('kws-ready', { keywords: service.keywordCount, capabilities: this.#host.capabilities() });
    this.#syncKws();
    if (old && old !== service) void old.stop().catch(() => {});
  }

  async #savePhrases(input) {
    if (this.#savingPhrases) return this.#sendPhrases('正在更新，请稍候', true);
    this.#savingPhrases = true;
    let candidate;
    let stage = 'validate';
    try {
      const phrases = validatePhrases(input);
      stage = 'load';
      if (this.#kwsStarting) await this.#kwsStarting;
      if (this.#disposed) return;
      if (this.#host.config.wake.enabled) candidate = await this.#loadKws(phrases);
      if (this.#disposed) return;
      stage = 'save';
      this.#phraseStore.save(phrases);
      this.#applyPhrases(phrases);
      this.#pendingWake = false;
      this.#resetInterruptMonitor();
      if (candidate) {
        this.#activateKws(candidate);
        candidate = null;
      }
      this.#sendPhrases(this.#host.config.wake.enabled ? '已保存，立即生效' : '已保存，当前未启用本地唤醒');
    } catch (error) {
      this.#host.log.write('phrase-update-failed', { stage });
      this.#sendPhrases(stage === 'validate' ? error.message
        : stage === 'load' ? '本地模型未能加载新词，请检查用词和模型文件' : '未能保存，请检查本机存储', true);
    } finally {
      this.#savingPhrases = false;
      if (candidate && candidate !== this.#kws) await candidate.stop().catch(() => {});
    }
  }

  async #startKws() {
    if (this.#disposed || !this.#host.config.wake.enabled) return;
    if (this.#kwsReady) return this.#syncKws();
    if (this.#kwsStarting) return this.#kwsStarting;
    this.#kwsStarting = (async () => {
      try {
        let service;
        try {
          service = await this.#loadKws(this.#phrases);
        } catch (error) {
          if (this.#disposed || this.#phrases === this.#phraseStore.defaults) throw error;
          service = await this.#loadKws(this.#phraseStore.defaults);
          this.#applyPhrases(this.#phraseStore.defaults);
          this.#sendPhrases('自定义词表加载失败，已临时使用默认词', true);
        }
        if (this.#disposed) await service.stop();
        else this.#activateKws(service);
      } catch (error) {
        if (this.#disposed) return;
        this.#host.log.write('kws-failed', { code: error?.code ?? 'UNKNOWN' });
        this.#host.setWakeWordAvailable(false);
        this.#setWakeStatus(error?.code === 'KWS_ASSETS_MISSING'
          ? '缺少唤醒模型，请更新插件' : '唤醒加载失败，正在重试');
        if (error?.code !== 'KWS_ASSETS_MISSING') this.#retryWake();
      }
    })().finally(() => { this.#kwsStarting = null; });
    return this.#kwsStarting;
  }

  #setWakeStatus(detail) {
    if (this.#wakeStatus === detail) return;
    this.#wakeStatus = detail;
    if (this.#overlayConnected) this.#host.overlay?.send?.({ type: 'wake-status', detail });
  }

  #clearWakeTimer() {
    clearTimeout(this.#wakeTimer);
    this.#wakeTimer = null;
  }

  #retryWake() {
    this.#clearWakeTimer();
    if (this.#disposed || !this.#overlayConnected) return;
    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = null;
      void this.#startKws();
    }, this.#wakeRetryMs);
    this.#wakeTimer.unref?.();
    this.#wakeRetryMs = Math.min(30000, this.#wakeRetryMs * 2);
  }

  // A suspended Web Audio graph can stop sending frames without an error.
  // Silence still delivers PCM, so a quiet room never triggers this recovery.
  #watchWakeAudio() {
    clearTimeout(this.#wakeTimer);
    this.#wakeTimer = setTimeout(() => {
      if (!this.#wakeArmed || this.#disposed || !this.#overlayConnected) return;
      if (Date.now() - this.#lastWakeFrame < 7000) return this.#watchWakeAudio();
      this.#handleCaptureError({ code: 'KWS_AUDIO_STALLED' });
    }, 8000);
    this.#wakeTimer.unref?.();
  }

  #syncKws() {
    const overlay = this.#host.overlay;
    if (!overlay || this.#disposed || !this.#overlayConnected) return;
    const state = this.#host.machine.state;
    if (!WAKEABLE.has(state)) this.#pendingWake = false;
    // Command capture already forwards keyword frames. All other states,
    // including a failed recognition, must keep listening for voice controls.
    const wantsWake = this.#kwsReady && !this.#wakePermissionDenied && state !== VoiceState.LISTENING;
    if (wantsWake && !this.#wakeArmed && this.#wakeTimer === null) {
      if (overlay.startWake() === true) {
        this.#wakeArmed = true;
        this.#receivedWakeAudio = false;
        this.#lastWakeFrame = Date.now();
        this.#watchWakeAudio();
        this.#host.log.write('kws-listener-armed', { state });
      } else this.#retryWake();
    } else if (!wantsWake && this.#wakeArmed) {
      this.#clearWakeTimer();
      overlay.stopWake();
      this.#wakeArmed = false;
      this.#kws?.reset();
      this.#host.log.write('kws-listener-disarmed', { state });
    }
  }

  #handleKwsFrame(event) {
    if (!this.#kwsReady || !this.#kws) return;
    if (!this.#wakeArmed && this.#host.machine.state !== VoiceState.LISTENING) return;
    try {
      const samples = kwsFrameToFloat32(event.pcmBase64);
      if (samples.length === 0) return;
      if (this.#wakeArmed) {
        this.#lastWakeFrame = Date.now();
        this.#wakeRetryMs = WAKE_RETRY_MS;
        if (this.#wakeStatus) this.#setWakeStatus('');
      }
      if (!this.#receivedWakeAudio) {
        this.#receivedWakeAudio = true;
        this.#host.log.write('kws-audio-started');
      }
      const state = this.#host.machine.state;
      if (this.#pendingInterruptRelisten) {
        if (state !== VoiceState.INTERRUPTED) {
          this.#clearRelisten();
          return;
        }
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        const quiet = Math.sqrt(energy / samples.length) < this.#host.config.audio.silenceRmsThreshold;
        this.#kwsQuietSamples = quiet ? this.#kwsQuietSamples + samples.length : 0;
        this.#postInterruptFrames.push(samples);
        this.#postInterruptSamples += samples.length;
        // Preserve speech that follows the keyword without a pause.
        const continued = this.#postInterruptSamples - this.#kwsQuietSamples >= 16000 * 0.32;
        if (this.#kwsQuietSamples >= 16000 * (continued ? 0.55 : 0.12)
          || this.#postInterruptSamples >= 16000 * 12) this.#finishKeywordInterruptRelisten();
        return;
      }
      if (this.#pendingWake) {
        let energy = 0;
        for (let index = 0; index < samples.length; index += 1) energy += samples[index] * samples[index];
        const rms = Math.sqrt(energy / samples.length);
        if (rms < this.#host.config.audio.silenceRmsThreshold) this.#kwsQuietSamples += samples.length;
        else this.#kwsQuietSamples = 0;
        if (this.#kwsQuietSamples >= Math.round(16000 * 0.28)) this.#finishPendingWake();
        return;
      }
      this.#kws.pushSamples(samples);
      if (INTERRUPT_ACTIVE_STATES.has(state) && (!this.#typed || this.#continuousListening)) {
        this.#observeInterruptSpeech(samples);
      }
    } catch (error) {
      this.#host.log.write('kws-frame-error', { message: String(error?.message ?? error).slice(0, 200) });
    }
  }

  #resetInterruptMonitor() {
    this.#interruptCapture = null;
    this.#interruptRecent = [];
    this.#interruptVoicedStreak = 0;
    this.#interruptCheckPending = false;
    if (this.#interruptAsrAbort) {
      const abort = this.#interruptAsrAbort;
      this.#interruptAsrAbort = null;
      abort.abort();
    }
  }

  /**
   * Secondary confirmation path while TTS is playing: buffer speech but do
   * NOT interrupt on energy alone. Confirm a configured spoken control
   * with local ASR when the keyword spotter misses it.
   */
  #observeInterruptSpeech(samples) {
    if (this.#interruptCheckPending) return;
    let energy = 0;
    for (let index = 0; index < samples.length; index += 1) energy += samples[index] * samples[index];
    const rms = Math.sqrt(energy / samples.length);
    const threshold = this.#host.config.audio.silenceRmsThreshold;
    if (this.#interruptCapture !== null) {
      const active = this.#interruptCapture;
      active.chunks.push(samples);
      active.totalSamples += samples.length;
      if (rms >= threshold) active.silenceSamples = 0;
      else active.silenceSamples += samples.length;
      const silenceTarget = Math.round(16000 * Math.min(320, this.#host.config.audio.endSilenceMs) / 1000);
      const maxSamples = Math.round(16000 * this.#host.config.audio.maxUtteranceMs / 1000);
      if (active.silenceSamples >= silenceTarget || active.totalSamples >= maxSamples) this.#finishInterruptCapture(active);
      return;
    }
    this.#interruptRecent.push(samples);
    if (this.#interruptRecent.length > 16) this.#interruptRecent.shift();
    if (rms >= threshold) this.#interruptVoicedStreak += 1;
    else this.#interruptVoicedStreak = 0;
    if (this.#interruptVoicedStreak >= 3) {
      const chunks = this.#interruptRecent.slice();
      this.#interruptRecent = [];
      this.#interruptVoicedStreak = 0;
      let totalSamples = 0;
      for (const chunk of chunks) totalSamples += chunk.length;
      this.#interruptCapture = { chunks, totalSamples, silenceSamples: 0 };
      this.#host.log.write('interrupt-listening-start', { preRollFrames: chunks.length });
    }
  }

  #finishInterruptCapture(active) {
    if (this.#interruptCapture !== active) return;
    this.#interruptCapture = null;
    this.#interruptRecent = [];
    this.#interruptVoicedStreak = 0;
    if (this.#disposed || !INTERRUPT_ACTIVE_STATES.has(this.#host.machine.state) || active.totalSamples === 0) return;
    const merged = new Float32Array(active.totalSamples);
    let offset = 0;
    for (const chunk of active.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const durationMs = Math.round(active.totalSamples * 1000 / 16000);
    const wav = encodeWav16MonoPcm16(merged, 16000);
    const epoch = this.#host.machine.epoch;
    const abort = new AbortController();
    this.#interruptAsrAbort = abort;
    this.#interruptCheckPending = true;
    this.#host.log.write('interrupt-asr-start', { bytes: wav.byteLength, durationMs });
    void this.#checkInterruptTranscript(wav, epoch, abort);
  }

  async #checkInterruptTranscript(wav, epoch, abort) {
    try {
      const text = await this.#host.speechToTextAdapter().transcribe(
        new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength),
        { signal: abort.signal },
      );
      if (this.#disposed || abort.signal.aborted || this.#interruptAsrAbort !== abort || this.#host.machine.epoch !== epoch) return;
      this.#interruptAsrAbort = null;
      this.#interruptCheckPending = false;
      if (!INTERRUPT_ACTIVE_STATES.has(this.#host.machine.state)) return;
      const normalized = normalizeForMatching(typeof text === 'string' ? text : '');
      if (this.#voiceMatch(normalized).action === 'dismiss') {
        this.#dismiss('voice-dismiss-phrase');
        return;
      }
      const parts = String(text).trim().match(/^([^，,。！!、\s]+)[，,。！!、\s]+(.+)$/u);
      const command = parts && this.#voiceMatch(parts[1]).action === 'interrupt' ? parts[2] : null;
      const matched = this.#voiceMatch(normalized).action === 'interrupt' || Boolean(command);
      this.#host.log.write('interrupt-asr-done', { characters: typeof text === 'string' ? text.length : 0, matched });
      if (!matched) return;
      this.#host.log.write('interrupt-phrase-detected', { source: 'asr' });
      if (this.#interrupt('voice-interrupt-phrase') && this.#continuousListening
        && this.#host.machine.state === VoiceState.INTERRUPTED) {
        const resumed = this.#host.machine.dispatch({
          type: VoiceEvent.MANUAL_START,
          epoch: this.#host.machine.epoch,
          reason: 'voice-interrupt-relisten',
        });
        if (resumed.accepted && command) {
          this.#host.machine.dispatch({ type: VoiceEvent.SPEECH_CAPTURED, reason: 'interrupt-with-command' });
          this.#handleTranscript(command, this.#host.machine.epoch, this.#reasoningEffort);
        } else if (resumed.accepted) this.#beginCapture();
      }
    } catch (error) {
      if (this.#disposed || abort.signal.aborted || this.#interruptAsrAbort !== abort) return;
      this.#interruptAsrAbort = null;
      this.#interruptCheckPending = false;
      this.#host.log.write('interrupt-asr-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 300) });
    }
  }

  #clearRelisten() {
    clearTimeout(this.#relistenTimer);
    this.#relistenTimer = null;
    this.#postInterruptSamples = 0;
    this.#postInterruptFrames = [];
    this.#pendingInterruptRelisten = false;
  }

  #finishKeywordInterruptRelisten() {
    if (!this.#pendingInterruptRelisten || this.#disposed) return;
    const frames = this.#postInterruptFrames;
    const size = this.#postInterruptSamples;
    const continued = size - this.#kwsQuietSamples >= 16000 * 0.32;
    this.#clearRelisten();
    this.#kwsQuietSamples = 0;
    if (this.#host.machine.state !== VoiceState.INTERRUPTED) return;
    const transition = this.#host.machine.dispatch({
      type: VoiceEvent.MANUAL_START,
      epoch: this.#host.machine.epoch,
      reason: 'kws-interrupt-relisten',
    });
    if (!transition.accepted) return;
    if (!continued) return this.#beginCapture();
    const merged = new Float32Array(size);
    let index = 0;
    for (const frame of frames) {
      merged.set(frame, index);
      index += frame.length;
    }
    const wav = encodeWav16MonoPcm16(merged, 16000);
    void this.#handleUtterance({
      audioBase64: Buffer.from(wav).toString('base64'),
      durationMs: Math.round(size / 16),
      reason: 'post-interrupt', matched: this.#matchedInterrupt,
    });
  }

  #onKwsKeyword(keyword) {
    if (this.#disposed) return;
    const normalized = normalizeForMatching(String(keyword ?? '').replace(/^@/, ''));
    const state = this.#host.machine.state;
    const match = this.#voiceMatch(normalized);
    this.#host.log.write('kws-keyword', { state });
    if (INTERRUPTIBLE.has(state) && match.action === 'interrupt') {
      this.#host.log.write('kws-control', { action: 'interrupt', state });
      if (!this.#continuousListening) {
        this.#interrupt('kws-interrupt');
        return;
      }
      this.#matchedInterrupt = normalized;
      this.#pendingInterruptRelisten = true;
      this.#kwsQuietSamples = 0;
      if (!this.#interrupt('kws-interrupt')) this.#clearRelisten();
      else {
        // Recover even when the device stops delivering wake frames.
        this.#relistenTimer = setTimeout(() => this.#finishKeywordInterruptRelisten(), 13000);
        this.#relistenTimer.unref?.();
      }
      return;
    }
    if (match.action === 'dismiss'
      && (state === VoiceState.IDLE || state === VoiceState.INTERRUPTED || INTERRUPTIBLE.has(state))) {
      this.#host.log.write('kws-control', { action: 'dismiss', state });
      this.#dismiss('kws-dismiss');
      return;
    }
    if (match.kind === 'wake' && WAKEABLE.has(state)
      && !this.#pendingInterruptRelisten) {
      const now = Date.now();
      if (now - this.#lastKwsWake < this.#host.config.wake.cooldownMs) return;
      this.#lastKwsWake = now;
      if (this.#pendingWake) return;
      // KeywordSpotter can fire while the last syllable is still in the mic.
      // Keep consuming frames and wait for a short quiet gap before opening
      // command capture; otherwise the wake tail becomes an empty command.
      this.#pendingWake = true;
      this.#kwsQuietSamples = 0;
      this.#host.log.write('kws-wake-detected', { state });
      return;
    }
  }

  #finishPendingWake() {
    if (!this.#pendingWake || this.#disposed) return;
    this.#pendingWake = false;
    this.#kwsQuietSamples = 0;
    if (!WAKEABLE.has(this.#host.machine.state)) return;
    this.#beginWakeFlow('kws-wake');
  }

  #beginWakeFlow(reason) {
    const waking = this.#host.machine.dispatch({ type: VoiceEvent.WAKE_WORD, reason });
    if (!waking.accepted) return false;
    this.#abortSideWork();
    this.#host.overlay?.stopAudio();
    this.#continuousListening = true;
    this.#host.log.write('wake-ack-start', { reason, textCharacters: WAKE_ACK_TEXT.length });
    void this.#warmupRecognition();
    void this.#speakWakeAck(this.#host.machine.epoch);
    return true;
  }

  #beginListeningAfterWake(epoch) {
    if (this.#disposed || this.#host.machine.epoch !== epoch) return;
    if (this.#host.machine.state !== VoiceState.WAKING) return;
    this.#ttsAbort = null;
    this.#ttsStreamId = null;
    this.#host.log.write('wake-ack-ended');
    const listening = this.#host.machine.dispatch({
      type: VoiceEvent.LISTENING_STARTED,
      epoch,
      reason: 'wake-ack-ended',
    });
    if (listening.accepted) this.#beginCapture();
  }

  get #canSpeak() {
    return this.#voiceRepliesEnabled && this.#host.config.tts.enabled;
  }

  #setVoiceRepliesEnabled(enabled) {
    if (typeof enabled !== 'boolean' || this.#voiceRepliesEnabled === enabled) return;
    this.#voiceRepliesEnabled = enabled;
    this.#host.log.write('voice-replies-enabled', { enabled });
    if (enabled) return;
    this.#finishPlayback();
    this.#acknowledgeMutedReports();
  }

  #setTtsProvider({ provider, configured, keyError, changed, speed, localVoice, device = 'auto' }) {
    if (!['official', 'local', 'qwen', 'zonos3'].includes(provider)) return;
    if (provider === 'zonos3') {
      if (!ZONOS_DEVICES.includes(device)) return;
      const choices = ZONOS_VOICES;
      if (localVoice !== undefined && !choices.includes(localVoice)) return;
      const adapter = this.#host.textToSpeechAdapter(provider);
      localVoice ??= adapter.voice ?? choices[0];
      if (adapter.voice !== localVoice || adapter.device !== device) changed = true;
      adapter.voice = localVoice;
      adapter.device = device;
    }
    if (provider === 'qwen') {
      const adapter = this.#host.textToSpeechAdapter(provider);
      adapter.configured = configured === true;
      adapter.keyError = keyError;
    }
    // Key and voice changes arrive separately, without playback preferences.
    if (speed !== undefined || provider !== this.#ttsProvider) this.#ttsSpeed = speechSpeed(speed);
    if (provider !== this.#ttsProvider || changed) {
      const leavingZonos = this.#ttsProvider === 'zonos3' && provider !== 'zonos3';
      this.#ttsProvider = provider;
      this.#finishPlayback();
      if (leavingZonos) this.#host.textToSpeechAdapter('zonos3').release();
    }
    if (provider === 'zonos3') this.#host.overlay?.send?.(this.#host.zonosDownload.status());
    this.#host.overlay?.send?.(this.#host.ttsDownload.status());
    this.#sendTtsStatus(provider);
  }

  async #sendTtsStatus(provider) {
    const request = ++this.#ttsStatusRequest;
    let available = false;
    let code;
    let localVoice;
    let deviceInfo;
    try {
      const adapter = this.#host.textToSpeechAdapter(provider);
      const status = provider === 'zonos3' ? await adapter.check() : adapter.status();
      if (provider === 'zonos3') {
        localVoice = adapter.voice;
        code = status.code;
        deviceInfo = { device: adapter.device, activeDevice: status.activeDevice, managed: status.managed };
      }
      available = status.available && Number.isFinite(status.sampleRate);
    } catch { /* The official DSH read-aloud service can be disabled. */ }
    if (this.#disposed || this.#host.disposed || request !== this.#ttsStatusRequest) return;
    this.#host.log.write('tts-provider', { provider, available, speed: this.#ttsSpeed, localVoice, ...deviceInfo, code });
    this.#host.overlay?.send?.({ type: 'tts-status', provider, available, code, ...deviceInfo });
  }

  async *#synthesize(adapter, text, signal, cue) {
    const options = this.#ttsProvider === 'official' ? { signal } : { signal, speed: this.#ttsSpeed };
    if (cue && this.#ttsProvider === 'zonos3') options.cue = cue;
    // Attach text only to the first packet of each spoken segment. No extra
    // synthesis calls, and no dependence on the chat/history preference.
    const speed = options.speed ?? 1;
    let caption = { text, speed };
    if (this.#ttsProvider === 'local' || this.#ttsProvider === 'zonos3') {
      options.onSegment = (part, duration) => { caption = { text: part, speed, duration }; };
    }
    for await (const pcm of adapter.synthesize(text, options)) {
      if (!pcm?.byteLength) continue;
      yield { pcm, caption };
      caption = undefined;
    }
  }

  #finishPlayback() {
    const streamId = this.#ttsStreamId;
    if (streamId !== null) {
      // Treat muting as playback completion, so an in-progress wake opens
      // the microphone and a reply releases the next turn in the queue.
      this.#ttsAbort?.abort();
      this.#host.overlay?.stopAudio();
      this.#handleAudioEnded({ streamId });
    }
  }

  #ttsUnavailable(code) {
    const provider = this.#ttsProvider;
    this.#host.overlay?.send?.({ type: 'tts-status', provider, available: false, code });
    const name = { qwen: '千问', zonos3: '本地 ZONOS3 ' }[provider] ?? '本地';
    this.#chatMessage('notice', name + '语音暂不可用，已保留文字回复。请在设置中检查播报模型。', 'status');
  }

  #previewStatus(active, code) {
    this.#host.overlay?.send?.({ type: 'tts-preview-status', active, code });
  }

  async #previewVoice(stop) {
    if (this.#ttsStreamId?.startsWith('preview-')) this.#finishPlayback();
    if (stop || !['qwen', 'local', 'zonos3'].includes(this.#ttsProvider)) return;
    if (this.#ttsStreamId || ![VoiceState.IDLE, VoiceState.DISMISSED].includes(this.#host.state)) {
      return this.#previewStatus(false, 'BUSY');
    }
    const streamId = 'preview-' + ++this.#ttsStreamSequence;
    const abort = new AbortController();
    this.#ttsAbort = abort;
    this.#ttsStreamId = streamId;
    this.#previewStatus(true);
    try {
      const adapter = this.#host.textToSpeechAdapter(this.#ttsProvider);
      const { available, sampleRate, code } = adapter.status();
      if (!available) throw Object.assign(new Error(), { code });
      let bytes = 0;
      for await (const { pcm, caption } of this.#synthesize(adapter, '你好，我是你的语音助手。今天想聊点什么？', abort.signal)) {
        if (abort.signal.aborted) return;
        if (!this.#host.overlay?.sendAudioChunk(streamId, sampleRate, pcm, caption)) throw new Error();
        bytes += pcm.length;
      }
      if (abort.signal.aborted) return;
      if (!bytes || !this.#host.overlay?.sendAudioEnd(streamId)) throw new Error();
      this.#host.log.write('tts-preview-sent', { provider: this.#ttsProvider, bytes });
    } catch (error) {
      if (abort.signal.aborted) return;
      this.#ttsAbort = this.#ttsStreamId = null;
      this.#host.overlay?.stopAudio();
      this.#previewStatus(false, error.code || 'TTS_FAILED');
    }
  }

  async #speakWakeAck(epoch) {
    if (this.#disposed || this.#host.machine.epoch !== epoch || this.#host.machine.state !== VoiceState.WAKING) return;
    if (!this.#canSpeak) {
      this.#host.log.write('wake-ack-skipped', { reason: 'tts-disabled' });
      this.#beginListeningAfterWake(epoch);
      return;
    }
    let adapter;
    let sampleRate;
    try {
      adapter = this.#host.textToSpeechAdapter(this.#ttsProvider);
      const status = adapter.status();
      if (!status.available || !Number.isFinite(status.sampleRate)) {
        this.#host.log.write('wake-ack-tts-unavailable', { available: status.available, code: status.code ?? undefined, phase: status.phase ?? undefined });
        if (this.#ttsProvider !== 'official') {
          this.#ttsUnavailable(status.code);
          this.#beginListeningAfterWake(epoch);
        } else this.#fail('WAKE_ACK_TTS_UNAVAILABLE', new Error('TTS unavailable for wake ack'), '唤醒应答暂不可用，查看诊断后重试');
        return;
      }
      sampleRate = status.sampleRate;
    } catch (error) {
      this.#host.log.write('wake-ack-tts-unavailable', { message: String(error?.message ?? error).slice(0, 300) });
      if (this.#ttsProvider !== 'official') {
        this.#ttsUnavailable(error.code);
        this.#beginListeningAfterWake(epoch);
      } else this.#fail('WAKE_ACK_TTS_UNAVAILABLE', error, '唤醒应答暂不可用，查看诊断后重试');
      return;
    }
    const streamId = `wake-ack-${Date.now()}-${++this.#ttsStreamSequence}`;
    const abort = new AbortController();
    this.#ttsAbort = abort;
    this.#ttsStreamId = streamId;
    let bytes = 0;
    try {
      for await (const { pcm: chunk, caption } of this.#synthesize(adapter, WAKE_ACK_TEXT, abort.signal, 'wake')) {
        if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) continue;
        if (!this.#host.overlay?.sendAudioChunk(streamId, sampleRate, chunk, caption)) {
          throw new Error('overlay audio channel is not connected');
        }
        bytes += chunk.byteLength;
      }
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      if (bytes === 0) throw new Error('TTS returned no wake-ack audio');
      if (!this.#host.overlay?.sendAudioEnd(streamId)) throw new Error('overlay audio channel closed');
      this.#host.log.write('wake-ack-stream-sent', { bytes, streamId });
    } catch (error) {
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      this.#ttsAbort = null;
      this.#ttsStreamId = null;
      this.#host.overlay?.stopAudio();
      this.#host.log.write('wake-ack-tts-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 400) });
      if (this.#ttsProvider !== 'official') {
        this.#ttsUnavailable(error.code);
        this.#beginListeningAfterWake(epoch);
      } else this.#fail('WAKE_ACK_TTS_FAILED', error, '唤醒应答播放失败，查看诊断后重试');
    }
  }

  #queueDismissAck() {
    queueMicrotask(() => {
      if (this.#disposed || this.#host.machine.state !== VoiceState.DISMISSED) return;
      void this.#speakDismissAck(this.#host.machine.epoch);
    });
  }

  async #speakDismissAck(epoch) {
    if (this.#disposed || this.#host.machine.epoch !== epoch || this.#host.machine.state !== VoiceState.DISMISSED) return;
    if (!this.#canSpeak) {
      this.#host.log.write('dismiss-ack-skipped', { reason: 'tts-disabled' });
      return;
    }
    let adapter;
    let sampleRate;
    try {
      adapter = this.#host.textToSpeechAdapter(this.#ttsProvider);
      const status = adapter.status();
      if (!status.available || !Number.isFinite(status.sampleRate)) {
        this.#host.log.write('dismiss-ack-tts-unavailable', { available: status.available, code: status.code ?? undefined, phase: status.phase ?? undefined });
        return;
      }
      sampleRate = status.sampleRate;
    } catch (error) {
      this.#host.log.write('dismiss-ack-tts-unavailable', { message: String(error?.message ?? error).slice(0, 300) });
      return;
    }
    const streamId = `dismiss-ack-${Date.now()}-${++this.#ttsStreamSequence}`;
    const abort = new AbortController();
    this.#ttsAbort = abort;
    this.#ttsStreamId = streamId;
    let bytes = 0;
    try {
      for await (const { pcm: chunk, caption } of this.#synthesize(adapter, DISMISS_ACK_TEXT, abort.signal, 'dismiss')) {
        if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch || this.#host.machine.state !== VoiceState.DISMISSED) return;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) continue;
        if (!this.#host.overlay?.sendAudioChunk(streamId, sampleRate, chunk, caption)) {
          throw new Error('overlay audio channel is not connected');
        }
        bytes += chunk.byteLength;
      }
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch || this.#host.machine.state !== VoiceState.DISMISSED) return;
      if (bytes === 0) throw new Error('TTS returned no dismiss-ack audio');
      if (!this.#host.overlay?.sendAudioEnd(streamId)) throw new Error('overlay audio channel closed');
      this.#host.log.write('dismiss-ack-stream-sent', { bytes, streamId });
    } catch (error) {
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      this.#ttsAbort = null;
      this.#ttsStreamId = null;
      this.#host.overlay?.stopAudio();
      this.#host.log.write('dismiss-ack-tts-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 400) });
      if (this.#ttsProvider !== 'official') this.#ttsUnavailable(error.code);
    }
  }

  async #onAction(action) {
    if (this.#disposed || typeof action !== 'string') return;
    this.#pendingWake = false;
    this.#clearRelisten();
    this.#kwsQuietSamples = 0;
    this.#host.log.write('overlay-action', { action });
    const state = this.#host.machine.state;
    if (action === 'start-listening' || action === 'retry') {
      if (![VoiceState.IDLE, VoiceState.INTERRUPTED, VoiceState.ERROR].includes(state)) return;
      this.#abortSideWork();
      const result = this.#host.machine.dispatch({
        type: VoiceEvent.MANUAL_START,
        reason: action === 'retry' ? 'retry' : 'overlay-start',
      });
      if (result.accepted) {
        this.#continuousListening = true;
        this.#beginCapture();
      }
      return;
    }
    if (action === 'wake') {
      if (state !== VoiceState.DISMISSED) return;
      this.#abortSideWork();
      this.#beginWakeFlow('overlay-wake');
      return;
    }
    if (action === 'finish-listening') {
      if (state !== VoiceState.LISTENING) return;
      const result = this.#host.machine.dispatch({ type: VoiceEvent.SPEECH_CAPTURED, reason: 'manual-finish' });
      if (result.accepted) this.#host.overlay?.finishCapture();
      return;
    }
    if (action === 'interrupt') {
      if (this.#interrupt('overlay-action') && this.#continuousListening
        && this.#host.machine.state === VoiceState.INTERRUPTED) {
        const resumed = this.#host.machine.dispatch({
          type: VoiceEvent.MANUAL_START,
          epoch: this.#host.machine.epoch,
          reason: 'overlay-interrupt-relisten',
        });
        if (resumed.accepted) this.#beginCapture();
      }
      return;
    }
    if (action === 'dismiss') {
      this.#dismiss('overlay-action');
    }
  }

  async #warmupRecognition() {
    if (this.#reasoningEffort !== 'off') return;
    try {
      await this.#host.speechToTextAdapter().warmup?.();
    } catch {
      // The normal transcription path checks readiness again after capture.
    }
  }

  #beginCapture() {
    if (this.#disposed || this.#host.machine.state !== VoiceState.LISTENING) return;
    // After a permission denial, only an explicit capture or overlay restart
    // should request the microphone again. Text and dismiss actions never do.
    this.#wakePermissionDenied = false;
    const audio = this.#host.config.audio;
    const sent = this.#host.overlay?.startCapture({
      silenceMs: audio.endSilenceMs,
      maxMs: audio.maxUtteranceMs,
      rmsThreshold: audio.silenceRmsThreshold,
      ...(this.#host.config.wake.enabled && { detectControls: true }),
    });
    if (sent === true) void this.#warmupRecognition();
    if (sent === true && (this.#textQueue.length || (this.#tasks.nextReport && this.#canSpeak))) {
      this.#host.overlay?.yieldCaptureWhenQuiet?.();
    }
    if (sent !== true) {
      this.#fail('OVERLAY_UNAVAILABLE', new Error('悬浮条控制通道不可用'), '语音窗口未就绪，请重新加载插件');
    }
  }

  #queueContinueListening() {
    if (this.#disposed || !this.#continuousListening || this.#continueListeningQueued) return;
    this.#continueListeningQueued = true;
    queueMicrotask(() => {
      this.#continueListeningQueued = false;
      if (this.#disposed || !this.#continuousListening) return;
      if (this.#host.machine.state !== VoiceState.IDLE) return;
      if (this.#drainText() || this.#playNextReport()) return;
      const resumed = this.#host.machine.dispatch({
        type: VoiceEvent.MANUAL_START,
        reason: 'continuous-listening',
      });
      if (!resumed.accepted) return;
      this.#host.log.write('continuous-listening', { state: 'idle' });
      this.#beginCapture();
    });
  }

  async #onOverlayEvent(event) {
    if (this.#disposed || !event || typeof event.type !== 'string') return;
    if (event.type === 'phrase-read') return this.#sendPhrases();
    if (event.type === 'phrase-save') return this.#savePhrases(event.phrases);
    if (event.type === 'voice-replies-enabled') return this.#setVoiceRepliesEnabled(event.enabled);
    if (event.type === 'tts-provider') return this.#setTtsProvider(event);
    if (event.type === 'tts-preview') return this.#previewVoice(event.stop);
    if (event.type === 'tts-download' || event.type === 'tts-cancel') {
      if (event.provider !== undefined && !['local', 'zonos3'].includes(event.provider)) return;
      const download = event.provider === 'zonos3' ? this.#host.zonosDownload : this.#host.ttsDownload;
      if (event.type === 'tts-cancel') return download.cancel();
      return download.start();
    }
    if (event.type === 'reasoning-effort') {
      if (REASONING_EFFORTS.includes(event.effort)) this.#reasoningEffort = event.effort;
      return;
    }
    if (event.type === 'thinking-enabled') {
      this.#showThinking = event.enabled === true;
      return;
    }
    if (event.type === 'chat-enabled') {
      this.#chatEnabled = event.enabled === true;
      if (!this.#chatEnabled) {
        this.#historyRevision++;
        this.#chat = [];
        this.#loadedHistory = false;
        this.#seenReports = new WeakSet();
      }
      return;
    }
    if (event.type === 'chat-history') return this.#sendHistory();
    if (event.type === 'chat-submit') return this.#acceptText(event.text);
    if (event.type === 'utterance') return this.#handleUtterance(event);
    if (event.type === 'capture-empty') return this.#handleCaptureEmpty(event);
    if (event.type === 'capture-error') return this.#handleCaptureError(event);
    if (event.type === 'audio-ended') return this.#handleAudioEnded(event);
    if (event.type === 'audio-error') return this.#handleAudioError(event);
    if (event.type === 'kws-frame') return this.#handleKwsFrame(event);
  }

  #visibleChatItem(item) {
    if (this.#showThinking || !item.progress) return item;
    const { progress, ...plain } = item;
    return plain;
  }

  #progress(run, active) {
    if (!this.#showThinking || !this.#chatEnabled || !run || this.#disposed) return;
    const text = active ? run.progress.text : '';
    this.#host.overlay?.send?.({ type: 'chat-progress', active: Boolean(text), text });
  }

  #chatMessage(role, text, source, progress) {
    if (!text || this.#disposed || !this.#chatEnabled) return;
    const item = { role, text, source, time: Date.now() };
    if (role === 'assistant' && progress) item.progress = progress;
    this.#chat.push(item);
    if (this.#chat.length > 100) this.#chat.shift();
    this.#host.overlay?.send?.({ type: 'chat-message', item: this.#visibleChatItem(item) });
  }

  async #sendHistory() {
    if (!this.#chatEnabled) return;
    this.#checkArchive();
    const revision = ++this.#historyRevision;
    // Import only completed exchanges from the selected voice session.
    if (!this.#loadedHistory && this.#voiceSessionId) {
      try {
        const id = this.#voiceSessionId;
        const agent = this.#ctx.get?.('agents')?.get?.(id)
          ?? (await this.#ctx.get?.('sessionController')?.resolveAgent?.(id))?.agent;
        this.#checkArchive();
        if (this.#disposed || revision !== this.#historyRevision || id !== this.#voiceSessionId) return;
        const events = agent?.session?.ownEvents?.();
        if (events) {
          let user, answer, progress;
          const history = [];
          for (const event of events) {
            const { type, data, time } = event;
            if (type === 'turn/start') { user = null; answer = null; progress = null; }
            const message = data?.message ?? data;
            if (type === 'user/message' && message?.source?.kind === 'user') {
              const text = extractAssistantText({ data: { message } });
              if (text) {
                user = { role: 'user', text, time };
                progress = new ChatProgress();
              }
            }
            if (user) progress.observe(event);
            if (user && type === 'assistant/message' && !data.interrupted) {
              const text = extractAssistantText({ data });
              if (text) answer = { role: 'assistant', text, time };
            }
            if (type === 'turn/end' && data?.reason?.kind === 'completed' && user && answer && answer.text !== HANDOFF) {
              if (progress.text) answer.progress = progress.text;
              history.push(user, answer);
              if (history.length > 60) history.splice(0, 2);
              user = null;
            }
          }
          // Exclude exchanges already mirrored live during this runtime.
          const first = this.#chat[0]?.time ?? Infinity;
          const older = [];
          for (let i = 0; i < history.length; i += 2) {
            const stamp = history[i + 1].time;
            const end = typeof stamp === 'number' ? stamp : Date.parse(stamp);
            if (first === Infinity || end < first) older.push(history[i], history[i + 1]);
          }
          this.#chat = [...older, ...this.#chat].slice(-100);
          this.#loadedHistory = true;
        }
      } catch { this.#host.log.write('chat-history-unavailable'); }
    }
    if (this.#disposed || revision !== this.#historyRevision) return;
    for (const item of this.#tasks.pendingReports) this.#showReport(item);
    this.#acknowledgeMutedReports();
    this.#host.overlay?.send?.({ type: 'chat-history', items: this.#chat.map(item => this.#visibleChatItem(item)) });
    this.#progress(this.#activeRun, true);
  }

  #acceptText(input) {
    if (!this.#chatEnabled || typeof input !== 'string' || !input.trim() || input.length > 4000) return;
    this.#checkArchive();
    const command = this.#classify(input);
    if (command.kind === 'control') {
      this.#pendingWake = false;
      this.#clearRelisten();
      this.#chatMessage('user', input.trim(), 'text');
      if (command.action === 'dismiss') {
        this.#dismiss('typed-dismiss');
        this.#chatMessage('notice', '已退下', 'status');
      } else {
        const busy = INTERRUPTIBLE.has(this.#host.state);
        if (busy) void this.#onAction('interrupt');
        this.#chatMessage('notice', busy ? '已打断' : '当前没有需要打断的操作', 'status');
      }
      return;
    }
    if (this.#textQueue.length >= 8) {
      this.#host.overlay?.send?.({ type: 'chat-notice', text: '发送队列已满，请稍后再试。', draft: input });
      return;
    }
    this.#chatMessage('user', input.trim(), 'text');
    this.#textQueue.push({ text: input.trim(), reasoningEffort: this.#reasoningEffort, startedAt: performance.now() });
    // A pending wake can otherwise block typing indefinitely in a noisy room.
    if (this.#pendingWake) {
      this.#pendingWake = false;
      this.#kwsQuietSamples = 0;
    }
    if (this.#host.state === VoiceState.LISTENING) this.#host.overlay?.yieldCaptureWhenQuiet?.();
    else this.#drainText();
  }

  #drainTextSoon() {
    if (this.#textQueue.length) queueMicrotask(() => this.#drainText());
  }

  #drainText() {
    const machine = this.#host.machine;
    if (this.#disposed || !this.#textQueue.length || this.#activeRun || this.#pendingWake
      || this.#pendingInterruptRelisten || !machine.can(VoiceEvent.TEXT_COMMAND)) return false;
    const dismissed = machine.state === VoiceState.DISMISSED;
    const change = machine.dispatch({ type: VoiceEvent.TEXT_COMMAND, reason: 'typed-message' });
    if (!change.accepted) return false;
    if (dismissed) {
      this.#abortTts();
      this.#host.overlay?.stopAudio();
    }
    this.#typed = { epoch: change.epoch, dismissed };
    const { text, reasoningEffort, startedAt } = this.#textQueue.shift();
    void this.#submitCommand(text, change.epoch, reasoningEffort, startedAt);
    return true;
  }

  #finishText(epoch) {
    const dismissed = this.#typed?.dismissed;
    this.#typed = null;
    this.#host.machine.dispatch({
      type: dismissed ? VoiceEvent.TEXT_DISMISSED : VoiceEvent.TURN_FINISHED,
      epoch, reason: 'text-reply',
    });
  }

  #handleCaptureEmpty(event) {
    const state = this.#host.machine.state;
    if (state !== VoiceState.LISTENING && state !== VoiceState.RECOGNIZING) return;
    this.#host.log.write('capture-empty', { reason: event.reason ?? 'no-speech' });
    this.#host.machine.dispatch({ type: VoiceEvent.CANCEL, reason: 'no-speech' });
  }

  #handleCaptureError(event) {
    // Failure of the optional wake listener must never strand a DSH turn.
    if (event.code?.startsWith('KWS_')) {
      if (!this.#wakeArmed || this.#disposed) return;
      this.#host.overlay?.stopWake();
      this.#clearWakeTimer();
      this.#wakeArmed = false;
      this.#pendingWake = false;
      this.#kws?.reset();
      this.#host.log.write('wake-microphone-unavailable', { code: event.code });
      if (event.code === 'KWS_PERMISSION_DENIED') {
        this.#wakePermissionDenied = true;
        this.#setWakeStatus('请允许麦克风后点按聆听');
      } else {
        this.#setWakeStatus('麦克风中断，正在重连');
        this.#retryWake();
      }
      return;
    }
    if (![VoiceState.LISTENING, VoiceState.RECOGNIZING].includes(this.#host.state)) return;
    if (event.code === 'NotAllowedError' || event.code === 'SecurityError') {
      this.#wakePermissionDenied = true;
      this.#setWakeStatus('请允许麦克风后点按聆听');
    }
    this.#host.log.write('capture-error', {
      code: event.code ?? 'UNKNOWN',
      message: String(event.message ?? '').slice(0, 300),
    });
    this.#fail('MICROPHONE_UNAVAILABLE', new Error(event.code ?? 'capture failed'), '麦克风不可用，请检查权限后重试');
  }

  async #handleUtterance(event) {
    let state = this.#host.machine.state;
    if (state !== VoiceState.LISTENING && state !== VoiceState.RECOGNIZING) return;
    if (state === VoiceState.LISTENING) {
      const result = this.#host.machine.dispatch({ type: VoiceEvent.SPEECH_CAPTURED, reason: event.reason ?? 'vad-end' });
      if (!result.accepted) return;
    }
    state = this.#host.machine.state;
    const epoch = this.#host.machine.epoch;
    let wav;
    try {
      wav = Buffer.from(event.audioBase64, 'base64');
      const view = new DataView(wav.buffer, wav.byteOffset, Math.min(wav.byteLength, 44));
      if (wav.byteLength <= 44 || view.getUint16(0, false) !== 0x5249
        || view.getUint16(22, true) !== 1 || view.getUint32(24, true) !== 16000
        || view.getUint16(34, true) !== 16) {
        throw new Error('invalid canonical 16 kHz mono PCM16 WAV');
      }
    } catch (error) {
      this.#fail('INVALID_AUDIO', error, '语音数据格式异常，请再试一次');
      return;
    }

    const reasoningEffort = this.#reasoningEffort;
    const startedAt = performance.now();
    this.#host.log.write('asr-start', { bytes: wav.byteLength, durationMs: event.durationMs ?? 0, reason: event.reason ?? 'unknown' });
    const abort = new AbortController();
    this.#asrAbort = abort;
    try {
      const text = await this.#host.speechToTextAdapter().transcribe(new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength), { signal: abort.signal });
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      this.#asrAbort = null;
      this.#host.log.write('asr-done', { characters: text.length });
      const command = event.reason === 'post-interrupt'
        ? afterInterrupt(text, this.#interruptWords, event.matched, this.#voiceMatch)
        : text;
      this.#handleTranscript(command, epoch, reasoningEffort, startedAt);
    } catch (error) {
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      this.#asrAbort = null;
      this.#host.log.write('asr-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 400) });
      const hint = error?.code === 'PROVIDER_NOT_READY'
        ? '请在语音输入中准备本地模型'
        : '本地语音识别失败，查看诊断后重试';
      this.#fail('ASR_FAILED', error, hint);
    }
  }

  #handleTranscript(text, epoch, reasoningEffort, startedAt) {
    if (this.#disposed || this.#host.machine.epoch !== epoch) return;
    const result = routeTranscript(this.#host.machine, this.#voiceMatch, text, { epoch });
    if (result.kind === 'command') {
      if (!result.accepted) {
        this.#host.log.write('transcript-command-rejected', { state: this.#host.machine.state });
        return;
      }
      this.#chatMessage('user', result.text, 'voice');
      this.#host.log.write('transcript-command', { characters: result.text.length });
      void this.#submitCommand(result.text, this.#host.machine.epoch, reasoningEffort, startedAt);
      return;
    }
    if (result.kind === 'control') {
      if (result.accepted) this.#chatMessage('user', text.trim(), 'voice');
      this.#host.log.write('control-recognized', { action: result.action, accepted: result.accepted });
      if (result.accepted) {
        if (result.action === 'dismiss') this.#continuousListening = false;
        this.#abortAsr();
        this.#abortTts();
        this.#host.overlay?.stopAudio();
        this.#host.overlay?.cancelCapture();
        this.#cancelActiveRun();
        if (result.action === 'interrupt' && this.#continuousListening
          && this.#host.machine.state === VoiceState.INTERRUPTED) {
          const resumed = this.#host.machine.dispatch({
            type: VoiceEvent.MANUAL_START,
            epoch: this.#host.machine.epoch,
            reason: 'transcript-interrupt-relisten',
          });
          if (resumed.accepted) this.#beginCapture();
        }
      }
      return;
    }
    this.#host.log.write('transcript-settled', { kind: result.kind, accepted: result.accepted });
  }

  #showReport(item) {
    if (!this.#chatEnabled || this.#seenReports.has(item)) return;
    this.#seenReports.add(item);
    this.#chatMessage('assistant', item.text, 'report');
  }

  #acknowledgeMutedReports() {
    // A delivered text report must not be read aloud when sound returns.
    // Keep unseen reports pending if the user also disabled chat.
    if (this.#voiceRepliesEnabled) return;
    while (this.#seenReports.has(this.#tasks.nextReport)) {
      this.#tasks.acknowledge(this.#tasks.nextReport);
    }
  }

  #scheduleReport(item) {
    this.#showReport(item);
    this.#acknowledgeMutedReports();
    if (this.#disposed || !this.#continuousListening || !this.#canSpeak) return;
    if (this.#host.machine.state === VoiceState.LISTENING) {
      this.#host.overlay?.yieldCaptureWhenQuiet?.();
    } else if (this.#host.machine.state === VoiceState.IDLE) {
      this.#queueContinueListening();
    }
  }

  #playNextReport() {
    const item = this.#tasks.nextReport;
    if (!item || !this.#canSpeak || this.#activeRun || this.#pendingWake) return false;
    const change = this.#host.machine.dispatch({ type: VoiceEvent.AGENT_TURN_STARTED, reason: 'background-report' });
    if (!change.accepted) return false;
    this.#playingReport = item;
    void this.#speakReply(item.text, change.epoch);
    return true;
  }

  async #taskCommand(intent, epoch, reasoningEffort) {
    const isCurrent = () => !this.#disposed && this.#host.machine.epoch === epoch;
    try {
      let answer;
      if (intent.kind === 'start') {
        const workspace = await this.#prepareTaskWorkspace();
        if (!isCurrent()) return;
        const sessionId = await this.#host.agentBridge().createSession(
          workspace ? { workspaceId: workspace.id } : { cwd: this.#host.config.agent.workspaceDirectory },
        );
        if (!isCurrent()) return;
        if (sessionId === this.#voiceSessionId) throw new Error('expected a separate DSH session');
        const agent = await this.#waitForAgent(sessionId);
        if (!isCurrent()) return;
        // Every background task is a separate DSH Session. The voice
        // Session's permission preset does not carry over to it.
        await this.#ensureFullAccess(sessionId, agent);
        if (!isCurrent()) return;
        await this.#attachSessionToWorkspace(workspace, sessionId);
        if (!isCurrent()) return;
        answer = await this.#tasks.start({ sessionId, text: intent.text, isCurrent, reasoningEffort });
      } else {
        answer = await this.#tasks.control(intent, isCurrent, reasoningEffort);
      }
      if (!isCurrent() || !answer) return;
      if (typeof answer !== 'string') this.#playingReport = answer;
      void this.#speakReply(answer.text ?? answer, epoch);
    } catch (error) {
      if (!isCurrent()) return;
      this.#host.log.write('background-command-failed', { action: intent.kind, code: error?.code ?? 'UNKNOWN' });
      const reply = error?.code === 'FULL_ACCESS_FAILED'
        ? '无法为独立任务设置完全权限，任务尚未提交。'
        : intent.kind === 'start'
          ? '独立任务提交失败，请稍后再试。'
          : '任务操作失败，请查看任务对话。';
      void this.#speakReply(reply, epoch);
    }
  }

  async #submitCommand(text, epoch, reasoningEffort, startedAt = performance.now()) {
    this.#checkArchive();
    const intent = taskIntent(text);
    if (intent) return this.#taskCommand(intent, epoch, reasoningEffort);
    let sessionId;
    try {
      sessionId = await this.#ensureSession();
    } catch (error) {
      if (this.#disposed || this.#host.machine.epoch !== epoch) return;
      this.#host.log.write('session-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 400) });
      if (error?.code === 'FULL_ACCESS_FAILED') {
        this.#fail('DSH_PERMISSION_FAILED', error, '无法为语音会话启用完全权限，查看诊断后重试');
      } else {
        this.#fail('DSH_SESSION_UNAVAILABLE', error, '无法创建 DSH 会话，查看诊断后重试');
      }
      return;
    }
    if (this.#disposed || this.#host.machine.epoch !== epoch) return;
    if (this.#host.machine.state !== VoiceState.THINKING) return;
    if (sessionId !== this.#voiceSessionId || this.#isArchived(sessionId)) {
      this.#checkArchive();
      return this.#submitCommand(text, epoch, reasoningEffort, startedAt);
    }
    const messageId = randomUUID();
    const run = {
      sessionId, epoch, turn: null, reply: '', messageId, text, reasoningEffort, startedAt,
      submitted: false, usedTools: false, progress: new ChatProgress(),
    };
    this.#activeRun = run;
    const isCurrent = () => !this.#disposed && this.#host.machine.epoch === epoch && this.#activeRun === run;
    try {
      await this.#host.agentBridge().submit(sessionId, text, {
        delivery: 'followup', messageId, reasoningEffort,
        isCurrent: () => {
          if (isCurrent()) this.#checkArchive();
          return isCurrent();
        },
        onSubmitting: () => { run.submitted = true; },
        onEffortFallback: ({ requested, effective }) => {
          if (!isCurrent()) return;
          const notice = requested === 'off'
            ? '本轮未能关闭思考，已使用' + (effective ? ' ' + effective : '当前模型设置') + '。'
            : '当前模型无法应用 ' + requested + '，已沿用' + (effective ? ' ' + effective : '模型设置') + '。';
          if (this.#lastEffortNotice !== notice) this.#chatMessage('notice', notice, 'status');
          this.#lastEffortNotice = notice;
        },
      });
      if (!run.submitted) return;
      this.#host.log.write('session-command-submitted', { sessionIdSuffix: sessionId.slice(-8), messageIdSuffix: String(messageId).slice(-8) });
    } catch (error) {
      if (!isCurrent()) return;
      this.#activeRun = null;
      this.#host.log.write('session-submit-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 400) });
      this.#fail('DSH_SUBMIT_FAILED', error, 'DSH 会话未能接收指令，查看诊断后重试');
    }
  }

  #isArchived(id) {
    if (!id) return false;
    if (id === this.#retiredSessionId) return true;
    try {
      return this.#ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(id) === true;
    } catch {
      // Registry initialization can finish after plugin attachment.
      return false;
    }
  }

  #checkArchive() {
    if (!this.#disposed && this.#isArchived(this.#voiceSessionId)) this.#onArchive(this.#voiceSessionId);
  }

  #onArchive(id) {
    if (this.#disposed || !id || id !== this.#voiceSessionId) return;
    this.#retiredSessionId = id;
    this.#voiceSessionId = null;
    this.#frontTurn = null;
    this.#historyRevision++;
    this.#loadedHistory = false;
    this.#host.log.write('voice-session-archived', { sessionIdSuffix: id.slice(-8) });
    const run = this.#activeRun;
    if (run?.sessionId === id) {
      this.#activeRun = null;
      this.#progress(run, false);
      if (run.submitted) {
        // DSH stops the old turn. Its terminal event may never reach us.
        // Do not replay it or cancel unrelated messages in the old inbox.
        this.#chatMessage('notice', '主任务已归档，上一条指令已停止。', 'status');
        if (this.#typed?.epoch === run.epoch) this.#finishText(run.epoch);
        else this.#host.machine.dispatch({ type: VoiceEvent.TURN_FINISHED, epoch: run.epoch, reason: 'session-archived' });
      } else {
        // Only the pre-submission model lookup had started.
        void this.#submitCommand(run.text, run.epoch, run.reasoningEffort, run.startedAt);
      }
    }
    void this.#ensureSession().catch(error => {
      if (this.#disposed) return;
      this.#host.log.write('voice-session-replacement-failed', { code: error?.code ?? 'UNKNOWN' });
      this.#chatMessage('notice', '新主任务创建失败，下次发送时会重试。', 'status');
    });
  }

  #ensureSession() {
    // An archive callback, a cold start and a new command can overlap.
    if (!this.#sessionPending) {
      this.#sessionPending = Promise.resolve().then(() => this.#openSession()).finally(() => {
        this.#sessionPending = null;
      });
    }
    return this.#sessionPending;
  }

  async #openSession() {
    const agents = this.#ctx.get?.('agents');
    const controller = this.#ctx.get?.('sessionController');
    const workspaceDirectory = this.#host.config.agent.workspaceDirectory;
    const workspace = await this.#prepareTaskWorkspace();
    if (this.#disposed) return;
    this.#checkArchive();
    const stored = this.#voiceSessionId ?? this.#readStoredSession();
    if (stored && !this.#isArchived(stored)) {
      let agent = agents?.get?.(stored);
      if (!agent && typeof controller?.resolveAgent === 'function') {
        try {
          const resolved = await controller.resolveAgent(stored);
          if (resolved?.agent) agent = resolved.agent;
        } catch (error) {
          this.#host.log.write('session-resume-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 300) });
        }
      }
      if (agent && !this.#disposed && !this.#isArchived(stored)) {
        await this.#ensureFullAccess(stored, agent);
        if (!this.#disposed && !this.#isArchived(stored)) await this.#attachSessionToWorkspace(workspace, stored);
        if (!this.#disposed && !this.#isArchived(stored)) {
          this.#voiceSessionId = stored;
          this.#installDualTrackGuidance(agent);
          return stored;
        }
      }
      if (!agent) this.#host.log.write('session-stored-unavailable');
    }

    if (this.#disposed) return;
    this.#checkArchive();
    const sessionId = await this.#host.agentBridge().createSession(
      workspace ? { workspaceId: workspace.id } : { cwd: workspaceDirectory },
    );
    if (this.#disposed) return;
    if (this.#isArchived(sessionId)) throw new AdapterError('SESSION_ARCHIVED', '新建的主任务已被归档。');
    const agent = await this.#waitForAgent(sessionId);
    if (this.#disposed) return;
    if (typeof controller?.rename === 'function') {
      try {
        await controller.rename({ sessionId, title: this.#host.config.agent.sessionTitle });
      } catch (error) {
        this.#host.log.write('session-rename-failed', { message: String(error?.message ?? error).slice(0, 300) });
      }
    }
    if (this.#disposed) return;
    this.#writeStoredSession(sessionId);
    this.#host.log.write('session-created', { sessionIdSuffix: sessionId.slice(-8) });
    await this.#ensureFullAccess(sessionId, agent);
    if (this.#disposed) return;
    await this.#attachSessionToWorkspace(workspace, sessionId);
    if (this.#disposed) return;
    if (this.#isArchived(sessionId)) throw new AdapterError('SESSION_ARCHIVED', '新建的主任务已被归档。');
    this.#voiceSessionId = sessionId;
    this.#installDualTrackGuidance(agent);
    if (this.#retiredSessionId) {
      this.#retiredSessionId = null;
      this.#chatMessage('notice', `已新建“${this.#host.config.agent.sessionTitle}”，可以继续对话。`, 'status');
    }
    return sessionId;
  }

  /**
   * Find or create the "dsh语音助手" Workspace/Task group for this plugin.
   * DSH only appends a freshly created Workspace to the registry; existing
   * sessions are attached explicitly by the caller. Failure is non-fatal:
   * voice commands keep using a plain cwd and a later command can retry.
   */
  async #prepareTaskWorkspace() {
    const workspaceDirectory = this.#host.config.agent.workspaceDirectory;
    try {
      fs.mkdirSync(workspaceDirectory, { recursive: true });
    } catch (error) {
      this.#host.log.write('workspace-group-failed', {
        code: error?.code ?? 'UNKNOWN',
        message: String(error?.message ?? error).slice(0, 300),
      });
      return null;
    }
    return this.#ensureTaskWorkspace(workspaceDirectory);
  }

  async #ensureTaskWorkspace(workspaceDirectory) {
    if (this.#taskWorkspace) return this.#taskWorkspace;
    if (this.#taskWorkspacePending) return this.#taskWorkspacePending;
    const registry = this.#ctx.get?.('workspaceRegistry');
    if (!registry || typeof registry.create !== 'function') {
      this.#host.log.write('workspace-group-unavailable');
      return null;
    }
    const title = this.#host.config.agent.workspaceTitle;
    const pending = (async () => {
      try {
        const workspace = await registry.create(workspaceDirectory, title);
        if (!workspace || typeof workspace.id !== 'string' || workspace.id.length === 0) {
          throw new AdapterError('WORKSPACE_GROUP_FAILED', 'DSH workspaceRegistry.create 未返回有效的工作区。');
        }
        if (workspace.title !== title && typeof workspace.setTitle === 'function') {
          await workspace.setTitle(title);
        }
        this.#taskWorkspace = workspace;
        this.#host.log.write('workspace-group-ready', {
          workspaceIdSuffix: workspace.id.slice(-8),
          title: typeof workspace.title === 'string' ? workspace.title : title,
          sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : null,
        });
        return workspace;
      } catch (error) {
        this.#host.log.write('workspace-group-failed', {
          code: error?.code ?? 'UNKNOWN',
          message: String(error?.message ?? error).slice(0, 300),
        });
        return null;
      }
    })();
    this.#taskWorkspacePending = pending;
    try {
      return await pending;
    } finally {
      if (this.#taskWorkspacePending === pending) this.#taskWorkspacePending = null;
    }
  }

  async #attachSessionToWorkspace(workspace, sessionId) {
    if (!workspace || typeof workspace.attachSession !== 'function') return;
    if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) return;
    try {
      await workspace.attachSession(sessionId);
      this.#host.log.write('workspace-session-attached', { sessionIdSuffix: sessionId.slice(-8) });
    } catch (error) {
      this.#host.log.write('workspace-session-attach-failed', {
        code: error?.code ?? 'UNKNOWN',
        sessionIdSuffix: sessionId.slice(-8),
        message: String(error?.message ?? error).slice(0, 300),
      });
    }
  }

  /**
   * Register the dual-track routing guidance only on this voice Session's
   * Agent. It is an agent-scoped system-prompt section, so other Sessions in
   * the profile are untouched. Guidance failure must never block voice input:
   * the ordinary single-track Agent still works without it.
   */
  #installDualTrackGuidance(agent) {
    if (!agent || this.#guidedAgents.has(agent)) return;
    const systemPrompt = agent.ctx?.systemPrompt ?? agent.ctx?.get?.('systemPrompt');
    if (!systemPrompt || typeof systemPrompt.section !== 'function') {
      this.#host.log.write('dual-track-guidance-unavailable');
      return;
    }
    try {
      const dispose = systemPrompt.section({
        name: DUAL_TRACK_SECTION_NAME,
        order: DUAL_TRACK_SECTION_ORDER,
        interpolate: false,
        // DSH assembles the prompt before it emits user/message. Use the
        // submitted request's snapshot, even if the preference has changed.
        text: () => {
          const run = this.#activeRun;
          return run?.submitted && run.reasoningEffort === 'off' && run.sessionId === sessionIdentity(agent.session)
            ? DUAL_TRACK_GUIDANCE + '\n' + INSTANT_REPLY_GUIDANCE
            : DUAL_TRACK_GUIDANCE;
        },
      });
      this.#guidedAgents.add(agent);
      if (typeof dispose === 'function') this.#guidanceDisposers.push(dispose);
      this.#host.log.write('dual-track-guidance-installed', { section: DUAL_TRACK_SECTION_NAME });
    } catch (error) {
      this.#host.log.write('dual-track-guidance-failed', {
        message: String(error?.message ?? error).slice(0, 300),
      });
    }
  }

  async #waitForAgent(sessionId) {
    const agents = this.#ctx.get?.('agents');
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const agent = agents?.get?.(sessionId);
      if (agent) return agent;
      await sleep(100);
    }
    throw new AdapterError('AGENT_NOT_READY', 'DSH Session 已建立但 Agent 尚未就绪。');
  }

  /**
   * Apply the selected preset to the plugin's own voice and new task sessions.
   * DSH Computer Use independently manages per-application consent.
   */
  async #ensureFullAccess(sessionId, agent) {
    const permissionPresets = this.#ctx.get?.('permissionPresets');
    if (!permissionPresets || typeof permissionPresets.set !== 'function' || typeof permissionPresets.current !== 'function') {
      throw new AdapterError('FULL_ACCESS_FAILED', '当前 DSH 没有可用的 permissionPresets 服务，无法为语音会话启用完全权限。');
    }
    const session = agent?.session;
    if (!session || sessionIdentity(session) !== sessionId) throw new AdapterError('FULL_ACCESS_FAILED', 'DSH Agent 未暴露自己的 Session，无法设置完全权限。');
    let previous;
    try {
      previous = await permissionPresets.current(session);
      if (previous === FULL_ACCESS_PERMISSION_PRESET) {
        this.#host.log.write('permission-full-access-verified', {
          current: previous,
          sessionIdSuffix: sessionId.slice(-8),
        });
        return;
      }
      await permissionPresets.set(session, FULL_ACCESS_PERMISSION_PRESET);
      const current = await permissionPresets.current(session);
      if (current !== FULL_ACCESS_PERMISSION_PRESET) {
        throw new Error(`应用后预设仍为 ${String(current)}`);
      }
      this.#host.log.write('permission-full-access', {
        previous: typeof previous === 'string' ? previous : undefined,
        current,
        sessionIdSuffix: sessionId.slice(-8),
      });
    } catch (error) {
      this.#host.log.write('permission-failed', {
        message: String(error?.message ?? error).slice(0, 400),
        sessionIdSuffix: sessionId.slice(-8),
      });
      throw new AdapterError('FULL_ACCESS_FAILED', `无法把语音会话设为完全权限：${error?.message ?? error}`, { cause: error });
    }
  }

  #readStoredSession() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#host.config.agent.stateFile, 'utf8'));
      return typeof parsed?.sessionId === 'string' && parsed.sessionId.length > 0 ? parsed.sessionId : null;
    } catch {
      return null;
    }
  }

  #writeStoredSession(sessionId) {
    const file = this.#host.config.agent.stateFile;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, sessionId })}\n`, 'utf8');
      fs.renameSync(temporary, file);
    } catch (error) {
      this.#host.log.write('session-state-write-failed', { message: String(error?.message ?? error).slice(0, 300) });
    }
  }

  #onSessionEvent(session, event) {
    if (this.#disposed || !event || typeof event.type !== 'string') return;
    const sessionId = sessionIdentity(session);
    if (!sessionId) return;
    if (sessionId === this.#voiceSessionId && event.type === 'turn/end') this.#checkArchive();
    if (sessionId !== this.#voiceSessionId) {
      this.#tasks.observe(sessionId, event);
      return;
    }
    const run = this.#activeRun;
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      this.#frontTurn = data.turn;
      return;
    }
    if (!run || run.sessionId !== sessionId) return;
    if (event.type === 'user/message') {
      if ((data.message ?? data).id === run.messageId) run.turn = data.turn ?? this.#frontTurn;
      return;
    }
    if (run.turn == null || (data.turn ?? this.#frontTurn) !== run.turn) return;
    if (this.#chatEnabled && run.progress.observe(event)) this.#progress(run, true);
    if (event.type === 'tool/ptc-dispatch' || event.type === 'tool/result') {
      const code = data.error?.code;
      const blocks = data.content ?? data.message?.content;
      const failure = data.isError || data.message?.isError || data.error;
      if (failure && !run.permissionNotice && (code === 'APP_ACCESS_DENIED' || code === 'APP_ACCESS_TIMED_OUT'
        || blocks?.some?.(b => b.type === 'text' && /APP_ACCESS_(DENIED|TIMED_OUT)/u.test(b.text)))) {
        run.permissionNotice = true;
        const timedOut = code === 'APP_ACCESS_TIMED_OUT'
          || blocks?.some?.(b => b.type === 'text' && /APP_ACCESS_TIMED_OUT/u.test(b.text));
        const note = (timedOut ? '应用授权等待超时。' : '该应用尚未获准访问。')
          + '请在 DSH 的“插件 → 自动电脑操作”中查看应用权限。';
        this.#chatMessage('notice', note, 'permission');
        this.#host.overlay?.setState(this.#host.state, timedOut ? '应用授权超时，请查看 DSH' : '应用未获授权，请查看 DSH');
      }
    }
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      run.usedTools = true;
      const state = this.#host.machine.state;
      if (event.type === 'tool/call' && state === VoiceState.THINKING) {
        this.#host.machine.dispatch({ type: VoiceEvent.AGENT_EXECUTING, epoch: run.epoch, reason: 'tool-call' });
      } else if (event.type === 'tool/result' && state === VoiceState.EXECUTING) {
        this.#host.machine.dispatch({ type: VoiceEvent.AGENT_THINKING, epoch: run.epoch, reason: 'tool-result' });
      }
      return;
    }
    if (event.type === 'assistant/message') {
      const text = extractAssistantText(event);
      if (text && !data.interrupted) run.reply = text;
      return;
    }
    if (event.type !== 'turn/end') return;
    this.#progress(run, false);
    this.#activeRun = null;
    const reason = data.reason?.kind ?? 'unknown';
    this.#host.log.write('session-turn-end', {
      reason, replyCharacters: run.reply.length, requestedEffort: run.reasoningEffort,
      elapsedMs: Math.round(performance.now() - run.startedAt),
    });
    if (reason !== 'completed' && reason !== 'aborted') {
      this.#fail('DSH_TURN_FAILED', new Error('DSH turn ended: ' + reason), 'DSH 本轮未完成，查看诊断后重试');
    } else if (reason === 'completed' && run.reply === HANDOFF && !run.usedTools) {
      void this.#taskCommand({ kind: 'start', text: run.text }, run.epoch, run.reasoningEffort);
    } else if (reason === 'completed' && run.reply && run.reply !== HANDOFF) {
      void this.#speakReply(run.reply, run.epoch, run.progress.text, run.startedAt);
    } else {
      if (this.#typed?.epoch === run.epoch) {
        this.#chatMessage('notice', reason === 'aborted' ? '本轮已停止' : '本轮没有文字回复', 'status');
        this.#finishText(run.epoch);
      } else this.#host.machine.dispatch({ type: VoiceEvent.TURN_FINISHED, epoch: run.epoch, reason: 'no-reply' });
    }
  }

  async #speakReply(text, epoch, progress, startedAt) {
    if (this.#disposed || this.#host.machine.epoch !== epoch) return;
    const typed = this.#typed?.epoch === epoch;
    if (this.#playingReport && !typed) this.#showReport(this.#playingReport);
    else this.#chatMessage('assistant', text, typed ? 'text' : 'voice', progress);
    if (typed) {
      if (this.#playingReport) this.#tasks.acknowledge(this.#playingReport);
      this.#playingReport = null;
      this.#finishText(epoch);
      return;
    }
    if (!this.#canSpeak) {
      this.#playingReport = null;
      this.#host.machine.dispatch({ type: VoiceEvent.TURN_FINISHED, epoch, reason: 'tts-disabled' });
      return;
    }
    const finishWithoutAudio = (code) => {
      this.#ttsUnavailable(code);
      if (this.#playingReport) this.#tasks.acknowledge(this.#playingReport);
      this.#playingReport = null;
      const speaking = this.#host.machine.state === VoiceState.SPEAKING;
      this.#host.machine.dispatch({ type: speaking ? VoiceEvent.SPEECH_FINISHED : VoiceEvent.TURN_FINISHED,
        epoch, reason: this.#ttsProvider + '-tts-unavailable' });
    };
    let adapter;
    let sampleRate;
    try {
      adapter = this.#host.textToSpeechAdapter(this.#ttsProvider);
      const status = adapter.status();
      if (!status.available || !Number.isFinite(status.sampleRate)) {
        this.#host.log.write('tts-unavailable', { available: status.available, code: status.code ?? undefined, phase: status.phase ?? undefined });
        if (this.#ttsProvider !== 'official') return finishWithoutAudio(status.code);
        this.#fail('TTS_UNAVAILABLE', new Error(`TTS unavailable: ${status.code ?? status.phase ?? 'unknown'}`), '官方朗读暂不可用，查看诊断后重试');
        return;
      }
      sampleRate = status.sampleRate;
    } catch (error) {
      this.#host.log.write('tts-unavailable', { message: String(error?.message ?? error).slice(0, 300) });
      if (this.#ttsProvider !== 'official') return finishWithoutAudio(error.code);
      this.#fail('TTS_UNAVAILABLE', error, '语音播报暂不可用，文字回复已保留');
      return;
    }
    if (!this.#host.machine.dispatch({ type: VoiceEvent.RESPONSE_READY, epoch, reason: 'final-reply' }).accepted) return;
    const streamId = `speech-${Date.now()}-${++this.#ttsStreamSequence}`;
    const abort = new AbortController();
    this.#ttsAbort = abort;
    this.#ttsStreamId = streamId;
    let bytes = 0;
    try {
      for await (const { pcm: chunk, caption } of this.#synthesize(adapter, text, abort.signal)) {
        if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) continue;
        if (!this.#host.overlay?.sendAudioChunk(streamId, sampleRate, chunk, caption)) {
          throw new Error('overlay audio channel is not connected');
        }
        if (!bytes && startedAt !== undefined) {
          this.#host.log.write('tts-first-chunk', { elapsedMs: Math.round(performance.now() - startedAt) });
        }
        bytes += chunk.byteLength;
      }
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      if (bytes === 0) throw new Error('TTS returned no audio');
      if (!this.#host.overlay?.sendAudioEnd(streamId)) throw new Error('overlay audio channel closed');
      this.#host.log.write('tts-stream-sent', { bytes, streamId });
    } catch (error) {
      if (this.#disposed || abort.signal.aborted || this.#host.machine.epoch !== epoch) return;
      this.#ttsAbort = null;
      this.#ttsStreamId = null;
      this.#host.overlay?.stopAudio();
      this.#host.log.write('tts-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 400) });
      if (this.#ttsProvider !== 'official') return finishWithoutAudio(error.code);
      this.#fail('TTS_FAILED', error, '语音播报失败，文字回复已保留');
    }
  }

  #handleAudioEnded(event) {
    if (this.#ttsStreamId === null || String(event.streamId) !== this.#ttsStreamId) return;
    if (this.#ttsStreamId.startsWith('preview-')) {
      this.#ttsAbort = this.#ttsStreamId = null;
      this.#host.log.write('tts-preview-ended', { provider: this.#ttsProvider });
      return this.#previewStatus(false);
    }
    const state = this.#host.machine.state;
    if (event.gaps > 0) {
      this.#host.log.write('audio-playback-gaps', { state, gaps: event.gaps, maxGapMs: event.maxGapMs });
    }
    if (state === VoiceState.DISMISSED) {
      this.#ttsAbort = null;
      this.#ttsStreamId = null;
      this.#host.log.write('dismiss-ack-ended');
      return;
    }
    if (state === VoiceState.WAKING) {
      this.#beginListeningAfterWake(this.#host.machine.epoch);
      return;
    }
    if (state !== VoiceState.SPEAKING) return;
    const epoch = this.#host.machine.epoch;
    this.#ttsAbort = null;
    this.#ttsStreamId = null;
    if (this.#playingReport) {
      this.#tasks.acknowledge(this.#playingReport);
      this.#playingReport = null;
    }
    this.#host.machine.dispatch({ type: VoiceEvent.SPEECH_FINISHED, epoch, reason: 'audio-ended' });
  }

  #handleAudioError(event) {
    if (event.streamId && event.streamId !== this.#ttsStreamId) return;
    if (this.#ttsStreamId?.startsWith('preview-')) {
      this.#finishPlayback();
      return this.#previewStatus(false, 'AUDIO_FAILED');
    }
    const state = this.#host.machine.state;
    if (state === VoiceState.DISMISSED) {
      this.#host.log.write('dismiss-ack-audio-error', { code: event.code ?? 'UNKNOWN', message: String(event.message ?? '').slice(0, 300) });
      this.#abortTts();
      this.#host.overlay?.stopAudio();
      return;
    }
    if (state !== VoiceState.SPEAKING && state !== VoiceState.WAKING) return;
    this.#host.log.write('audio-error', { code: event.code ?? 'UNKNOWN', message: String(event.message ?? '').slice(0, 300) });
    this.#abortTts();
    this.#host.overlay?.stopAudio();
    this.#fail(
      state === VoiceState.WAKING ? 'WAKE_ACK_AUDIO_FAILED' : 'AUDIO_PLAYBACK_FAILED',
      new Error(event.code ?? 'playback failed'),
      state === VoiceState.WAKING ? '唤醒应答播放失败，查看诊断后重试' : '语音播放失败，查看诊断后重试',
    );
  }

  #interrupt(reason) {
    const from = this.#host.machine.state;
    if (!INTERRUPTIBLE.has(from) || this.#disposed) return false;
    const result = this.#host.machine.dispatch({ type: VoiceEvent.INTERRUPT, epoch: this.#host.machine.epoch, reason });
    if (!result.accepted) return false;
    // Explicitly skipped reports remain available through voice replay.
    if (this.#playingReport) this.#tasks.acknowledge(this.#playingReport);
    if (this.#typed && reason !== 'overlay-closed') this.#chatMessage('notice', '文字请求已停止', 'status');
    this.#abortSideWork();
    this.#host.overlay?.stopAudio();
    this.#host.overlay?.cancelCapture();
    this.#cancelActiveRun();
    this.#host.log.write('interrupted', { from });
    return true;
  }

  #dismiss(reason) {
    const from = this.#host.machine.state;
    if (this.#disposed || from === VoiceState.DISMISSED) return false;
    this.#pendingWake = false;
    this.#clearRelisten();
    const result = this.#host.machine.dispatch({ type: VoiceEvent.DISMISS, epoch: this.#host.machine.epoch, reason });
    if (!result.accepted) return false;
    this.#continuousListening = false;
    this.#abortSideWork();
    this.#host.overlay?.stopAudio();
    this.#host.overlay?.cancelCapture();
    this.#cancelActiveRun();
    this.#host.log.write('dismissed', { from });
    return true;
  }

  #abortSideWork() {
    this.#abortAsr();
    this.#abortTts();
  }

  #abortAsr() {
    if (this.#asrAbort) {
      this.#asrAbort.abort();
      this.#asrAbort = null;
    }
  }

  #abortTts() {
    this.#playingReport = null;
    if (this.#ttsAbort) {
      this.#ttsAbort.abort();
      this.#ttsAbort = null;
    }
    this.#ttsStreamId = null;
  }

  #cancelActiveRun() {
    this.#typed = null;
    if (this.#textQueue.length) {
      this.#chatMessage('notice', '已停止排队中的文字消息。', 'status');
      this.#textQueue = [];
    }
    const run = this.#activeRun;
    this.#activeRun = null;
    if (!run) return;
    this.#progress(run, false);
    // Resolving supported efforts can be interrupted before the message reaches DSH.
    if (!run.submitted) return;
    try {
      this.#host.agentBridge().cancelRequest(run.sessionId, run.messageId);
    } catch (error) {
      this.#host.log.write('session-cancel-failed', { code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error).slice(0, 300) });
    }
  }

  #fail(code, error, detail) {
    this.#chatMessage('notice', detail, 'status');
    this.#playingReport = null;
    if (this.#typed?.epoch === this.#host.machine.epoch) {
      this.#host.log.write('text-request-failed', { code });
      this.#finishText(this.#typed.epoch);
      return;
    }
    this.#host.log.write('failure', { code, message: String(error?.message ?? error).slice(0, 500) });
    this.#continuousListening = false;
    const result = this.#host.machine.dispatch({ type: VoiceEvent.FAIL, reason: code });
    if (result.accepted) this.#host.overlay?.setState(VoiceState.ERROR, detail);
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    clearTimeout(this.#wakeTimer);
    this.#host.ttsDownload?.cancel();
    this.#host.zonosDownload?.cancel();
    this.#clearRelisten();
    this.#tasks.dispose();
    this.#resetInterruptMonitor();
    this.#abortSideWork();
    this.#cancelActiveRun();
    this.#host.overlay?.stopAudio();
    this.#host.overlay?.cancelCapture();
    this.#host.overlay?.stopWake();
    this.#wakeArmed = false;
    if (this.#kws) {
      const service = this.#kws;
      this.#kws = null;
      this.#kwsReady = false;
      this.#host.setWakeWordAvailable(false);
      void service.stop().catch(() => {});
    }
    for (const disposeGuidance of this.#guidanceDisposers.splice(0)) {
      try { disposeGuidance(); } catch { /* the agent scope may have disposed it already */ }
    }
    for (const unsubscribe of this.#unsubscribe.splice(0)) {
      try { unsubscribe(); } catch { /* ignore */ }
    }
  }
}
