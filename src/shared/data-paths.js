import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
const local = path.join(dshHome, 'dsh-voice-agent');
export const voiceDirectory = local;
const candidates = [
  path.join(voiceDirectory, 'voice', 'kws'),
  path.join(dshHome, 'dsh-orb', 'voice', 'kws'),
  path.join(dshHome, 'dsh_orb', 'voice', 'kws'),
];
export const kwsDirectory = candidates.find(dir => existsSync(path.join(dir, 'tokens.txt'))) ?? candidates[0];
