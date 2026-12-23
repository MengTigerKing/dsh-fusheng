import fs from 'node:fs';
import path from 'node:path';
import { AdapterError } from './errors.js';

/**
 * The local KWS assets already on this machine are referenced, not bundled.
 * These are the four files the current orb setup uses for its chosen chunk
 * size. Existence is a readiness probe only: it does NOT prove that the model
 * is licensed for this project or that inference can run.
 */
export function expectedKwsFiles(assetDirectory, chunkSize = 8) {
  const tag = `chunk-${chunkSize}`;
  return Object.freeze({
    encoder: path.join(assetDirectory, `encoder-epoch-13-avg-2-${tag}-left-64.int8.onnx`),
    decoder: path.join(assetDirectory, `decoder-epoch-13-avg-2-${tag}-left-64.onnx`),
    joiner: path.join(assetDirectory, `joiner-epoch-13-avg-2-${tag}-left-64.int8.onnx`),
    tokens: path.join(assetDirectory, 'tokens.txt'),
  });
}

/**
 * Check configured paths without loading an ONNX runtime or reading samples.
 * @param {{assetDirectory: string, chunkSize?: number}} config
 * @param {{existsSync?: (candidate: string) => boolean}} [dependencies]
 */
export function inspectKwsAssets(config, dependencies = {}) {
  const existsSync = dependencies.existsSync ?? fs.existsSync;
  const files = expectedKwsFiles(config.assetDirectory, config.chunkSize ?? 8);
  const missing = Object.entries(files).filter(([, candidate]) => !existsSync(candidate)).map(([name]) => name);
  return Object.freeze({
    ready: missing.length === 0,
    kind: 'existence-only',
    inferenceImplemented: false,
    assetDirectory: config.assetDirectory,
    chunkSize: config.chunkSize ?? 8,
    files,
    missing: Object.freeze(missing),
  });
}

/**
 * Interface placeholder for the local streaming KWS adapter. It never opens
 * the microphone. A later milestone must add real inference (and its own
 * dependency/licence review) and only then replace this class in the host.
 */
export class LocalKwsWakeWordPlaceholder {
  constructor({ assetDirectory, chunkSize = 8 }) {
    this.assetDirectory = assetDirectory;
    this.chunkSize = chunkSize;
  }

  preflight() {
    return inspectKwsAssets({ assetDirectory: this.assetDirectory, chunkSize: this.chunkSize });
  }

  async start() {
    throw new AdapterError(
      'NOT_IMPLEMENTED',
      '本地 KWS 唤醒引擎尚未接入：当前仅有资产存在性检查和接口占位，不能检测唤醒词。',
      { details: this.preflight() },
    );
  }

  async stop() {
    // No resources are acquired by this placeholder.
  }
}
