import { AdapterError } from './errors.js';

const RECORDABLE_PHASES = new Set(['ready', 'standby', 'waking']);

const FAILURE_MESSAGES = Object.freeze({
  PROVIDER_NOT_FOUND: '未找到指定的本地语音识别 Provider。请确认官方语音输入 Bundle 及 sensevoice-local 已注册。',
  PROVIDER_NOT_LOCAL: '指定 Provider 不是本机识别器，已拒绝发送音频。请检查 asr.providerId 的配置。',
  PROVIDER_NOT_READY: '本地 SenseVoice Provider 尚未就绪；请先在 DSH 的语音输入页面完成本地模型准备。',
});

/**
 * Thin, provider-pinned adapter over the official experimental speech-to-text
 * registry (`ctx.speechToText` in DSH 0.3.0-rc.4).
 *
 * Privacy invariant: this adapter never calls the registry with `auto`, never
 * accepts a cloud provider, and offers no fallback. It passes the in-memory
 * WAV bytes straight to the explicitly named host-local provider.
 */
export class OfficialSpeechToTextAdapter {
  constructor({ service, providerId = 'sensevoice-local', language = 'zh' } = {}) {
    if (
      !service
      || typeof service.snapshot !== 'function'
      || typeof service.resolve !== 'function'
      || typeof service.transcribe !== 'function'
    ) {
      throw new AdapterError('INVALID_ADAPTER', '官方 speechToText 服务需要 snapshot/resolve/transcribe 方法。');
    }
    if (typeof providerId !== 'string' || providerId.trim().length === 0) {
      throw new AdapterError('INVALID_ADAPTER', 'asr.providerId 必须是非空字符串。');
    }
    if (providerId === 'auto') {
      throw new AdapterError('PROVIDER_NOT_ALLOWED', '拒绝 auto 路由：自动顺序可能选择云端 ASR，本插件只允许显式本机 Provider。');
    }
    if (typeof language !== 'string' || language.trim().length === 0) {
      throw new AdapterError('INVALID_ADAPTER', 'asr.language 必须是非空字符串。');
    }
    this.service = service;
    this.providerId = providerId;
    this.language = language;
  }

  /**
   * A side-effect-free readiness observation based on the official snapshot.
   * Does not prepare, download, or load a provider.
   */
  status() {
    const snapshot = this.service.snapshot();
    const provider = snapshot?.providers?.find((item) => item.id === this.providerId);
    if (!provider) {
      return Object.freeze({ available: false, code: 'PROVIDER_NOT_FOUND', providerId: this.providerId });
    }
    if (provider.location !== 'host-local') {
      return Object.freeze({
        available: false,
        code: 'PROVIDER_NOT_LOCAL',
        providerId: this.providerId,
        location: provider.location ?? 'unknown',
      });
    }
    const phase = provider.preparation?.phase ?? 'unknown';
    if (!RECORDABLE_PHASES.has(phase)) {
      return Object.freeze({ available: false, code: 'PROVIDER_NOT_READY', providerId: this.providerId, phase });
    }
    return Object.freeze({
      available: true,
      providerId: this.providerId,
      location: 'host-local',
      phase,
    });
  }

  // SenseVoice parks its worker while idle. Only restart a verified, cached
  // recognizer. Preparing an unconfigured provider could start a download.
  async warmup() {
    if (this.providerId !== 'sensevoice-local' || typeof this.service.prepare !== 'function') return;
    const status = this.status();
    if (status.available && status.phase === 'standby') await this.service.prepare(this.providerId);
  }

  /**
   * @param {Uint8Array} audio canonical in-memory recording (WAV bytes for the official provider)
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<string>} final transcript only; durations stay with the caller if needed
   */
  async transcribe(audio, options = {}) {
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0) {
      throw new AdapterError('INVALID_AUDIO', 'transcribe 需要一个非空的 Uint8Array（官方 Provider 接受 WAV 字节）。');
    }

    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();

    const status = this.status();
    if (!status.available) {
      throw new AdapterError(status.code, FAILURE_MESSAGES[status.code] ?? '语音识别 Provider 当前不可用。', { details: status });
    }

    const spec = this.service.resolve({
      audio,
      providerId: this.providerId,
      language: this.language,
    });
    // Re-check the resolved provider, not just the snapshot: never hand audio
    // to a cloud implementation through a misconfigured/registry race.
    if (
      spec?.provider?.info?.id !== this.providerId
      || spec?.provider?.info?.location !== 'host-local'
    ) {
      throw new AdapterError('PROVIDER_NOT_LOCAL', FAILURE_MESSAGES.PROVIDER_NOT_LOCAL);
    }

    let result;
    try {
      result = await this.service.transcribe(spec, signal);
    } catch (cause) {
      // Callers may abort with a custom reason; in that case the thrown value
      // need not be named AbortError. Preserve cancellation in both forms.
      if (signal.aborted || cause?.name === 'AbortError') throw cause;
      throw new AdapterError('TRANSCRIPTION_FAILED', `本地 SenseVoice 识别失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    if (!result || typeof result.text !== 'string') {
      throw new AdapterError('INVALID_TRANSCRIPT', '语音识别服务返回了无效结果（缺少 text）。');
    }
    return result.text;
  }
}
