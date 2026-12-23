import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// A remote desktop can expose extra display adapters, even on a CPU-only PC.
// Check all controllers, including integrated GPUs, independently of Electron's
// own choice of renderer. Keep device identifiers out of logs and IPC.
export function hasHardwareGpu(controllers) {
  if (!Array.isArray(controllers)) throw new TypeError('Invalid GPU inventory');
  return controllers.some(device =>
    device?.ConfigManagerErrorCode === 0 && device.Status === 'OK' &&
    /^(PCI|ACPI)\\/i.test(device.PNPDeviceID) && device.Name &&
    !/virtual|remote display|basic (display|render)|基本(显示|呈现)|虚拟|远程显示|vmware|hyper-v|virtio|qxl|parallels|swiftshader/i.test(device.Name));
}

async function queryWindowsGpu() {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(powershell, [
    '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8\n' +
    '$cards = @(Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object Name,Status,ConfigManagerErrorCode,PNPDeviceID)\n' +
    'ConvertTo-Json -Compress -InputObject $cards',
  ], { timeout: 6000, windowsHide: true, encoding: 'utf8' });
  return hasHardwareGpu(JSON.parse(stdout.replace(/^\uFEFF/, '')));
}

export class QwenGpu {
  #query;
  #pending;
  state = 'checking';

  constructor(query = queryWindowsGpu) {
    this.#query = query;
  }

  check() {
    return this.#pending ??= Promise.resolve().then(this.#query).then(
      found => this.state = found ? 'ready' : 'missing',
      () => this.state = 'unknown',
    );
  }
}
