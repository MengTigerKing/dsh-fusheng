import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let spotter = null;
let stream = null;

try {
  const { KeywordSpotter } = require('sherpa-onnx-node');
  spotter = new KeywordSpotter(workerData.keywordSpotterConfig);
  stream = spotter.createStream();
  parentPort.postMessage({ type: 'ready' });
} catch (error) {
  parentPort.postMessage({
    type: 'init-error',
    message: String(error?.stack ?? error?.message ?? error).slice(0, 4000),
  });
}

if (spotter !== null) {
  parentPort.on('message', (message) => {
    if (message === null || typeof message !== 'object') return;
    if (message.type === 'close') {
      process.exit(0);
      return;
    }
    if (message.type === 'reset') {
      try {
        spotter.reset(stream);
      } catch (error) {
        parentPort.postMessage({ type: 'runtime-error', message: String(error?.message ?? error).slice(0, 4000) });
      }
      return;
    }
    if (message.type !== 'audio' || !(message.samples instanceof Float32Array)) return;
    try {
      stream.acceptWaveform({ sampleRate: 16000, samples: message.samples });
      let decodeGuard = 0;
      while (spotter.isReady(stream) && decodeGuard < 512) {
        decodeGuard += 1;
        spotter.decode(stream);
        const result = spotter.getResult(stream);
        const keyword = typeof result?.keyword === 'string' ? result.keyword : '';
        if (keyword.length === 0) continue;
        spotter.reset(stream);
        parentPort.postMessage({ type: 'keyword', keyword });
      }
    } catch (error) {
      parentPort.postMessage({
        type: 'runtime-error',
        message: String(error?.message ?? error).slice(0, 4000),
      });
    }
  });
}
