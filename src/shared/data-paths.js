import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedKwsFiles } from '../adapters/local-kws-placeholder.js';

export const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
export const voiceDirectory = path.join(dshHome, 'dsh-voice-agent');
const bundled = fileURLToPath(new URL('../voice/kws/', import.meta.url));
// A lone tokens.txt from an incomplete installation must not shadow the model.
export const kwsDirectory = [bundled, path.join(voiceDirectory, 'voice', 'kws'),
  path.join(dshHome, 'dsh-orb', 'voice', 'kws'), path.join(dshHome, 'dsh_orb', 'voice', 'kws'),
].find(dir => Object.values(expectedKwsFiles(dir)).every(file => existsSync(file))) ?? bundled;
