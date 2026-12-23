import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pinyin } from 'pinyin-pro';
import { normalizeForMatching, createUtteranceClassifier } from '../shared/control-phrases.js';
import { parsePhraseSettings, PHRASE_LABELS } from '../shared/phrase-settings.js';

function soundOf(word) {
  return pinyin(word, { toneType: 'symbol', type: 'array' }).join(' ');
}

// ASR may add a few spoken syllables around a keyword. Compare only
// contiguous spans and count the padding on both sides together.
const MAX_EXTRA = 3;

export function voiceMatcher(phrases) {
  const exact = createUtteranceClassifier(phrases);
  const bySound = new Map();
  const lengths = new Set();
  for (const [key, words] of Object.entries(phrases)) {
    for (const word of words) {
      // The original 你退下吧 / 你退下 / 你退一下 aliases already contain
      // one extra character. Keep them in the KWS and exact-match lists.
      if (key === 'dismissWords' && ['你退下吧', '你退下', '你退一下'].includes(word)
          && words.includes(word.slice(1))) continue;
      bySound.set(soundOf(word), exact(word));
      lengths.add(word.length);
    }
  }
  return (text, maxExtra = MAX_EXTRA) => {
    const result = exact(text);
    if (result.kind !== 'command') return result;
    const chars = Array.from(normalizeForMatching(text));
    // Prefer the longest match, including a homophone of the whole phrase.
    for (let extra = 0; extra <= maxExtra; extra++) {
      const size = chars.length - extra;
      if (!lengths.has(size)) continue;
      let chosen;
      for (let start = 0; start <= extra; start++) {
        const part = chars.slice(start, start + size).join('');
        if (!/^[\u3400-\u4dbf\u4e00-\u9fff]+$/u.test(part)) continue;
        const hit = bySound.get(soundOf(part));
        if (!hit) continue;
        // Two equally strong but incompatible controls must not pick a
        // winner based on which phrase happened to be configured first.
        if (chosen && (chosen.kind !== hit.kind || chosen.action !== hit.action)) return result;
        chosen = hit;
      }
      if (chosen) return chosen;
    }
    return result;
  };
}

export function validatePhrases(input) {
  const phrases = parsePhraseSettings(input);
  const sounds = new Map();
  for (const [key, words] of Object.entries(phrases)) {
    for (const word of words) {
      const sound = soundOf(word);
      const other = sounds.get(sound);
      if (other && other.key !== key) throw Error(PHRASE_LABELS[other.key] + '“' + other.word
        + '”与' + PHRASE_LABELS[key] + '“' + word + '”同音，请换一个');
      sounds.set(sound, { key, word });
    }
  }
  return phrases;
}

export class PhraseStore {
  constructor(config) {
    this.file = path.join(path.dirname(config.agent.stateFile), 'voice-phrases.json');
    this.defaults = {
      wakeWords: config.wake.words,
      interruptWords: config.controls.interrupt,
      dismissWords: config.controls.dismiss,
    };
  }

  read() {
    if (!fs.existsSync(this.file)) return this.defaults;
    const { version, phrases } = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (version !== 1) throw Error('无法读取此版本的语音词表');
    return validatePhrases(phrases);
  }

  save(phrases) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, phrases }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.file);
    } finally {
      try { fs.unlinkSync(temp); } catch { /* renamed or not created */ }
    }
  }
}
