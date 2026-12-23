import path from 'node:path';
import { dshHome, voiceDirectory, kwsDirectory } from './data-paths.js';
import {
  DEFAULT_DISMISS_WORDS,
  DEFAULT_INTERRUPT_WORDS,
  DEFAULT_WAKE_WORDS,
  normalizeForMatching,
} from './control-phrases.js';

// Match the bundled SenseVoice provider's dataRoot, including DSH_HOME
// overrides and redirected .dsh directories on existing installations.
const senseVoiceModels = path.join(dshHome, 'speech-to-text', 'sensevoice', 'models');

const RAW_DEFAULTS = {
  wake: {
    enabled: true,
    words: [...DEFAULT_WAKE_WORDS],
    assetDirectory: kwsDirectory,
    chunkSize: 8,
    threshold: 0.25,
    score: 1,
    cooldownMs: 1500,
  },
  controls: {
    interrupt: [...DEFAULT_INTERRUPT_WORDS],
    dismiss: [...DEFAULT_DISMISS_WORDS],
  },
  audio: {
    sampleRateHz: 16000,
    channels: 1,
    encoding: 'pcm-s16le',
    endSilenceMs: 1500,
    maxUtteranceMs: 60000,
    silenceRmsThreshold: 0.012,
  },
  asr: {
    providerId: 'sensevoice-local',
    language: 'zh',
    localModelDirectory: path.join(senseVoiceModels, 'sensevoice-onnx'),
    localVadModelPath: path.join(senseVoiceModels, 'silero', 'silero_vad.onnx'),
  },
  tts: {
    enabled: true,
  },
  agent: {
    sessionTitle: 'DSH 语音助手',
    workspaceTitle: 'dsh语音助手',
    workspaceDirectory: path.join(voiceDirectory, 'workspace'),
    stateFile: path.join(voiceDirectory, 'state.json'),
  },
  overlay: {
    enabled: true,
    autoStart: true,
    userDataDirectory: path.join(voiceDirectory, 'overlay-profile'),
  },
};

const SECTION_KEYS = Object.freeze({
  wake: ['enabled', 'words', 'assetDirectory', 'chunkSize', 'threshold', 'score', 'cooldownMs'],
  controls: ['interrupt', 'dismiss'],
  audio: ['sampleRateHz', 'channels', 'encoding', 'endSilenceMs', 'maxUtteranceMs', 'silenceRmsThreshold'],
  asr: ['providerId', 'language', 'localModelDirectory', 'localVadModelPath'],
  tts: ['enabled'],
  agent: ['sessionTitle', 'workspaceTitle', 'workspaceDirectory', 'stateFile'],
  overlay: ['enabled', 'autoStart', 'userDataDirectory'],
});

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

function assertFiniteNumber(value, name, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || value < min
    || value > max
    || (integer && !Number.isInteger(value))
  ) {
    throw new ConfigError(`${name} 必须是 ${min}..${max} 范围内的${integer ? '整数' : '数字'}`);
  }
}

function normalizedPhraseList(value, name) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`${name} 必须是非空字符串数组`);
  }
  const normalized = [];
  for (const phrase of value) {
    if (typeof phrase !== 'string' || phrase.trim().length === 0) {
      throw new ConfigError(`${name} 的每一项必须是非空字符串`);
    }
    const key = normalizeForMatching(phrase);
    if (!key) throw new ConfigError(`${name} 的短语去除标点后不能为空`);
    normalized.push(key);
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new ConfigError(`${name} 去除空白和标点后存在重复短语`);
  }
  return normalized;
}

function validateConfig(config) {
  const wakeKeys = normalizedPhraseList(config.wake.words, 'wake.words');
  const interruptKeys = normalizedPhraseList(config.controls.interrupt, 'controls.interrupt');
  const dismissKeys = normalizedPhraseList(config.controls.dismiss, 'controls.dismiss');
  const seen = new Map();
  for (const [group, keys] of [['wake', wakeKeys], ['interrupt', interruptKeys], ['dismiss', dismissKeys]]) {
    for (const key of keys) {
      if (seen.has(key)) {
        throw new ConfigError(`短语“${key}”同时出现在 ${seen.get(key)} 和 ${group} 中`);
      }
      seen.set(key, group);
    }
  }

  assertFiniteNumber(config.wake.chunkSize, 'wake.chunkSize', { min: 1, max: 64, integer: true });
  assertFiniteNumber(config.wake.threshold, 'wake.threshold', { min: 0, max: 1 });
  assertFiniteNumber(config.wake.score, 'wake.score', { min: 0.000001 });
  assertFiniteNumber(config.wake.cooldownMs, 'wake.cooldownMs', { min: 0, max: 60000, integer: true });
  if (typeof config.wake.enabled !== 'boolean') throw new ConfigError('wake.enabled 必须是布尔值');

  if (config.audio.sampleRateHz !== 16000) {
    throw new ConfigError('audio.sampleRateHz 暂固定为 16000，以匹配本地 SenseVoice 的 WAV 输入');
  }
  if (config.audio.channels !== 1 || config.audio.encoding !== 'pcm-s16le') {
    throw new ConfigError('audio.channels 必须为 1，audio.encoding 必须为 pcm-s16le');
  }
  assertFiniteNumber(config.audio.endSilenceMs, 'audio.endSilenceMs', { min: 100, max: 10000, integer: true });
  assertFiniteNumber(config.audio.maxUtteranceMs, 'audio.maxUtteranceMs', { min: 1000, max: 120000, integer: true });
  assertFiniteNumber(config.audio.silenceRmsThreshold, 'audio.silenceRmsThreshold', { min: 0.0001, max: 0.5 });

  if (typeof config.asr.providerId !== 'string' || config.asr.providerId.trim().length === 0) {
    throw new ConfigError('asr.providerId 必须是非空字符串');
  }
  if (config.asr.providerId === 'auto') {
    throw new ConfigError('asr.providerId 不能是 auto：本插件只允许显式、本机的识别 Provider');
  }
  if (typeof config.asr.language !== 'string' || config.asr.language.trim().length === 0) {
    throw new ConfigError('asr.language 必须是非空字符串');
  }

  for (const key of ['assetDirectory', 'localModelDirectory', 'localVadModelPath']) {
    const value = key === 'assetDirectory' ? config.wake[key] : config.asr[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ConfigError(`${key} 必须是指向现有资产的路径字符串`);
    }
  }
  if (typeof config.tts.enabled !== 'boolean') throw new ConfigError('tts.enabled 必须是布尔值');
  if (typeof config.agent.sessionTitle !== 'string' || config.agent.sessionTitle.trim().length === 0) {
    throw new ConfigError('agent.sessionTitle 必须是非空字符串');
  }
  if (typeof config.agent.workspaceTitle !== 'string' || config.agent.workspaceTitle.trim().length === 0) {
    throw new ConfigError('agent.workspaceTitle 必须是非空字符串');
  }
  for (const key of ['workspaceDirectory', 'stateFile']) {
    if (typeof config.agent[key] !== 'string' || config.agent[key].trim().length === 0) {
      throw new ConfigError(`agent.${key} 必须是非空路径字符串`);
    }
  }
  if (typeof config.overlay.enabled !== 'boolean' || typeof config.overlay.autoStart !== 'boolean') {
    throw new ConfigError('overlay.enabled 与 overlay.autoStart 必须是布尔值');
  }
  if (typeof config.overlay.userDataDirectory !== 'string' || config.overlay.userDataDirectory.trim().length === 0) {
    throw new ConfigError('overlay.userDataDirectory 必须是非空路径字符串');
  }
}

/**
 * Merge known sections over the tentative defaults and validate the result.
 * Unknown keys are rejected so a typo cannot silently fall back to a default.
 * @param {Record<string, unknown>} [overrides]
 */
export function createConfig(overrides = {}) {
  if (!isRecord(overrides)) throw new ConfigError('配置覆盖必须是一个普通对象');
  for (const [section, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(SECTION_KEYS, section)) throw new ConfigError(`未知配置段：${section}`);
    if (!isRecord(value)) throw new ConfigError(`${section} 必须是对象`);
    for (const key of Object.keys(value)) {
      if (!SECTION_KEYS[section].includes(key)) throw new ConfigError(`未知配置项：${section}.${key}`);
    }
  }
  if (overrides.wake?.words !== undefined && !Array.isArray(overrides.wake.words)) {
    throw new ConfigError('wake.words 必须是字符串数组');
  }

  const next = structuredClone(RAW_DEFAULTS);
  for (const section of Object.keys(SECTION_KEYS)) {
    if (overrides[section] !== undefined) Object.assign(next[section], overrides[section]);
  }
  validateConfig(next);
  return deepFreeze(next);
}

/** Validated immutable defaults. */
export const DEFAULT_CONFIG = createConfig();
