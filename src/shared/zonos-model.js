import { lstatSync } from 'node:fs';
import path from 'node:path';

// Zyphra/ZONOS3-Mini, PTQ weights. CPU and Vulkan load the same files.
export const ZONOS_MODEL_FILES = Object.freeze({
  'backbone-ptq.gguf': Object.freeze({ bytes: 663150624, sha256: '66fceb6d73a8c30bde80249e4112bb308380ab7f3384fa11c8e4048115e4ceec' }),
  'spk-encoder.gguf': Object.freeze({ bytes: 45385728, sha256: '9539f340b70be246005403b9c254732e180e85e0b3c57fb1973f0d6bc6c59bdc' }),
  'zac-keep2.gguf': Object.freeze({ bytes: 452325440, sha256: '834e5b70b88294afc3c702a478487e0664dcc6b574c16fc6167d72444aabeafd' }),
});

// Fast presence check for the settings panel. Verify SHA-256 before publishing a download.
export function hasZonosModel(directory, files = ZONOS_MODEL_FILES) {
  const root = path.join(directory, 'model');
  try {
    return lstatSync(root).isDirectory() && Object.entries(files).every(([name, { bytes }]) => {
      const file = lstatSync(path.join(root, name));
      return file.isFile() && file.size === bytes;
    });
  } catch {
    return false;
  }
}
