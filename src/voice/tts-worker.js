import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

const { assets, sampleRate } = workerData;
const { OfflineTts } = createRequire(import.meta.url)('sherpa-onnx-node');
const engines = new Map();

function engineFor(language) {
  if (!engines.has(language)) {
    const engine = new OfflineTts({
      model: {
        matcha: { ...assets[language], noiseScale: 0.667, lengthScale: 1 },
        numThreads: 2, provider: 'cpu', debug: 0,
      },
      ruleFsts: language === 'zh' ? assets.rules.join(',') : '',
      maxNumSentences: 1,
      silenceScale: 0.35,
    });
    if (engine.sampleRate !== sampleRate) throw new Error('Unexpected local voice sample rate');
    engines.set(language, engine);
  }
  return engines.get(language);
}

function toPcm(samples) {
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  // A brief taper at phrase boundaries avoids clicks on voice switches.
  const fade = Math.round(sampleRate * 0.005);
  for (let i = 0; i < samples.length; i++) {
    const gain = Math.min(fade, i, samples.length - 1 - i) / fade;
    const sample = Math.round(samples[i] * gain * 32767);
    view.setInt16(i * 2, Math.min(32767, Math.max(-32768, sample)), true);
  }
  return pcm;
}

parentPort.on('message', ({ id, language, text, speed = 1 }) => {
  try {
    const engine = engineFor(language);
    // Electron's V8 sandbox rejects external ArrayBuffers from native add-ons.
    // Ask sherpa-onnx to copy samples into a JS-owned buffer before encoding.
    const audio = engine.generate({ text, sid: 0, speed, enableExternalBuffer: false });
    if (!audio.samples?.length || audio.sampleRate !== sampleRate) {
      parentPort.postMessage({ id, code: 'TTS_INVALID_AUDIO' });
      return;
    }
    const pcm = toPcm(audio.samples);
    parentPort.postMessage({ id, pcm }, [pcm.buffer]);
  } catch {
    // Native diagnostics may contain the input text. Keep it out of host logs.
    parentPort.postMessage({ id, code: engines.has(language) ? 'TTS_SYNTHESIS_FAILED' : 'TTS_MODEL_LOAD_FAILED' });
  }
});
