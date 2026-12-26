'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const release = 'xpack-openocd-0.12.0-7';
const archiveName = `${release}-win32-x64.zip`;
const downloadUrl = `https://github.com/xpack-dev-tools/openocd-xpack/releases/download/v0.12.0-7/${archiveName}`;
const sha256 = '6bfd3c97135aafef8affc9af1acf34fd0e2b9ca26044506f6abd7f95b7630052';

function pathsFor(root) {
  return { bin: path.join(root, 'bin'), scripts: path.join(root, 'openocd', 'scripts') };
}

async function isInstalled(root) {
  const { bin, scripts } = pathsFor(root);
  try {
    await Promise.all([
      fs.access(path.join(bin, 'openocd.exe')),
      fs.access(path.join(scripts, 'interface', 'cmsis-dap.cfg')),
      fs.access(path.join(scripts, 'target', 'stm32f1x.cfg'))
    ]);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function ensureOpenOcd(storage, report = () => {}) {
  const destination = path.join(storage, release);
  if (await isInstalled(destination)) return pathsFor(destination);

  await fs.mkdir(storage, { recursive: true });
  const staging = await fs.mkdtemp(path.join(storage, 'openocd-'));
  try {
    report('首次使用，正在下载并校验 OpenOCD');
    const response = await fetch(downloadUrl, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error(`OpenOCD 下载失败（HTTP ${response.status}）`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(archive).digest('hex') !== sha256) {
      throw new Error('OpenOCD 安装包校验失败。');
    }
    const zip = path.join(staging, archiveName);
    await fs.writeFile(zip, archive);
    const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
    await exec(tar, ['-xf', zip, '-C', staging], { windowsHide: true, timeout: 30000 });
    const extracted = path.join(staging, release);
    if (!(await isInstalled(extracted))) throw new Error('OpenOCD 解压后缺少程序或脚本。');
    try {
      await fs.rename(extracted, destination);
    } catch (error) {
      if (!(await isInstalled(destination))) throw error;
    }
    return pathsFor(destination);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function findOpenOcd(storage) {
  const root = path.join(storage, release);
  return await isInstalled(root) ? pathsFor(root) : undefined;
}

function probeArguments(tool, probe) {
  const args = [
    '-s', tool.scripts,
    '-f', 'interface/cmsis-dap.cfg',
    '-c', `cmsis-dap backend ${probe.backend}`,
    '-c', `cmsis-dap vid_pid 0x${probe.vid} 0x${probe.pid}`
  ];
  if (probe.selectorSerial) args.push('-c', `adapter serial ${probe.selectorSerial}`);
  if (probe.backend === 'usb_bulk' && probe.usbInterface !== undefined) {
    args.push('-c', `cmsis-dap usb interface ${probe.usbInterface}`);
  }
  args.push('-c', 'transport select swd');
  return args;
}

async function runProbe(tool, probe, commands, withTarget = false) {
  const args = [...probeArguments(tool, probe)];
  if (withTarget) args.push('-f', 'target/stm32f1x.cfg');
  args.push('-c', 'adapter speed 1000', '-c', 'gdb port disabled',
    '-c', 'tcl port disabled', '-c', 'telnet port disabled', '-c', 'init');
  for (const command of commands) args.push('-c', command);
  args.push('-c', 'shutdown');
  const result = await exec(path.join(tool.bin, 'openocd.exe'), args, {
    cwd: tool.bin, windowsHide: true, timeout: 15000
  });
  return `${result.stdout}\n${result.stderr}`;
}

async function readProbeDetails(tool, probe) {
  const output = await runProbe(tool, probe, ['cmsis-dap cmd 0x00 0x09']);
  const reported = output.match(/Returned data ([0-9a-f]{2}) ((?:[0-9a-f]{2}\s+){2}[0-9a-f]{2})/i);
  const length = reported ? parseInt(reported[1], 16) : 0;
  const product = length > 0 && length <= 3
    ? Buffer.from(reported[2].split(/\s+/).slice(0, length).join(''), 'hex').toString('ascii').replace(/\0+$/, '')
    : '';
  return {
    serial: output.match(/CMSIS-DAP:\s*Serial#\s*=\s*([\w.-]+)/i)?.[1],
    firmware: /^[\w.-]+$/.test(product) ? product : undefined,
    protocol: output.match(/CMSIS-DAP:\s*FW Version\s*=\s*([\w.-]+)/i)?.[1]
  };
}

async function blinkProbe(tool, probe) {
  const pattern = [];
  for (let index = 0; index < 3; index++) {
    pattern.push('cmsis-dap cmd 0x01 0x00 0x01', 'sleep 250',
      'cmsis-dap cmd 0x01 0x00 0x00', 'sleep 250');
  }
  const result = await runProbe(tool, probe, pattern);
  const statuses = [...result.matchAll(/Returned data ([0-9a-f]{2})/ig)];
  if (statuses.length !== 6 || statuses.some(status => status[1] !== '00')) {
    throw new Error('下载器未确认指示灯命令。');
  }
}

async function eraseProbeTarget(tool, probe) {
  const result = await runProbe(tool, probe, [
    `halt
    set chip_id [lindex [read_memory 0xe0042000 32 1] 0]
    set flash_kib [lindex [read_memory 0x1ffff7e0 16 1] 0]
    if {($chip_id & 0xfff) != 0x410 || $flash_kib != 64} {
      resume
      error TARGET_MISMATCH
    }
    flash probe 0
    stm32f1x mass_erase 0`
  ], true);
  if (!/mass erase complete/i.test(result)) throw new Error('OpenOCD 未确认整片擦除成功。');
}

module.exports = { ensureOpenOcd, findOpenOcd, probeArguments, readProbeDetails, blinkProbe, eraseProbeTarget };
