import { DEFAULT_WAKE_WORDS, DEFAULT_INTERRUPT_WORDS, DEFAULT_DISMISS_WORDS } from './control-phrases.js';

export const PHRASE_LABELS = Object.freeze({
  wakeWords: '唤醒词', interruptWords: '打断词', dismissWords: '退下词',
});
export const DEFAULT_PHRASES = Object.freeze({
  wakeWords: DEFAULT_WAKE_WORDS, interruptWords: DEFAULT_INTERRUPT_WORDS, dismissWords: DEFAULT_DISMISS_WORDS,
});

export function parsePhraseSettings(input) {
  const seen = new Map();
  const result = {};
  for (const [key, label] of Object.entries(PHRASE_LABELS)) {
    const raw = input?.[key];
    const items = typeof raw === 'string' ? raw.split(/[,，、;；\n\r]+/u) : raw;
    if (!Array.isArray(items) || items.some(item => typeof item !== 'string')) throw Error(label + '格式无效');
    const words = items.map(item => item.trim()).filter(Boolean);
    if (!words.length) throw Error(label + '至少保留一个短语');
    if (words.length > 32) throw Error(label + '最多支持 32 个短语');
    for (const word of words) {
      if (word.length > 24 || !/^[\u3400-\u4dbf\u4e00-\u9fff]+$/u.test(word)) {
        throw Error(label + '请使用中文，每个短语最多 24 字');
      }
      const other = seen.get(word);
      if (other) throw Error(other === label ? label + '里有重复的“' + word + '”'
        : other + '和' + label + '不能同时使用“' + word + '”');
      seen.set(word, label);
    }
    result[key] = Object.freeze(words);
  }
  return Object.freeze(result);
}

// KWS can recognize a shorter configured prefix before the speaker finishes
// the longer variant. Only strip a suffix of that particular matched prefix.
export function afterInterrupt(text, words, matched, match) {
  const prefixes = [...words];
  if (matched) {
    for (const phrase of words) {
      if (phrase.startsWith(matched) && phrase.length > matched.length) prefixes.push(phrase.slice(matched.length));
    }
  }
  const value = text.trim();
  const hit = prefixes.sort((a, b) => b.length - a.length).find(word => {
    if (value.startsWith(word)) return true;
    if (value.length < word.length) return false;
    const head = value.slice(0, word.length);
    return /^[\u3400-\u4dbf\u4e00-\u9fff]+$/u.test(head) && match?.(head, 0).action === 'interrupt';
  });
  return hit ? value.slice(hit.length).replace(/^[，,。！!、\s]+/u, '') : value;
}
