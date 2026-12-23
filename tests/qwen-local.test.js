import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { QwenGpu, hasHardwareGpu } from '../src/adapters/qwen-gpu.js';
import { LocalQwenAdapter } from '../src/adapters/text-to-speech-qwen-local.js';

function environment(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'local-tts-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  function put(name) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'test fixture');
    return file;
  }
  return { dir, put };
}

test('local speech requires a trusted absolute directory and does not use files in cwd', async () => {
  const gpu = new QwenGpu(() => true);
  await gpu.check();
  for (const directory of ['', '.', 'relative/path']) {
    const adapter = new LocalQwenAdapter({ directory, gpu });
    assert.equal(adapter.status().code, 'LOCAL_QWEN_HOME');
    await assert.rejects(adapter.synthesize('你好').next(), { code: 'LOCAL_QWEN_HOME' });
  }
});

test('software and disabled adapters do not unlock local speech, but a working integrated GPU does', async () => {
  const integrated = { Name: 'Intel Iris Xe Graphics', Status: 'OK', PNPDeviceID: 'PCI\\VEN_8086', ConfigManagerErrorCode: 0 };
  const excluded = [
    { ...integrated, Name: 'Microsoft Basic Display Adapter' },
    { ...integrated, Name: 'Virtual Display' },
    { ...integrated, ConfigManagerErrorCode: 22 },
  ];
  assert.equal(hasHardwareGpu(excluded), false);
  assert.equal(hasHardwareGpu([...excluded, integrated]), true);
  for (const result of ['MISSING', 'UNKNOWN']) {
    let started = false;
    const gpu = new QwenGpu(() => {
      if (result === 'UNKNOWN') throw new Error('inventory failed');
      return false;
    });
    const adapter = new LocalQwenAdapter({ gpu, spawnEngine() { started = true; } });
    assert.equal(adapter.status().code, 'LOCAL_QWEN_GPU_CHECKING');
    await assert.rejects(adapter.synthesize('测试').next(), { code: 'LOCAL_QWEN_GPU_' + result });
    assert.equal(started, false);
  }
});

test('external bridge supports both interpreters, voice changes, speed, PCM and cancellation', async t => {
  const { dir, put } = environment(t);
  const bridge = put('qwen-local.py');
  const venv = put('.venv/Scripts/python.exe');
  const gpu = new QwenGpu(() => true);
  const pcm = Buffer.from([0, 0, 1, 2]);
  await gpu.check();
  for (const expected of [venv, 'portable']) {
    const binary = expected === venv ? venv : put('python/python.exe');
    let launches = 0;
    const messages = [];
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(),
      kill() { this.killed = true; this.stdout.end(); },
    });
    const adapter = new LocalQwenAdapter({ directory: dir, gpu, spawnEngine(file, args, options) {
      launches++;
      assert.equal(file, binary);
      assert.deepEqual(args, ['-u', bridge]);
      assert.equal(options.cwd, dir);
      child.stdin.on('data', line => {
        messages.push(JSON.parse(line));
        if (messages.length <= 2) child.stdout.write(JSON.stringify({ pcm: pcm.toString('base64') }) + '\n');
      });
      return child;
    } });
    for (const voice of ['en_voice', 'cn_voice']) {
      adapter.voice = voice;
      const audio = await Array.fromAsync(adapter.synthesize('你好', { speed: 1.2 }));
      assert.deepEqual(Buffer.concat(audio), pcm);
      assert.deepEqual(messages.at(-1), { text: '你好', speed: 1.2, voice });
    }
    assert.equal(launches, 1);
    const controller = new AbortController();
    const third = adapter.synthesize('取消', { signal: controller.signal }).next();
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(third, { name: 'AbortError' });
    assert.equal(child.killed, true);
    adapter.dispose();
  }
});
