import {
  constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { voiceDirectory, kwsDirectory } from '../shared/data-paths.js';
import { expectedKwsFiles } from '../adapters/local-kws-placeholder.js';
import { hasLocalTtsModel } from '../adapters/text-to-speech-local.js';

const bundled = fileURLToPath(new URL('../voice/kws', import.meta.url));
const preferred = process.platform === 'win32' && !process.env.DSH_HOME && existsSync('D:\\')
  ? 'D:\\DSHData\\dsh-voice-agent\\voice' : null;

function sameAsset(source, dest) {
  const info = statSync(dest);
  const binary = source.endsWith('.onnx');
  const size = statSync(source).size;
  if (!info.isFile() || (binary ? info.size !== size : info.size > size * 2)) return false;
  if (binary) return readFileSync(source).equals(readFileSync(dest));
  // Git for Windows can check out the vocabulary and license with CRLF.
  const text = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  return text(source) === text(dest);
}

// A shared drive may contain another version or a user's custom model.
// Never replace those files or load a mix of two versions.
function wakeDirectory(root, prepare) {
  if (!root || path.resolve(kwsDirectory) !== bundled) return kwsDirectory;
  const target = path.join(root, 'kws');
  const files = [...Object.values(expectedKwsFiles(bundled)),
    path.join(bundled, 'LICENSE.txt'), path.join(bundled, 'NOTICE.md')];
  try {
    if (prepare) mkdirSync(target, { recursive: true });
    const missing = [];
    for (const source of files) {
      const dest = path.join(target, path.basename(source));
      if (prepare && !existsSync(dest)) missing.push([source, dest]);
      else if (!sameAsset(source, dest)) return kwsDirectory;
    }
    for (const [source, dest] of missing) copyFileSync(source, dest, constants.COPYFILE_EXCL);
    return target;
  } catch {
    return kwsDirectory;
  }
}

function ttsDirectory(root, fallback, prepare) {
  const candidate = root && path.join(root, 'tts');
  if (candidate && hasLocalTtsModel(candidate)) return candidate;
  if (hasLocalTtsModel(fallback)) return fallback;
  if (!prepare) return candidate || fallback;
  if (candidate) {
    try {
      mkdirSync(candidate, { recursive: true });
      // Windows access checks alone do not detect a read-only ACL.
      rmdirSync(mkdtempSync(path.join(candidate, '.write-')));
      return candidate;
    } catch {
      // Keep speech input and wake available even if this drive is offline.
    }
  }
  try { mkdirSync(fallback, { recursive: true }); } catch { /* download reports the error */ }
  return fallback;
}

// Imports and --check are read-only. Prepare folders when the plugin is enabled.
export function modelDirectories({
  profile = voiceDirectory,
  root = path.resolve(profile) === path.resolve(voiceDirectory) ? preferred : null,
  prepare = false,
} = {}) {
  return {
    zonos3: path.join(root ?? path.join(profile, 'voice'), 'zonos3'),
    tts: ttsDirectory(root, path.join(profile, 'voice', 'tts'), prepare),
    kws: wakeDirectory(root, prepare),
  };
}
