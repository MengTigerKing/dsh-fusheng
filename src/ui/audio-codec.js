/**
 * Small pure browser/Node helpers for in-memory speech audio. Nothing here
 * writes to disk or logs samples; the WAV lives only long enough to cross the
 * overlay → host stdio channel for the official SenseVoice provider.
 */

/** @param {ArrayLike<number>} samples floats in the range -1..1 */
export function floatTo16BitPcm(samples) {
  const result = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sampled = Math.max(-1, Math.min(1, Number(samples[index]) || 0));
    result[index] = sampled < 0 ? Math.round(sampled * 0x8000) : Math.round(sampled * 0x7fff);
  }
  return result;
}

/** @param {Uint8Array} bytes little-endian PCM16 bytes */
export function pcm16BytesToFloat32(bytes) {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  const samples = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = view.getInt16(index * 2, true) / 0x8000;
  }
  return samples;
}

/**
 * Linear resampler used only when Chromium gives us an AudioContext rate other
 * than 16 kHz. The final WAV must match DSH's canonical 16 kHz mono PCM16.
 */
export function resampleLinear(samples, inputRate, outputRate = 16000) {
  if (!(samples.length > 0) || inputRate === outputRate) return Float32Array.from(samples);
  const outputLength = Math.max(1, Math.round(samples.length * outputRate / inputRate));
  const output = new Float32Array(outputLength);
  const ratio = inputRate / outputRate;
  for (let index = 0; index < outputLength; index += 1) {
    const sourcePosition = index * ratio;
    const left = Math.min(samples.length - 1, Math.floor(sourcePosition));
    const right = Math.min(samples.length - 1, left + 1);
    const fraction = sourcePosition - left;
    output[index] = samples[left] * (1 - fraction) + samples[right] * fraction;
  }
  return output;
}

/** Write a canonical 16-bit little-endian mono RIFF/WAVE buffer. */
export function encodeWav16MonoPcm16(samples, sampleRate = 16000) {
  const pcm = floatTo16BitPcm(samples);
  const dataLength = pcm.byteLength;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const writeText = (offset, text) => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  writeText(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeText(36, 'data');
  view.setUint32(40, dataLength, true);
  for (let index = 0; index < pcm.length; index += 1) {
    view.setInt16(44 + index * 2, pcm[index], true);
  }
  return new Uint8Array(buffer);
}

/** @param {Uint8Array} bytes */
export function bytesToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + step)));
  }
  return btoa(binary);
}

/** @param {string} value */
export function decodeBase64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
