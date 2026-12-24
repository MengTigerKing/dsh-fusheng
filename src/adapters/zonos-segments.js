// Keep one synthesis context for ordinary replies. For longer ones, leave
// enough text for a final phrase and keep sentence endings with their quotes.
export function splitZonosText(text) {
  const chars = [...text.trim()];
  const result = [];
  for (let start = 0; start < chars.length;) {
    let end = chars.length;
    if (end - start > 180) {
      // Balance the remaining segments so a long sentence isn't followed by
      // a very short, separately voiced fragment.
      const remaining = end - start;
      const target = start + remaining / Math.ceil(remaining / 180);
      const limit = Math.min(start + 180, end - 40);
      let sentence, pause;
      for (let i = start + 80; i <= limit; i++) {
        const ch = chars[i - 1];
        if (/[。！？!?\n]/u.test(ch) || (ch === '.' && /\s/u.test(chars[i]))) {
          while (i < limit && /[”’」』）"！？!?]/u.test(chars[i])) i++;
          if (!sentence || Math.abs(i - target) <= Math.abs(sentence - target)) sentence = i;
        } else if (/[，、；：,;:\s]/u.test(ch)) {
          if (!pause || Math.abs(i - target) <= Math.abs(pause - target)) pause = i;
        }
      }
      end = sentence ?? pause ?? Math.round(target);
    }
    const part = chars.slice(start, end).join('').trim();
    if (part) result.push(part);
    start = end;
  }
  return result;
}

const sampleRate = 44100;
const fadeSamples = Math.round(sampleRate * .008);
const frameBytes = sampleRate * .02 * 2;

// Gate quiet 20 ms frames twice: absolute noise floor, then 12 dB below
// the segment mean. Pauses should neither lower the target nor get boosted.
function activeRms(pcm) {
  const powers = [];
  for (let i = 0; i + frameBytes <= pcm.length; i += frameBytes) {
    let sum = 0;
    for (let j = i; j < i + frameBytes; j += 2) sum += pcm.readInt16LE(j) ** 2;
    const power = sum / (frameBytes / 2);
    if (power > (32768 * 10 ** (-47 / 20)) ** 2) powers.push(power);
  }
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  if (powers.length < 5) return 0;
  const threshold = mean(powers) * 10 ** (-12 / 10);
  const speech = powers.filter(power => power > threshold);
  const level = speech.length >= 5 ? Math.sqrt(mean(speech)) : 0;
  return level > 32768 * .01 ? level : 0;
}

function applyGain(pcm, gain) {
  if (gain === 1) return pcm;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i) * gain;
    // A soft knee keeps occasional peaks from clipping when raising a quiet voice.
    const magnitude = Math.abs(sample);
    const value = gain > 1 && magnitude > 28000
      ? Math.sign(sample) * (28000 + 4767 * Math.tanh((magnitude - 28000) / 4767))
      : sample;
    pcm.writeInt16LE(Math.round(value), i);
  }
  return pcm;
}

function fade(pcm, start) {
  const count = Math.min(fadeSamples, pcm.length / 2);
  for (let i = 0; i < count; i++) {
    const pos = start ? i * 2 : pcm.length - 2 - i * 2;
    pcm.writeInt16LE(Math.round(pcm.readInt16LE(pos) * i / count), pos);
  }
}

// One instance per reply. The first segment streams immediately. For later
// segments measure at most 32 seconds of normal-speed speech while the
// preceding segment plays. Use one gain per segment, independent of SSE/SoX reads.
export class ZonosSegmentMatcher {
  #target = 0;
  #windowBytes;

  constructor(speed) {
    this.#windowBytes = Math.round(sampleRate * 32 / speed) * 2;
  }

  #gain(head) {
    const level = activeRms(head);
    if (!this.#target) this.#target = level;
    const maxGain = 10 ** (10 / 20);
    return level ? Math.max(1 / maxGain, Math.min(maxGain, this.#target / level)) : 1;
  }

  async *#adjust(source, first, signal) {
    const pending = [];
    let size = 0;
    let gain;
    for await (const packet of source) {
      signal.throwIfAborted();
      if (gain !== undefined) {
        yield applyGain(packet, gain);
        continue;
      }
      pending.push(packet);
      size += packet.length;
      if (first) yield packet;
      if (size >= this.#windowBytes) {
        const head = Buffer.concat(pending, first ? this.#windowBytes : size);
        pending.length = 0;
        gain = this.#gain(head.subarray(0, this.#windowBytes));
        if (!first) yield applyGain(head, gain);
      }
    }
    if (pending.length) {
      const head = Buffer.concat(pending);
      gain = this.#gain(head);
      if (!first) yield applyGain(head, gain);
    }
  }

  async *process(source, first, last, signal) {
    let tail = Buffer.alloc(0);
    let fadeIn = !first;
    for await (const packet of this.#adjust(source, first, signal)) {
      if (fadeIn) {
        fade(packet, true);
        fadeIn = false;
      }
      if (last) {
        yield packet;
        continue;
      }
      const data = tail.length ? Buffer.concat([tail, packet]) : packet;
      const split = Math.max(0, data.length - 2 * fadeSamples);
      tail = data.subarray(split);
      if (split) yield data.subarray(0, split);
    }
    if (tail.length) {
      fade(tail, false);
      yield tail;
    }
  }
}
