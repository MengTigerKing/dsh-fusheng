'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list (realtime)
const voices = {
  Cherry: '芊悦 · 阳光', Serena: '苏瑶 · 温柔', Maia: '四月 · 知性', Katerina: '卡捷琳娜 · 御姐',
  Chelsie: '千雪 · 二次元', Vivian: '十三 · 俏皮', Momo: '茉兔 · 活泼', Mia: '乖小妹 · 轻柔',
  Seren: '小婉 · 舒缓', Bellona: '燕铮莺 · 洪亮', Elias: '墨讲师 · 讲解', Nini: '邻家妹妹',
  Bella: '萌宝', Bunny: '萌小姬', Stella: '少女阿月', Ethan: '晨煦 · 温暖', Moon: '月白 · 率性',
  Neil: '阿闻 · 新闻', Kai: '凯', Nofish: '不吃鱼', Vincent: '田叔 · 烟嗓', Arthur: '徐大爷',
  Mochi: '沙小弥', Pip: '顽屁小孩', Jennifer: '詹妮弗', Ryan: '甜茶', Aiden: '艾登',
  Bodega: '博德加', Sonrisa: '索尼莎', Alek: '阿列克', Dolce: '多尔切', Sohee: '素熙',
  Lenn: '莱恩', Emilien: '埃米尔安', Andre: '安德雷', Jada: '上海 · 阿珍', Dylan: '北京 · 晓东',
  Li: '南京 · 老李', Marcus: '陕西 · 秦川', Roy: '闽南 · 阿杰', Peter: '天津 · 李彼得',
  Sunny: '四川 · 晴儿', Eric: '四川 · 程川', Rocky: '粤语 · 阿强', Kiki: '粤语 · 阿清',
};
// Bailian workspace keys contain several dot-separated segments. Keep the
// token opaque and apply the same bound on save and on subsequent reads.
const keyLimit = 4096;
function keyError(key) {
  if (typeof key !== 'string') return 'invalid';
  if (key.length > keyLimit) return 'tooLong';
  if (!/^sk-[A-Za-z0-9._~-]{12,}$/.test(key)) return 'invalid';
}
const safeCode = new Set(['QWEN_AUTH', 'QWEN_RATE', 'QWEN_TIMEOUT', 'QWEN_NETWORK', 'QWEN_FAILED']);

// Native errors can include local paths or the contents of a failed parse.
// Only codes constructed here may leave the main process.
class KeyFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
function fileFailure(error, fallback) {
  switch (error?.code) {
    case 'EPERM': case 'EACCES': case 'EROFS': return new KeyFailure('QWEN_KEY_ACCESS');
    case 'EBUSY': return new KeyFailure('QWEN_KEY_BUSY');
    case 'ENOSPC': case 'EDQUOT': return new KeyFailure('QWEN_KEY_FULL');
    case 'ENOENT': case 'ENOTDIR': case 'EISDIR': return new KeyFailure('QWEN_KEY_PATH');
    default: return new KeyFailure(fallback);
  }
}

// Only Electron main decrypts the API key. The UI receives display metadata,
// and the host receives PCM or a fixed error code over the existing loopback.
function createQwen({ directory, safeStorage, emit, synthesize }) {
  const file = path.join(directory, 'qwen-tts.bin');
  let job;
  function requireStorage() {
    try {
      if (safeStorage?.isEncryptionAvailable()) return;
    } catch { /* Use the same fixed code when the Windows check fails. */ }
    throw new KeyFailure('QWEN_KEY_UNAVAILABLE');
  }
  function read() {
    let bytes;
    try { bytes = fs.readFileSync(file); }
    catch (error) {
      if (error.code === 'ENOENT') return { voice: 'Cherry', apiKey: '' };
      throw fileFailure(error, 'QWEN_KEY_READ');
    }
    if (!bytes.length) throw new KeyFailure('QWEN_KEY_INVALID');
    requireStorage();
    let text;
    try { text = safeStorage.decryptString(bytes); }
    catch { throw new KeyFailure('QWEN_KEY_DECRYPT'); }
    let record;
    try { record = JSON.parse(text); }
    catch { throw new KeyFailure('QWEN_KEY_INVALID'); }
    if (keyError(record?.apiKey) || typeof record.voice !== 'string' || !Object.hasOwn(voices, record.voice)) {
      throw new KeyFailure('QWEN_KEY_INVALID');
    }
    return record;
  }
  function write(record) {
    requireStorage();
    let bytes;
    try { bytes = safeStorage.encryptString(JSON.stringify(record)); }
    catch { throw new KeyFailure('QWEN_KEY_ENCRYPT'); }
    const temp = file + '.' + randomUUID();
    let stage = 'QWEN_KEY_WRITE';
    try {
      fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
      stage = 'QWEN_KEY_REPLACE';
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* Preserve the original error. */ }
      throw fileFailure(error, stage);
    }
  }
  function settings(action, value) {
    let error;
    let previous;
    try {
      if (action === 'clear') {
        try { fs.rmSync(file, { force: true }); }
        catch (cause) { throw fileFailure(cause, 'QWEN_KEY_CLEAR'); }
      } else if (action === 'save') {
        const key = typeof value === 'string' ? value.trim() : '';
        error = keyError(key);
        if (!error) {
          try { previous = read(); }
          catch (cause) {
            // Explicitly saving a new key can repair a copied or damaged record.
            if (!['QWEN_KEY_DECRYPT', 'QWEN_KEY_INVALID'].includes(cause.code)) throw cause;
          }
          write({ apiKey: key, voice: previous?.voice ?? 'Cherry' });
        }
      } else if (action === 'voice') {
        if (typeof value !== 'string' || !Object.hasOwn(voices, value)) error = 'voice';
        else {
          previous = read();
          if (!previous.apiKey) error = 'QWEN_KEY_MISSING';
          else write({ apiKey: previous.apiKey, voice: value });
        }
      }
      previous = undefined;
      const { apiKey, voice } = read();
      return { configured: Boolean(apiKey), voice, voices, error, keyLimit };
    } catch (cause) {
      return {
        configured: Boolean(previous?.apiKey), voice: previous?.voice ?? 'Cherry', voices, keyLimit,
        error: error ?? (cause instanceof KeyFailure ? cause.code : 'QWEN_KEY_UNKNOWN'),
      };
    }
  }
  function cancel(id) {
    if (!job || (id && id !== job.id)) return;
    job.abort.abort();
    job = null;
  }
  async function speak({ id, text, speed }) {
    if (typeof id !== 'string' || typeof text !== 'string' || !text.trim()) return;
    cancel();
    const abort = new AbortController();
    job = { id, abort };
    const send = data => emit({ type: 'qwen-audio', id, ...data });
    try {
      const { apiKey, voice } = read();
      if (!apiKey) return send({ code: 'QWEN_KEY_MISSING' });
      for await (const bytes of synthesize(text, { apiKey, voice, signal: abort.signal, speed })) {
        if (abort.signal.aborted) return;
        send({ pcm: Buffer.from(bytes).toString('base64') });
      }
      if (!abort.signal.aborted) send({ done: true });
    } catch (e) {
      if (!abort.signal.aborted) send({ code: e instanceof KeyFailure || safeCode.has(e?.code) ? e.code : 'QWEN_FAILED' });
    } finally {
      if (job?.id === id) job = null;
    }
  }
  return { settings, speak, cancel };
}
module.exports = { createQwen };
