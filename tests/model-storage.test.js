import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelDirectories } from '../src/host/model-storage.js';
import { expectedKwsFiles } from '../src/adapters/local-kws-placeholder.js';
import { kwsDirectory } from '../src/shared/data-paths.js';

function fixture(t) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fusheng paths-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { profile: path.join(temp, 'profile'), root: path.join(temp, 'models', 'voice') };
}

test('first enable creates the download folder and a reusable offline wake model', t => {
  const paths = fixture(t);
  assert.equal(modelDirectories(paths).kws, kwsDirectory);
  assert.equal(existsSync(paths.root), false);
  const models = modelDirectories({ ...paths, prepare: true });
  assert.equal(models.tts, path.join(paths.root, 'tts'));
  assert.equal(existsSync(models.tts), true);
  assert.equal(models.zonos3, path.join(paths.root, 'zonos3'));
  assert.equal(models.kws, path.join(paths.root, 'kws'));
  for (const [key, file] of Object.entries(expectedKwsFiles(models.kws))) {
    assert.deepEqual(readFileSync(file), readFileSync(expectedKwsFiles(kwsDirectory)[key]));
  }
  assert.ok(existsSync(path.join(models.kws, 'LICENSE.txt')));
  const tokens = expectedKwsFiles(models.kws).tokens;
  const text = readFileSync(tokens, 'utf8');
  const otherLineEnding = text.includes('\r\n') ? '\n' : '\r\n';
  writeFileSync(tokens, text.replace(/\r?\n/g, otherLineEnding));
  assert.deepEqual(modelDirectories(paths), models);
  assert.equal(existsSync(paths.profile), false);
});

test('an inaccessible drive falls back to profile downloads and bundled wake', t => {
  const { root, profile } = fixture(t);
  writeFileSync(path.dirname(root), 'file in place of a directory');
  const fallback = modelDirectories({ profile, root, prepare: true });
  assert.equal(fallback.tts, path.join(profile, 'voice', 'tts'));
  assert.equal(existsSync(fallback.tts), true);
  assert.equal(fallback.kws, kwsDirectory);
  const isolated = modelDirectories({ profile, root: null, prepare: true });
  assert.equal(isolated.tts, fallback.tts);
  assert.equal(isolated.kws, fallback.kws);
  assert.equal(isolated.zonos3, path.join(profile, 'voice', 'zonos3'));
});

test('existing custom wake files survive initialization and are never mixed with bundled weights', t => {
  const paths = fixture(t);
  const dir = path.join(paths.root, 'kws');
  mkdirSync(dir, { recursive: true });
  const file = expectedKwsFiles(dir).tokens;
  writeFileSync(file, 'different model');
  assert.equal(modelDirectories({ ...paths, prepare: true }).kws, kwsDirectory);
  assert.equal(readFileSync(file, 'utf8'), 'different model');
  assert.equal(existsSync(expectedKwsFiles(dir).encoder), false);
});

test('a working profile installation is reused when a new target drive becomes available', t => {
  const paths = fixture(t);
  const local = path.join(paths.profile, 'voice', 'tts');
  const zh = 'matcha-icefall-zh-baker/';
  const en = 'matcha-icefall-en_US-ljspeech/';
  const files = ['vocos-22khz-univ.onnx',
    ...['model-steps-3.onnx', 'tokens.txt', 'lexicon.txt', 'phone.fst', 'date.fst', 'number.fst'].map(x => zh + x),
    en + 'model-steps-3.onnx', en + 'tokens.txt',
    ...['phontab', 'phonindex', 'phondata', 'en_dict', 'intonations', 'lang/gmw/en', 'lang/gmw/en-US']
      .map(x => en + 'espeak-ng-data/' + x)];
  for (const filename of files) {
    const full = path.join(local, filename);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, 'fixture');
  }
  assert.equal(modelDirectories({ ...paths, prepare: true }).tts, local);
  assert.equal(existsSync(path.join(paths.root, 'tts')), false);
});
