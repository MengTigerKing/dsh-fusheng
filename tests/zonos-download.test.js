import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { ZonosDownload } from '../src/host/zonos-download.js';
import { hasZonosModel, ZONOS_MODEL_FILES } from '../src/shared/zonos-model.js';

function fixture(t, send) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonos-download-'));
  const directory = path.join(root, 'zonos3');
  const payload = Object.fromEntries(Object.keys(ZONOS_MODEL_FILES).map(name => [name, Buffer.from(name)]));
  const files = Object.fromEntries(Object.entries(payload).map(([name, data]) => [name, {
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  }]));
  const statuses = [];
  const calls = [];
  const urls = [];
  const download = new ZonosDownload(directory, status => statuses.push(status), {
    files,
    request(url, options) {
      urls.push(url);
      const name = path.basename(url.pathname);
      calls.push(name);
      const data = payload[name];
      return send?.(data, calls.length, options) ?? Readable.from([data.subarray(0, 2), data.subarray(2)]);
    },
  });
  t.after(() => {
    download.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { download, statuses, directory, files, calls, payload, urls };
}

test('one download publishes all ZONOS3 weights together and reuses them on the next click', async t => {
  const { download, statuses, directory, calls, files, payload, urls } = fixture(t, () => {
    assert.equal(fs.existsSync(path.join(directory, 'model')), false);
  });
  const initial = download.status();
  assert.equal(initial.state, 'missing');
  assert(!fs.existsSync(directory));
  await Promise.all([download.start(), download.start()]);
  assert.deepEqual(calls, Object.keys(payload));
  assert.ok(urls.every(url => url.origin === 'https://modelscope.cn'));
  assert(hasZonosModel(directory, files));
  assert.deepEqual(download.status(), {
    type: 'zonos-download-status', state: 'ready', percent: 100, bytes: initial.total, total: initial.total,
  });
  assert(statuses.some(s => s.percent > 0 && s.percent < 100));
  assert(statuses.slice(0, -1).every(s => s.state === 'downloading' && s.percent < 100));
  assert.deepEqual(statuses.at(-1), download.status());
  for (const [name, data] of Object.entries(payload)) {
    assert.deepEqual(fs.readFileSync(path.join(directory, 'model', name)), data);
  }
  await download.start();
  assert.deepEqual(calls, Object.keys(payload));
  fs.unlinkSync(path.join(directory, 'model', calls[0]));
  assert.equal(download.status().state, 'missing');
});

test('only the failed file switches to Hugging Face, without counting partial bytes twice', async t => {
  const { download, directory, statuses, calls, urls, files } = fixture(t, (data, count) => {
    if (count === 2) return Readable.from([Buffer.alloc(data.length)]);
  });
  await download.start();
  const [first, second, third] = Object.keys(files);
  assert.deepEqual(calls, [first, second, second, third]);
  assert.deepEqual(urls.map(u => u.hostname), ['modelscope.cn', 'modelscope.cn', 'huggingface.co', 'modelscope.cn']);
  assert.ok(statuses.every(s => s.bytes <= s.total));
  assert.equal(download.status().state, 'ready');
  assert.equal(download.status().bytes, download.status().total);
  assert.deepEqual(fs.readdirSync(directory), ['model']);
  assert.deepEqual(fs.readFileSync(path.join(directory, 'model', second)), Buffer.from(second));
});

test('a connection failure can switch sources, a full disk stops the download immediately', async t => {
  for (const code of ['ECONNRESET', 'ENOSPC']) {
    const { download, calls, urls, directory } = fixture(t, (_data, count) => {
      if (count === 1) throw Object.assign(new Error(code), { code });
    });
    await download.start();
    if (code === 'ENOSPC') {
      assert.equal(calls.length, 1);
      assert.equal(download.status().code, 'ZONOS3_DOWNLOAD_DISK');
      assert.deepEqual(fs.readdirSync(directory), []);
    } else {
      assert.equal(urls[1].origin, 'https://huggingface.co');
      assert.equal(download.status().state, 'ready');
    }
  }
});

test('corrupt or truncated ZONOS3 downloads from both sources leave no partial model and can be retried', async t => {
  const { download, directory } = fixture(t, (data, count) => {
    if (count <= 2) return Readable.from([Buffer.alloc(data.length)]);
    if (count <= 4) return Readable.from([data.subarray(1)]);
    if (count <= 6) return Readable.from([data, data]);
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    await download.start();
    assert.equal(download.status().state, 'error');
    assert.equal(download.status().code, 'ZONOS3_DOWNLOAD_INTEGRITY');
    assert.deepEqual(fs.readdirSync(directory), []);
  }
  await download.start();
  assert.equal(download.status().state, 'ready');
});

test('cancel and dispose close an in-flight ZONOS3 stream and remove only its staging folder', async t => {
  for (const action of ['cancel', 'dispose']) {
    const stream = new PassThrough();
    const started = Promise.withResolvers();
    const { download, statuses, directory, calls } = fixture(t, (_data, count, { signal }) => {
      if (count === 2) {
        started.resolve(signal);
        return stream;
      }
    });
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'preset.npy'), 'unchanged');
    const pending = download.start();
    const signal = await started.promise;
    const previous = statuses.length;
    download[action]();
    await pending;
    assert(signal.aborted);
    assert.equal(calls.length, 2);
    assert(stream.destroyed);
    assert.deepEqual(fs.readdirSync(directory), ['preset.npy']);
    if (action === 'dispose') {
      await download.start();
      assert.equal(statuses.length, previous);
    } else {
      assert.equal(statuses.at(-1).state, 'cancelled');
      await download.start();
      assert.equal(download.status().state, 'ready');
    }
  }
});

test('an unrelated existing model directory is never replaced', async t => {
  const { directory, download, calls } = fixture(t);
  fs.mkdirSync(path.join(directory, 'model'), { recursive: true });
  const original = path.join(directory, 'model', 'local.gguf');
  fs.writeFileSync(original, 'mine');
  await download.start();
  assert.equal(download.status().code, 'ZONOS3_DOWNLOAD_TARGET');
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(original, 'utf8'), 'mine');
});
