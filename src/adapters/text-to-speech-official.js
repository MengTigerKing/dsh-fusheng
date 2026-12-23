import { AdapterError } from './errors.js';

/**
 * Adapter over the official speech synthesis registry (`ctx.textToSpeech`).
 * It is provider-neutral: DSH's configured official provider owns voices,
 * authentication, network access, quotas and classified synthesis errors.
 * No credential is read, copied, logged or stored here.
 *
 * The current official provider in the installed read-aloud bundle is the
 * DeepSeek cloud TTS (`deepseek-tts`). Using it sends the spoken text to that
 * configured official provider. No old local Matcha TTS is bundled.
 */
export class OfficialTextToSpeechAdapter {
  constructor({ service } = {}) {
    if (
      !service
      || typeof service.snapshot !== 'function'
      || typeof service.resolve !== 'function'
      || typeof service.synthesize !== 'function'
    ) {
      throw new AdapterError('INVALID_ADAPTER', '官方 textToSpeech 服务需要 snapshot/resolve/synthesize 方法。');
    }
    this.service = service;
  }

  /** Read provider selection/availability without triggering synthesis. */
  status() {
    const snapshot = this.service.snapshot();
    const provider = snapshot?.providers?.find((item) => item.id === snapshot.selected);
    if (!provider) {
      return Object.freeze({ available: false, code: 'PROVIDER_NOT_FOUND', providerId: snapshot?.selected ?? null });
    }
    const phase = provider.availability?.phase ?? 'unknown';
    return Object.freeze({
      available: phase === 'ready',
      providerId: provider.id,
      location: provider.location,
      phase,
      voice: provider.voice,
      sampleRate: provider.audio?.sampleRate,
      encoding: provider.audio?.encoding,
    });
  }

  /**
   * Stream the configured official provider's audio. The adapter deliberately
   * does not retry, buffer to disk, log text, or pick a fallback provider.
   *
   * @param {string} text plain text to speak
   * @param {{signal?: AbortSignal}} [options] cancellation from the playback layer
   * @returns {AsyncGenerator<Uint8Array>} provider chunks in playback order
   */
  async *synthesize(text, options = {}) {
    if (typeof text !== 'string') throw new AdapterError('INVALID_TEXT', 'synthesize 需要纯文本字符串。');
    if (text.trim().length === 0) return;

    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const spec = this.service.resolve({ text });
    for await (const chunk of this.service.synthesize(spec, signal)) {
      if (!(chunk instanceof Uint8Array)) {
        throw new AdapterError('INVALID_AUDIO_CHUNK', '官方 TTS 服务返回了非 Uint8Array 的音频分块。');
      }
      yield chunk;
    }
  }
}
