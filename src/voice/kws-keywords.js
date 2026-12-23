import fs from 'node:fs';
import { pinyin } from 'pinyin-pro';

/**
 * Mandarin keyword lines for sherpa-onnx KeywordSpotter. The local KWS model's
 * tokens include tone-marked pinyin finals plus initials; pinyin-pro supplies
 * the syllable spellings. Only the configured Chinese keyword text goes into
 * this file — never microphone audio or user speech.
 */
const INITIALS = Object.freeze([
  'zh', 'ch', 'sh',
  'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h',
  'j', 'q', 'x', 'r', 'z', 'c', 's', 'y', 'w',
]);

export function loadKwsTokens(tokensFile) {
  const tokens = new Set();
  for (const line of fs.readFileSync(tokensFile, 'utf8').split(/\r?\n/)) {
    const token = line.trim().split(/\s+/)[0];
    if (token && !token.startsWith('<')) tokens.add(token);
  }
  return tokens;
}

export function splitPinyinSyllable(syllable, tokens) {
  for (const initial of INITIALS) {
    if (!syllable.startsWith(initial)) continue;
    const final = syllable.slice(initial.length);
    if (final.length > 0 && tokens.has(initial) && tokens.has(final)) return [initial, final];
  }
  if (tokens.has(syllable)) return [syllable];
  throw new Error(`KWS token set cannot spell syllable "${syllable}"`);
}

/** @param {string} phrase @param {Set<string>} tokens */
export function tokenizeKeyword(phrase, tokens) {
  if (typeof phrase !== 'string') throw new TypeError('wake phrase must be a string');
  const text = phrase.trim();
  if (text.length === 0) throw new Error('wake phrase is empty');
  if (!/^[\u3400-\u4dbf\u4e00-\u9fff]+$/.test(text)) {
    throw new Error('KWS keyword must be Chinese Han characters only');
  }
  const display = text.replace(/\s+/g, '_');
  const syllables = pinyin(text, { toneType: 'symbol', type: 'array' });
  const keywordTokens = [];
  for (const syllable of syllables) keywordTokens.push(...splitPinyinSyllable(syllable, tokens));
  return `${keywordTokens.join(' ')} @${display}`;
}

/** @param {readonly string[]} phrases @param {Set<string>} tokens */
export function buildKeywordLines(phrases, tokens) {
  const lines = [];
  const seen = new Set();
  for (const phrase of phrases) {
    const text = phrase.trim();
    if (seen.has(text)) continue;
    seen.add(text);
    lines.push(tokenizeKeyword(text, tokens));
  }
  return lines;
}
