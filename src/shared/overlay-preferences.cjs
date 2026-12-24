'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ZONOS_VOICES } = require('./zonos-voices.js');
const { ZONOS_DEVICES } = require('./zonos-device.js');
const { REASONING_EFFORTS } = require('./reasoning-effort.js');

// Only these UI preferences cross the overlay boundary. Never copy the
// browser's entire local storage, API keys, text, or uploaded images.
const validators = new Map([
  ['tts-provider', v => ['local', 'qwen', 'zonos3', 'official'].includes(v)],
  ['zonos3.voice', v => ZONOS_VOICES.includes(v)],
  ['zonos3.device', v => ZONOS_DEVICES.includes(v)],
  ['voice-replies', v => v === 'true' || v === 'false'],
  ['reasoning-effort', v => REASONING_EFFORTS.includes(v)],
  ['captions.enabled', v => v === 'true' || v === 'false'],
  ['captions.size', v => /^\d{2}$/.test(v) && +v >= 16 && +v <= 48],
  ['captions.opacity', v => /^\d{1,3}$/.test(v) && +v <= 100],
  ...['currentColor', 'sideColor', 'backgroundColor'].map(k => ['captions.' + k, v => /^#[\da-f]{6}$/i.test(v)]),
  ...['local', 'qwen', 'zonos3'].map(k => ['tts-speed.' + k, v => /^(0\.[5-9]|1(\.\d)?|2(\.0)?)$/.test(v)]),
].map(([key, validate]) => ['dsh-voice-agent.' + key + '.v1', validate]));

function sanitize(value) {
  const result = {};
  for (const [key, valid] of validators) {
    const v = value?.[key];
    if (typeof v === 'string' && valid(v)) result[key] = v;
  }
  const point = value?.position;
  if (point === null) result.position = null;
  else if ([point?.x, point?.y].every(v => Number.isInteger(v) && Math.abs(v) <= 1e6)) {
    result.position = { x: point.x, y: point.y };
  }
  return result;
}

function preferences(directory) {
  const file = directory && path.join(directory, 'voice-preferences.json');
  let values = {};
  if (file) {
    try {
      if (fs.statSync(file).size <= 8192) values = sanitize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch { /* New or unreadable profile. */ }
  }
  return {
    snapshot: () => ({ ...values }),
    update(patch) {
      if (!file) return false;
      const next = { ...values, ...sanitize(patch) };
      if (JSON.stringify(next) === JSON.stringify(values)) return true;
      try {
        fs.writeFileSync(file + '.tmp', JSON.stringify(next), 'utf8');
        fs.renameSync(file + '.tmp', file);
        values = next;
        return true;
      } catch { return false; }
    },
  };
}

module.exports = { sanitize, preferences };
