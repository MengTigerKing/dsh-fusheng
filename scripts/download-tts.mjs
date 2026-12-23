/**
 * Usage: node scripts/download-tts.mjs [--check] [tts-directory]
 * Use immutable revisions and verify every file before installing it.
 * Models are kept outside the plugin tree. --check never contacts the Hub.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { modelDirectories } from '../src/host/model-storage.js';

const parts = [
  {
    repo: 'csukuangfj/matcha-icefall-zh-baker',
    revision: '4ddc32d1724e5ea167116096b860de07b8dcb781',
    files: [
      ['date.fst', 59154, 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718'],
      ['lexicon.txt', 1363705, '38b886d46aefa50da6322a64d72fd595d5f4fae1051adb160d647541b1e0a4a2'],
      ['model-steps-3.onnx', 75624188, '47e82b11454edeeb65adc4e44a24fd54c6715cd4d875cc2a20f75545ecc32d4d'],
      ['number.fst', 64482, '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd'],
      ['phone.fst', 88630, '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7'],
      ['tokens.txt', 19591, '56209b2bf609d5ac1d66ede6dae7bf5254bd3f8aa24c4a6823713d5b884d87ba'],
    ],
  },
  {
    repo: 'csukuangfj/matcha-icefall-en_US-ljspeech',
    revision: 'be5535c9e754d0dfd3ab66dac34f78c5b5d66d50',
    files: [
      ['espeak-ng-data/en_dict', 166944, '71bd330ba8a2e3e8076e631508208ef49449d6147c17b7bd2b4b1e1468292e35'],
      ['espeak-ng-data/intonations', 2040, '3f8af65fd3eda9759a10f021d61361c120871f463515229c925995c7f90918cc'],
      ['espeak-ng-data/lang/gmw/af', 123, 'fb8ccc05f5eae1754b5aa7e92cb919defdd0810b70eec19f7c77cf836e51db09'],
      ['espeak-ng-data/lang/gmw/de', 42, 'f3cca92f94b70f8c25a29ee0a4c9ce4c7f1022241532e0647fa2b7f698bf104e'],
      ['espeak-ng-data/lang/gmw/en', 140, '4605d5330801de3641c6e366d15f129ea1f5ffbce8722642aba01ace07ab9c83'],
      ['espeak-ng-data/lang/gmw/en-029', 335, 'faeb8cb201056775f733acbd908c66555fe57bf01cb063920f178f389cbf85d3'],
      ['espeak-ng-data/lang/gmw/en-GB-scotland', 295, '1ce4282c1f4385dbaf0035e799b2ab1ee9e9a3ab4829100594a3047727b52353'],
      ['espeak-ng-data/lang/gmw/en-GB-x-gbclan', 238, '2040e176f1f7f27bdce81c32d7e2b1662449d54d264afd3c0ed871b8e42b6e46'],
      ['espeak-ng-data/lang/gmw/en-GB-x-gbcwmd', 188, '927a5ab891c65b30b4426b151d1623a01024f6b773a38497ba1c90cd77a95747'],
      ['espeak-ng-data/lang/gmw/en-GB-x-rp', 249, 'd0625af7f58561b1b8cf96fd7f93eee6553bcb3eadb9020ae0757bf96e5115e5'],
      ['espeak-ng-data/lang/gmw/en-US', 257, '41534c2a22df5dd4f1052ff9e1a33a3ea7bff5a26b5c02bdad5ba8ddb7524704'],
      ['espeak-ng-data/lang/gmw/en-US-nyc', 271, 'e8ee9168376d1f7d9e7dcda7c4644c36c529a8bea816e6380895364db46ea2e3'],
      ['espeak-ng-data/lang/gmw/lb', 31, '071beb0e769afeba32177796fc0f1386bdc89a3234bed2bf720e76cbf73f5b99'],
      ['espeak-ng-data/lang/gmw/nl', 23, '56ae04fae28ae9371ed6db28193189e4ee962ba8236f0bcdeef6a06ea4dee374'],
      ['espeak-ng-data/phondata', 550424, '4e0288957874029a8c3c9f41a8f517ad4bf18127046decbdd4b9d1d6807ce3a3'],
      ['espeak-ng-data/phondata-manifest', 21821, '7b387af0702c7cf0b61f0bead68feded0bd8e1620729b0b252e76acbc30d3813'],
      ['espeak-ng-data/phonindex', 39074, '3ca7b8fa3b42624e4b0f152707e7a39245fce569aa99ea47c055d9e622fcf0c4'],
      ['espeak-ng-data/phontab', 55796, '886f3fa402cb0ba73d483aa8ad000af47a6b7cc06293c75a97913fba68a530f6'],
      ['model-steps-3.onnx', 74157257, 'f8e8bae6f731310a1cda0012871ed5e91b0d19f1e2ceff077f62922bba95e3c1'],
      ['tokens.txt', 954, 'bcb4a50830e9402112fe8cb57d53ae8523908868a5015f2040dde5f5fd231697'],
    ],
  },
  {
    repo: 'k2-fsa/sherpa-onnx-models',
    revision: 'bee11a0c31f3054fa7e73752e59f50d1e05340af',
    files: [
      ['vocoder-models/vocos-22khz-univ.onnx', 53884024, '0574a135aa1db2de6e181050db2ec528496cacd4a4701fc5d7faf9f9804c0081'],
    ],
  },
];

// The plugin runs a dedicated worker. Ignore the desktop app's CLI flags.
const args = parentPort ? [workerData.directory] : process.argv.slice(2);
const checkOnly = args.includes('--check');
const dirs = args.filter(value => value !== '--check');
if (dirs.length > 1 || dirs.some(value => value.startsWith('-'))) {
  throw new Error('Usage: node scripts/download-tts.mjs [--check] [tts-directory]');
}
const root = path.resolve(dirs[0] ?? modelDirectories({ prepare: !checkOnly }).tts);
const files = parts.flatMap(({ repo, revision, files }) => files.map(([name, bytes, sha256]) => {
  const vocoder = name.startsWith('vocoder-models/');
  const local = vocoder ? path.basename(name) : path.join(path.basename(repo), name);
  const urls = ['https://hf-mirror.com', 'https://huggingface.co']
    .map(base => `${base}/${repo}/resolve/${revision}/${name}?download=true`);
  if (vocoder) urls.push(`https://www.modelscope.cn/models/${repo}/resolve/ad70dd61faabc17ef990f7644bdeccfaf818db4d/${name}`);
  return { local, target: path.join(root, local), bytes, sha256, urls };
}));

async function valid(file, { bytes, sha256 }) {
  if (await sizeOf(file) !== bytes) return false;
  const hash = createHash('sha256');
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest('hex') === sha256;
}

async function sizeOf(file) {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

// Reuse the Hub's redirected download URL across blocks. Limit retries
// against a throttled endpoint until its Retry-After delay has passed.
const nextAllowed = new Map();
const redirects = new Map();
async function request(url, headers) {
  const origin = new URL(url).origin;
  const wait = (nextAllowed.get(origin) ?? 0) - Date.now();
  if (wait > 0) await delay(wait);
  const response = await fetch(redirects.get(url) ?? url, {
    headers, signal: AbortSignal.timeout(45_000),
  });
  if (response.status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    nextAllowed.set(origin, Date.now() + (seconds > 0 ? Math.min(300, seconds) : 10) * 1000);
  }
  if (!response.ok) redirects.delete(url);
  else if (response.redirected) redirects.set(url, response.url);
  return response;
}

// Large transfers may break mid-response. Resume incomplete blocks, even after a restart.
async function receiveBlock(item, start, end) {
  const block = item.target + '.download-' + start;
  const bytes = end - start + 1;
  const partial = bytes !== item.bytes;
  const attempts = partial ? 16 : 6;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const url = item.urls[attempt % item.urls.length];
    try {
      const size = await sizeOf(block);
      if (size === bytes) break;
      if (size > bytes || (!partial && size)) await unlink(block);
      const offset = start + (partial && size < bytes ? size : 0);
      const response = await request(url, partial ? {
        Range: `bytes=${offset}-${end}`, 'Accept-Encoding': 'identity',
      } : {});
      const range = `bytes ${offset}-${end}/${item.bytes}`;
      const ok = partial
        ? response.status === 206 && response.headers.get('content-range') === range
        : response.status === 200;
      if (!ok) {
        await response.body?.cancel();
        throw new Error(`Unexpected response (HTTP ${response.status})`);
      }
      const out = await open(block, 'a');
      try {
        let pos = offset;
        for await (const chunk of response.body) {
          pos += chunk.length;
          if (pos > end + 1) throw new Error('Excess data');
          await out.writeFile(chunk);
        }
        if (pos !== end + 1) throw new Error('Incomplete transfer');
      } finally {
        await out.close();
      }
      break;
    } catch (error) {
      if (attempt + 1 === attempts) throw error;
      console.warn(item.local, start, new URL(url).host, error.message);
      await delay(Math.min(3_000, 400 * (attempt + 1)));
    }
  }
  return block;
}

async function install(item) {
  if (await valid(item.target, item)) {
    advance(item.bytes);
    return;
  }
  if (checkOnly) throw new Error('Missing file or incorrect size/SHA-256');
  await mkdir(path.dirname(item.target), { recursive: true });
  const tmp = item.target + '.download';
  const blockSize = item.bytes > 2 * 1024 * 1024 ? 1024 * 1024 : item.bytes;
  const starts = Array.from({ length: Math.ceil(item.bytes / blockSize) }, (_, i) => i * blockSize);
  const blocks = {};
  const pending = starts.values();
  async function worker() {
    for (const start of pending) {
      const end = Math.min(item.bytes, start + blockSize) - 1;
      blocks[start] = await receiveBlock(item, start, end);
      advance(end - start + 1);
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(6, starts.length) }, worker));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const out = await open(tmp, 'w');
  try {
    for (const start of starts) {
      for await (const data of createReadStream(blocks[start])) await out.writeFile(data);
    }
  } finally {
    await out.close();
  }
  const verified = await valid(tmp, item);
  if (verified) await rename(tmp, item.target);
  else await unlink(tmp);
  for (const start of starts) await unlink(blocks[start]);
  if (!verified) throw new Error('Incorrect SHA-256');
}

const queue = files.values();
const modelBytes = files.reduce((sum, item) => sum + item.bytes, 0);
let received = 0;
let percent = 0;
function advance(bytes) {
  received += bytes;
  // Reserve 100% for successful verification and installation.
  const next = Math.min(99, Math.floor(100 * received / modelBytes));
  if (next !== percent) parentPort?.postMessage({ percent: next });
  percent = next;
}
let verified = 0;
let total = 0;
async function worker() {
  for (const file of queue) {
    try {
      await install(file);
      total += file.bytes;
      verified++;
      if (!parentPort) console.log(`[${verified}/${files.length}] ${file.local}`);
    } catch (error) {
      if (parentPort) throw error;
      console.error(file.local, error.message);
      process.exitCode = 1;
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
if (parentPort) parentPort.postMessage({ verified: total === modelBytes });
else console.log(`Verified ${verified}/${files.length} files (${total} bytes) in ${root}`);
