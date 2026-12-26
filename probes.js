'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const usbDevice = /^USB\\VID_([0-9a-f]{4})&PID_([0-9a-f]{4})\\([^\\]+)$/i;
const selectorSerial = /^[a-z0-9_.&-]{1,126}$/i;
const fireDapId = '0416:5021';
const scanner = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$native = $true
try { Add-Type -Path $env:STM32_DAP_SCANNER } catch {
    $native = $false
    [Console]::Error.WriteLine($_.Exception.Message)
}
while ($null -ne [Console]::ReadLine()) {
    try {
        if ($native) {
            try {
                [Console]::WriteLine(([CmsisDapUsb]::Read() | ConvertTo-Json -Depth 4 -Compress))
                continue
            } catch { [Console]::Error.WriteLine($_.Exception.Message) }
        }
        $filter = "Present = TRUE AND DeviceID LIKE 'USB%VID_0416%PID_5021%'"
        $ids = @(Get-CimInstance Win32_PnPEntity -Filter $filter | ForEach-Object { $_.DeviceID })
        [Console]::WriteLine((@{usbIds = $ids; interfaces = @()} | ConvertTo-Json -Compress))
    } catch {
        [Console]::WriteLine((@{error = $_.Exception.Message} | ConvertTo-Json -Compress))
    }
}
`;

function descriptor(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 126) : '';
}

function collectProbes(snapshot) {
  if (!Array.isArray(snapshot.usbIds) || !Array.isArray(snapshot.interfaces)) {
    throw new Error('USB 扫描返回了无效的设备列表。');
  }

  const devices = new Map();
  const modelCounts = new Map();
  for (const value of snapshot.usbIds) {
    const id = typeof value === 'string' ? value.toUpperCase() : '';
    const match = usbDevice.exec(id);
    if (!match || devices.has(id)) continue;
    const [, vid, pid, instance] = match;
    const model = `${vid}:${pid}`.toLowerCase();
    devices.set(id, { id, vid, pid, model, instance });
    modelCounts.set(model, (modelCounts.get(model) ?? 0) + 1);
  }

  const probes = new Map();
  // Keep the original hardware-ID detection and exact HID routing for ordinary FireDAP.
  for (const device of devices.values()) {
    if (device.model !== fireDapId) continue;
    const serial = selectorSerial.test(device.instance) && !device.instance.includes('&') ? device.instance : '';
    probes.set(device.id, {
      ...device, kind: 'firedap', backend: 'hid', name: 'FireDAP CMSIS-DAP', vendor: '野火',
      serial, selectorSerial: serial
    });
  }

  for (const entry of snapshot.interfaces) {
    const device = devices.get(entry.id?.toUpperCase());
    if (!device || device.model === fireDapId) continue;
    const product = descriptor(entry.product);
    const vendor = descriptor(entry.manufacturer);
    const serial = descriptor(entry.serial);
    const backend = entry.backend;
    const usbInterface = Number.isInteger(entry.usbInterface) && entry.usbInterface >= 0 && entry.usbInterface <= 255
      ? entry.usbInterface : undefined;
    if (backend !== 'usb_bulk' && (backend !== 'hid' || !/CMSIS-DAP/i.test(product))) continue;

    const current = probes.get(device.id);
    const priority = backend === 'hid' ? 2 : entry.descriptorRead ? 3 : 1;
    // A dual-mode probe is one physical item. Prefer a working v2 interface over HID.
    if (current && current.priority >= priority) continue;
    probes.set(device.id, {
      ...device, kind: 'cmsis-dap', backend, usbInterface, vendor, priority,
      name: product || (backend === 'usb_bulk' ? 'CMSIS-DAP v2' : 'CMSIS-DAP v1'),
      serial, selectorSerial: serial === entry.serial && selectorSerial.test(serial) ? serial : ''
    });
  }

  return [...probes.values()].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ priority, ...probe }) => ({ ...probe, modelCount: modelCounts.get(probe.model) }));
}

function selectConnectedProbe(found, id) {
  if (!found) throw new Error('无法读取 Windows USB 设备。');
  const probe = found.find(candidate => candidate.id === id);
  if (!probe) throw new Error('所选 CMSIS-DAP 下载器已经断开。');
  const sameModel = found.filter(candidate => candidate.model === probe.model);
  if (probe.modelCount > 1 && (!probe.selectorSerial || sameModel.length !== probe.modelCount ||
      sameModel.some(candidate => candidate.id !== id && (!candidate.selectorSerial ||
        candidate.selectorSerial.toUpperCase() === probe.selectorSerial.toUpperCase())))) {
    throw new Error('无法唯一识别所选下载器。请只保留要使用的同型号下载器，再重试。');
  }
  return probe;
}

function createProbeDiscovery(log) {
  let worker;
  let pending;

  function finish(error, value) {
    if (!pending) return;
    const { timer, resolve, reject } = pending;
    pending = undefined;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(value);
  }

  function stop(processToStop, error) {
    if (processToStop !== worker) return;
    worker = undefined;
    processToStop?.kill();
    finish(error);
  }

  function start() {
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', scanner], {
      windowsHide: true,
      env: { ...process.env, STM32_DAP_SCANNER: path.join(__dirname, 'windows-probes.cs') }
    });
    worker = child;
    createInterface({ input: child.stdout }).on('line', line => {
      if (child !== worker || !pending) return;
      try {
        const snapshot = JSON.parse(line);
        if (snapshot.error) throw new Error(snapshot.error);
        finish(undefined, collectProbes(snapshot));
      } catch (error) { finish(error); }
    });
    child.stderr.setEncoding('utf8').on('data', line => log(line.trim()));
    child.on('error', error => stop(child, error));
    child.stdin.on('error', error => stop(child, error));
    child.on('exit', () => stop(child, new Error('Windows USB 扫描进程已退出。')));
    return child;
  }

  return {
    scan() {
      if (pending) return pending.result;
      const child = worker ?? start();
      let complete;
      let fail;
      const result = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
      const timer = setTimeout(() => stop(child, new Error('Windows USB 扫描超时。')), 9000);
      pending = { result, timer, resolve: complete, reject: fail };
      child.stdin.write('\n');
      return result;
    },
    dispose() { stop(worker, new Error('USB 扫描已结束。')); }
  };
}

module.exports = { collectProbes, createProbeDiscovery, selectConnectedProbe };
