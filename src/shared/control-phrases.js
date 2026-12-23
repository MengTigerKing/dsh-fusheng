/**
 * Control-word classification is deliberately pure and conservative:
 * only a whole utterance that equals a configured phrase is treated as a
 * control. A sentence that merely contains the phrase remains ordinary text.
 */
export const DEFAULT_WAKE_WORDS = Object.freeze([
  '大肥鱼',
  '你好鲸鱼',
  '你好金鱼',
  '你好大肥鱼',
  '你好大飞鱼',
]);
export const DEFAULT_INTERRUPT_WORDS = Object.freeze(['打断一下', '打断', '闭嘴', '稍等']);
export const DEFAULT_DISMISS_WORDS = Object.freeze(['你退下吧', '退下吧', '退一下吧', '退下', '退一下', '你退一下', '你退下']);

/**
 * Used only for comparisons. Do not submit this form as the chat message.
 * @param {unknown} text
 * @returns {string}
 */
export function normalizeForMatching(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u200b-\u200d\u2060\ufeff]+/gu, '')
    .replace(/[\p{P}\p{S}]+/gu, '');
}

/**
 * @param {{
 *   wakeWords?: readonly string[],
 *   interruptWords?: readonly string[],
 *   dismissWords?: readonly string[],
 * }} [phrases]
 */
export function createUtteranceClassifier(phrases = {}) {
  const wake = new Set(
    (phrases.wakeWords ?? DEFAULT_WAKE_WORDS).map(normalizeForMatching).filter(Boolean),
  );
  const interrupt = new Set(
    (phrases.interruptWords ?? DEFAULT_INTERRUPT_WORDS).map(normalizeForMatching).filter(Boolean),
  );
  const dismiss = new Set(
    (phrases.dismissWords ?? DEFAULT_DISMISS_WORDS).map(normalizeForMatching).filter(Boolean),
  );

  return function classifyUtterance(text) {
    if (typeof text !== 'string') {
      throw new TypeError('classifyUtterance expects a string');
    }
    const original = text.trim();
    const normalized = normalizeForMatching(original);
    if (!normalized) return Object.freeze({ kind: 'empty' });
    if (interrupt.has(normalized)) {
      return Object.freeze({ kind: 'control', action: 'interrupt' });
    }
    if (dismiss.has(normalized)) {
      return Object.freeze({ kind: 'control', action: 'dismiss' });
    }
    if (wake.has(normalized)) return Object.freeze({ kind: 'wake' });
    return Object.freeze({ kind: 'command', text: original });
  };
}

/**
 * Convenience wrapper for one-off classification.
 * @param {string} text
 * @param {Parameters<typeof createUtteranceClassifier>[0]} [phrases]
 */
export function classifyUtterance(text, phrases) {
  return createUtteranceClassifier(phrases)(text);
}
