'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// The gallery permits personal downloads. Ship only the original item IDs,
// byte counts and SHA-256 digests. Never accept a URL or path from the UI.
const presets = new Map([
  ['portrait-1', ['batch_a01', 1570068, '634cdf2226501302f966fea574d7413de737cbf6ae570500e386ed3ae6903c50']],
  ['portrait-2', ['batch_a02', 1656169, 'df517e2b7f4872fa5bd2088dbaf7a30a6cb738769a475550908c0b9be1a00d5d']],
  ['portrait-3', ['batch_b02', 1559340, '4425b2cf0e2cd6b321b2cb15c4a8f66605717385aab12cf0b9a99ae40c38df0f']],
  ['portrait-4', ['batch_b03', 1610908, 'd075b0b9404583d028986e38c0cfb60a9aff3645314c6cd5ca1c3616d0bc9098']],
  ['chibi-1', ['chibi_08_wave', 1886875, '1dc152ee57b6cd94265b1448b757277038da8679634ce70487669a099ed8bac4']],
  ['chibi-2', ['q10v7_02_heart', 1319547, 'a633f80f29cbad0bcad90212cc7d17cf7250a417310324f5d8dae03cef6ab00f']],
  ['chibi-3', ['chibi_10_rice', 1690034, '8033aa2d45a55ed773fc4353cf7e62146d2e09449c88ac98b2c4b6169145ece7']],
  ['chibi-4', ['q10v7_09_laugh', 1283469, '601c04f4c382625ee77d608ed4c527db4af2a1b43aa0d2b83aea5069e76df725']],
]);

async function download(item, size) {
  const response = await fetch(`https://dshgif.hicp.fun/assets/items/${item}/preview.gif`, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(20000),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('Gallery unavailable');
  }
  // Enforce the limit on the actual stream, including chunked responses.
  const data = Buffer.alloc(size);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > size) return null;
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return offset === size ? data : null;
}

async function loadAvatarPreset(directory, id, allowDownload = false) {
  if (!presets.has(id)) return null;
  const [item, size, digest] = presets.get(id);
  const file = path.join(directory, id + '.gif');
  const verified = data => data?.length === size && createHash('sha256').update(data).digest('hex') === digest;
  let data;
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile() && stat.size === size) data = await fs.readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') return { error: 'storage' };
  }
  if (!verified(data)) {
    if (allowDownload !== true) return null;
    try {
      data = await download(item, size);
    } catch {
      return { error: 'network' };
    }
    if (!verified(data)) return { error: 'integrity' };
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(temp, data, { flag: 'wx' });
      await fs.rename(temp, file);
    } catch {
      await fs.unlink(temp).catch(() => {});
      return { error: 'storage' };
    }
  }
  return { url: 'data:image/gif;base64,' + data.toString('base64') };
}

module.exports = { loadAvatarPreset };
