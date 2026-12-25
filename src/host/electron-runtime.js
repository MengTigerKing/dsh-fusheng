import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { AdapterError } from '../adapters/errors.js';

const require = createRequire(import.meta.url);
const mirror = 'https://npmmirror.com/mirrors/electron/';
const retryDelays = [0, 1000, 3000];
const installerKeys = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'HOME', 'TMP', 'TEMP',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ELECTRON_GET_USE_PROXY', 'ELECTRON_CONFIG_CACHE',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'XDG_CACHE_HOME', 'LANG', 'LC_ALL',
]);

function installed(directory, executable, version) {
  try {
    const dist = path.join(directory, 'dist');
    const target = path.join(dist, executable);
    if (readFileSync(path.join(directory, 'path.txt'), 'utf8').trim() === executable
      && readFileSync(path.join(dist, 'version'), 'utf8').trim().replace(/^v/, '') === version
      && existsSync(target)) return target;
  } catch { /* Incomplete installs are handled by Electron's own installer. */ }
}

// Electron 44's main entry may call spawnSync on first use. Only load its
// metadata here. Its installer runs out of process with bundled checksums.
function runInstaller(directory, env, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(process.execPath, [path.join(directory, 'install.js')], {
      cwd: directory, env, stdio: 'ignore', windowsHide: true,
    });
    let failure;
    const stop = () => { if (child.exitCode === null) child.kill(); };
    const timer = setTimeout(() => {
      failure = new AdapterError('OVERLAY_DOWNLOAD_TIMEOUT', 'Electron 下载超时。');
      stop();
    }, timeoutMs);
    timer.unref();
    signal?.addEventListener('abort', stop, { once: true });
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new AdapterError('OVERLAY_DOWNLOAD_FAILED', 'Electron 安装进程未能完成。'));
    });
  });
}

export async function resolveElectronExecutable({
  override, signal, log, env = process.env, timeoutMs = 180000, sleep = wait,
  packageFile,
} = {}) {
  signal?.throwIfAborted();
  const executable = process.platform === 'win32' ? 'electron.exe'
    : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  const configured = override ?? env.DSH_VOICE_AGENT_ELECTRON;
  if (configured || env.ELECTRON_OVERRIDE_DIST_PATH) {
    const file = configured || path.join(env.ELECTRON_OVERRIDE_DIST_PATH, executable);
    if (typeof file === 'string' && existsSync(file)) return file;
    throw new AdapterError('OVERLAY_RUNTIME_MISSING', '指定的 Electron 可执行文件不存在。');
  }
  let directory, version;
  try {
    const file = packageFile ?? require.resolve('electron/package.json');
    directory = path.dirname(file);
    version = JSON.parse(readFileSync(file, 'utf8')).version;
  } catch (cause) {
    throw new AdapterError('OVERLAY_RUNTIME_MISSING', '缺少 Electron 依赖，请重新安装浮声。', { cause });
  }
  const local = installed(directory, executable, version);
  if (local) return local;
  if (!existsSync(path.join(directory, 'install.js'))) {
    throw new AdapterError('OVERLAY_RUNTIME_MISSING', '缺少 Electron 安装程序，请重新安装浮声。');
  }

  const base = Object.fromEntries(Object.entries(env).filter(([key]) => installerKeys.has(key.toUpperCase())));
  base.ELECTRON_RUN_AS_NODE = '1';
  const custom = env.ELECTRON_MIRROR || env.npm_config_electron_mirror;
  const sources = custom ? ['custom', 'npmmirror', 'github'] : ['npmmirror', 'npmmirror', 'github'];
  let cause;
  for (const [index, source] of sources.entries()) {
    if (index) await sleep(retryDelays[index], undefined, { signal });
    signal?.throwIfAborted();
    const ready = installed(directory, executable, version);
    if (ready) return ready;
    const childEnv = { ...base };
    if (source === 'npmmirror') {
      childEnv.ELECTRON_MIRROR = mirror;
      childEnv.ELECTRON_CUSTOM_DIR = 'v{{ version }}';
    } else if (source === 'custom') {
      childEnv.ELECTRON_MIRROR = custom.endsWith('/') ? custom : custom + '/';
      const dir = env.ELECTRON_CUSTOM_DIR || env.npm_config_electron_custom_dir;
      if (dir) childEnv.ELECTRON_CUSTOM_DIR = dir;
    }
    const attempt = index + 1;
    log?.write('electron-download-start', { source, attempt });
    try {
      await runInstaller(directory, childEnv, signal, timeoutMs);
      signal?.throwIfAborted();
      const file = installed(directory, executable, version);
      if (!file) throw new AdapterError('OVERLAY_RUNTIME_INCOMPLETE', 'Electron 安装不完整。');
      log?.write('electron-download-ready', { source, attempt });
      return file;
    } catch (error) {
      signal?.throwIfAborted();
      cause = error;
      log?.write('electron-download-failed', { source, attempt, code: error?.code ?? 'UNKNOWN' });
    }
  }
  throw new AdapterError('OVERLAY_DOWNLOAD_FAILED', 'Electron 下载失败，已停止启动悬浮窗。请检查网络后重新启用浮声。', { cause });
}
