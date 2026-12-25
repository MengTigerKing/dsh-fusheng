import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveElectronExecutable } from '../src/host/electron-runtime.js';
import { VoiceAgentHost } from '../src/host/voice-agent-host.js';

const executable = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';

function fixture(t, script) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fusheng-installer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packageFile = path.join(dir, 'package.json');
  writeFileSync(packageFile, JSON.stringify({ version: '44.0.0' }));
  writeFileSync(path.join(dir, 'install.js'), [
    "const fs = require('node:fs');",
    'const executable = ' + JSON.stringify(executable) + ';',
    "fs.appendFileSync('attempts', JSON.stringify({mirror:process.env.ELECTRON_MIRROR,dir:process.env.ELECTRON_CUSTOM_DIR,remote:process.env.electron_use_remote_checksums,private:process.env.DSH_TEST_PRIVATE})+'\\n');",
    script,
  ].join('\n'));
  const events = [];
  const opts = {
    packageFile, env: { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: '', DSH_VOICE_AGENT_ELECTRON: '',
      ELECTRON_MIRROR: '', npm_config_electron_mirror: '', electron_use_remote_checksums: '1', DSH_TEST_PRIVATE: 'private' },
    log: { write: (name, info) => events.push({ name, ...info }) }, sleep: async () => {},
  };
  const attempts = () => readFileSync(path.join(dir, 'attempts'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { dir, opts, events, attempts };
}

test('offline first attempt retries on the domestic mirror without blocking the host, then reuses the install', async t => {
  const f = fixture(t, [
    "if (!fs.existsSync('retry')) { fs.writeFileSync('retry','1'); process.exit(1); }",
    "fs.mkdirSync(require('node:path').dirname('dist/'+executable), {recursive:true});",
    "fs.writeFileSync('dist/'+executable,'test');fs.writeFileSync('dist/version','44.0.0');",
    "fs.writeFileSync('path.txt',executable);",
  ].join('\n'));
  let ticked = false;
  setImmediate(() => { ticked = true; });
  const file = await resolveElectronExecutable(f.opts);
  assert.ok(ticked);
  assert.equal(file, path.join(f.dir, 'dist', executable));
  assert.equal(await resolveElectronExecutable(f.opts), file);
  assert.deepEqual(f.attempts(), Array(2).fill({ mirror: 'https://npmmirror.com/mirrors/electron/', dir: 'v{{ version }}' }));
});

test('custom mirror, domestic mirror and official fallback are bounded and reject an incomplete install', async t => {
  const f = fixture(t, 'process.exit(0);');
  f.opts.env.ELECTRON_MIRROR = 'https://example.invalid/electron';
  f.opts.env.ELECTRON_CUSTOM_DIR = 'custom';
  await assert.rejects(resolveElectronExecutable(f.opts), { code: 'OVERLAY_DOWNLOAD_FAILED' });
  assert.deepEqual(f.attempts(), [
    { mirror: 'https://example.invalid/electron/', dir: 'custom' },
    { mirror: 'https://npmmirror.com/mirrors/electron/', dir: 'v{{ version }}' }, {},
  ]);
  assert.equal(f.events.filter(e => e.code === 'OVERLAY_RUNTIME_INCOMPLETE').length, 3);
});

test('timeouts stop stalled installers and cancellation prevents the next attempt', async t => {
  const f = fixture(t, 'setInterval(()=>{},1000);');
  const ac = new AbortController();
  f.opts.sleep = async () => ac.abort();
  await assert.rejects(resolveElectronExecutable({ ...f.opts, signal: ac.signal, timeoutMs: 300 }), { name: 'AbortError' });
  assert.equal(f.events.filter(e => e.name === 'electron-download-start').length, 1);
  assert.ok(f.events.some(e => e.code === 'OVERLAY_DOWNLOAD_TIMEOUT'));
});

test('overlapping starts share a single installer and disposing the host cancels it', async t => {
  const f = fixture(t, 'setInterval(()=>{},1000);');
  let calls = 0;
  const host = new VoiceAgentHost({ get() {} }, {
    resolveRuntime({ signal }) { calls++; return resolveElectronExecutable({ ...f.opts, signal }); },
    config: { agent: { stateFile: path.join(f.dir, 'state.json') } },
  });
  t.after(() => host.dispose());
  const one = host.startOverlay();
  const two = host.startOverlay();
  try {
    for (let i = 0; i < 150 && !existsSync(path.join(f.dir, 'attempts')); i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(calls, 1);
    assert.equal(f.attempts().length, 1);
  } finally { host.dispose(); }
  assert.deepEqual(await Promise.all([one, two]), [false, false]);
  assert.equal(host.overlay, null);
});

test('a failed installer stops only the window and allows a later manual retry', async t => {
  const f = fixture(t, 'process.exit(1);');
  const host = new VoiceAgentHost({ get() {} }, {
    resolveRuntime: () => resolveElectronExecutable(f.opts),
    config: { agent: { stateFile: path.join(f.dir, 'state.json') } },
  });
  t.after(() => host.dispose());
  const codes = [];
  host.on('overlay-error', e => codes.push(e.code));
  assert.equal(await host.startOverlay(), false);
  assert.equal(host.disposed, false);
  assert.equal(host.overlay, null);
  assert.equal(host.state, 'idle');
  assert.equal(f.attempts().length, 3);
  assert.deepEqual(f.attempts().at(-1), {});
  assert.equal(await host.startOverlay(), false);
  assert.equal(f.attempts().length, 6);
  assert.deepEqual(codes, ['OVERLAY_DOWNLOAD_FAILED', 'OVERLAY_DOWNLOAD_FAILED']);
});

test('Cordis entry contains startup errors with strict rejection handling and keeps serving requests', t => {
  const f = fixture(t, '');
  const entry = new URL('../index.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', [
    'import { apply } from ' + JSON.stringify(entry) + ';',
    'let cleanup;const ctx={effect(fn){cleanup=fn()},get(){}};',
    "apply(ctx);await new Promise(r=>setTimeout(r,70));cleanup();console.log('host-alive');",
  ].join('\n')], { env: { ...process.env, DSH_HOME: f.dir, DSH_VOICE_AGENT_ELECTRON: path.join(f.dir, 'unavailable.exe') },
    encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /host-alive/);
  const log = readFileSync(path.join(f.dir, 'dsh-voice-agent', 'runtime.log'), 'utf8');
  assert.match(log, /overlay-start-failed/);
  assert.doesNotMatch(log, /overlay-ready/);
});
