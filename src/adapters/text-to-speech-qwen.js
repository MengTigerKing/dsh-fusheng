import { on } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AdapterError } from './errors.js';
import { isQwenKeyError, QWEN_KEY_ERRORS } from '../shared/qwen-key-errors.js';

export class QwenTextToSpeechAdapter {
  configured = false;
  keyError;
  constructor(overlay) { this.overlay = overlay; }
  get unavailableCode() {
    return isQwenKeyError(this.keyError) ? this.keyError : 'QWEN_KEY_MISSING';
  }
  status() {
    return {
      available: this.configured, providerId: 'qwen3-tts-flash-realtime', location: 'cloud',
      sampleRate: 24000, encoding: 'pcm-s16le', code: this.configured ? undefined : this.unavailableCode,
    };
  }
  async *synthesize(text, { signal, speed } = {}) {
    signal?.throwIfAborted();
    if (!this.configured) throw new AdapterError(this.unavailableCode, QWEN_KEY_ERRORS[this.unavailableCode]);
    const overlay = this.overlay();
    if (!overlay) throw new AdapterError('QWEN_FAILED', '悬浮窗已关闭。');
    const id = randomUUID();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const responses = on(overlay, 'qwen-audio', { signal: controller.signal, close: ['closed'] });
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(abort, 45000);
    };
    try {
      if (!overlay.send({ type: 'qwen-speak', text, id, speed })) throw new AdapterError('QWEN_NETWORK', '无法连接悬浮窗。');
      arm();
      for await (const [part] of responses) {
        if (part.id !== id) continue;
        signal?.throwIfAborted();
        if (part.code) throw new AdapterError(part.code, '千问语音合成失败。');
        if (part.done) return;
        arm();
        yield Buffer.from(part.pcm, 'base64');
      }
      throw new AdapterError('QWEN_NETWORK', '悬浮窗连接中断。');
    } catch (error) {
      signal?.throwIfAborted();
      if (controller.signal.aborted) throw new AdapterError('QWEN_TIMEOUT', '千问合成超时。');
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      await responses.return();
      overlay.send({ type: 'qwen-cancel', id });
    }
  }
}
