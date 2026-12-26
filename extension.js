'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { ensureOpenOcd, findOpenOcd, probeArguments, readProbeDetails, blinkProbe, eraseProbeTarget } = require('./openocd');
const { createProbeDiscovery, selectConnectedProbe } = require('./probes');
const type = 'stm32-firedap';

async function projectFolder(folder) {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const active = vscode.window.activeTextEditor?.document.uri;
  const selected = folder ?? (active && vscode.workspace.getWorkspaceFolder(active)) ??
    (folders.length === 1 ? folders[0] : undefined);
  if (!selected || selected.uri.scheme !== 'file') throw new Error('请先打开 STM32 工程根目录。');

  const files = await fs.readdir(selected.uri.fsPath);
  const projects = files.filter(file => file.endsWith('.ioc'));
  if (projects.length !== 1 || !files.includes('CMakeLists.txt')) {
    throw new Error('请打开包含一个 .ioc 文件和 CMakeLists.txt 的 STM32CubeMX 工程目录。');
  }
  const ioc = await fs.readFile(path.join(selected.uri.fsPath, projects[0]), 'utf8');
  if (!/^Mcu\.CPN=STM32F103C8T6\s*$/m.test(ioc) &&
      !/^Mcu\.UserName=STM32F103C8Tx\s*$/m.test(ioc)) {
    throw new Error('当前版本支持 STM32F103C8T6 工程。请核对工程的芯片型号。');
  }
  return selected;
}

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(String(port)));
    });
  });
}

async function prepareDebug(folder, getProbe, tool, output) {
  const cwd = folder.uri.fsPath;
  if (!(await vscode.workspace.saveAll(false))) throw new Error('保存工程失败，已取消下载。');
  const buildResult = await vscode.commands.executeCommand('cmake.build', folder);
  if (buildResult !== 0) throw new Error('CMake 生成失败或已取消。请查看 CMake 输出后重试。');

  const elfResult = await vscode.commands.executeCommand(
    'st-stm32-ide-debug-launch.get-projects-binary-from-context1', { cwd });
  const program = typeof elfResult === 'string' ? elfResult.replace(/^SELECTED:/, '') : '';
  const relative = path.relative(cwd, program);
  if (!program.toLowerCase().endsWith('.elf') || relative === '..' ||
      relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('当前工程没有可下载的 .elf。请确认 CMake 的生成预设。');
  }
  await fs.access(program);

  let gdb = await vscode.commands.executeCommand('st-stm32-ide-debug-launch.get-gdb-executable');
  if (typeof gdb !== 'string' || !path.isAbsolute(gdb)) {
    const root = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
      'stm32cube', 'bundles', 'gnu-gdb-for-stm32');
    const versions = (await fs.readdir(root)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    gdb = path.join(root, versions[0] ?? '', 'bin', 'arm-none-eabi-gdb.exe');
  }
  await fs.access(gdb);
  const probe = await getProbe();
  const port = await availablePort();
  output.appendLine(`准备下载 ${program}，下载器 ${probe.name} (${probe.model}) ${probe.serial}`);
  return {
    type: 'stgdbtarget',
    request: 'launch',
    name: `${probe.name} · ${path.basename(program)}`,
    cwd,
    gdb,
    program,
    deviceName: 'STM32F103C8T6',
    deviceTrustzone: 'TZ-disabled',
    serverExe: 'openocd.exe',
    serverCwd: tool.bin,
    serverParameters: [
      ...probeArguments(tool, probe),
      '-f', 'target/stm32f1x.cfg',
      '-c', 'adapter speed 1000',
      '-c', 'bindto 127.0.0.1',
      '-c', `gdb port ${port}`,
      '-c', 'tcl port disabled',
      '-c', 'telnet port disabled'
    ],
    serverHost: '127.0.0.1',
    serverPort: port,
    serverStartupDelay: 1000,
    automaticallyKillServer: true,
    serverRtos: { enabled: false },
    runEntry: 'main',
    imagesAndSymbols: [{ imageFileName: program, symbolFileName: program }],
    internalConsoleOptions: 'openOnSessionStart'
  };
}

function activate(context) {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;

  const output = vscode.window.createOutputChannel('STM32 CMSIS-DAP');
  const discovery = createProbeDiscovery(message => output.appendLine(message));
  const changes = new vscode.EventEmitter();
  let probes = [];
  let scan;
  let launching = false;
  let scanError;
  let deviceActionRunning = false;
  let metadataRead;
  const details = new Map();
  const sessions = new Set();
  const aliasKey = probe => `alias.${probe.id.toUpperCase()}`;
  const labelFor = probe => context.globalState.get(aliasKey(probe), probe.name);
  const serialFor = probe => details.get(probe.id)?.serial || probe.serial;
  const transportFor = probe => probe.backend === 'usb_bulk' ? 'v2 · WinUSB' : 'v1 · HID';
  const pickDetails = probe => `${serialFor(probe) || probe.instance} · ${transportFor(probe)}`;
  const view = vscode.window.createTreeView('stm32FireDAP.devices', {
    treeDataProvider: {
      onDidChangeTreeData: changes.event,
      getChildren: () => probes,
      getTreeItem: probe => {
        const item = new vscode.TreeItem(labelFor(probe));
        item.id = probe.id;
        item.description = probe.kind === 'firedap' ? probe.vendor : transportFor(probe);
        const info = details.get(probe.id);
        const firmware = info?.firmware ?? (info?.protocol ? `未报告（DAP 协议 ${info.protocol}）` : '未读取');
        const tooltip = new vscode.MarkdownString();
        tooltip.appendMarkdown(`设备详情：  \n产品 ID：0x${probe.pid}  \n序列 ID：`);
        tooltip.appendText(serialFor(probe) || '未报告');
        tooltip.appendMarkdown(`  \n固件：${firmware}  \n接口：${transportFor(probe)}`);
        item.tooltip = tooltip;
        item.contextValue = probe.kind === 'firedap' ? 'firedapProbe' : 'cmsisDapProbe';
        item.iconPath = new vscode.ThemeIcon('plug');
        return item;
      }
    }
  });

  async function notifyDetected(probe) {
    const settings = vscode.workspace.getConfiguration('stm32FireDAP');
    if (!settings.get('showDeviceNotifications', true)) return;
    const open = '打开“设备和开发板”视图';
    const mute = '不再显示';
    const choice = await vscode.window.showInformationMessage(
      `检测到设备：${labelFor(probe)}（${probe.vendor || transportFor(probe)}）`, open, mute);
    if (choice === open) await vscode.commands.executeCommand('stm32FireDAP.devices.focus');
    if (choice === mute) await settings.update('showDeviceNotifications', false, vscode.ConfigurationTarget.Global);
  }

  function updateDetails() {
    if (metadataRead || launching || deviceActionRunning || sessions.size || vscode.debug.activeDebugSession) return;
    const probe = probes.find(candidate => !details.has(candidate.id));
    if (!probe) return;
    metadataRead = (async () => {
      const installed = await findOpenOcd(context.globalStorageUri.fsPath);
      if (!installed || !probes.includes(probe) || deviceActionRunning || sessions.size) return;
      let info;
      try {
        info = await readProbeDetails(installed, selectConnectedProbe(probes, probe.id));
      } catch (error) {
        output.appendLine(`读取设备详情失败：${error.message}`);
      }
      if (probes.some(candidate => candidate.id === probe.id)) {
        details.set(probe.id, info ?? {});
        changes.fire();
      }
    })().catch(error => output.appendLine(error.message)).finally(() => { metadataRead = undefined; });
  }

  async function refresh() {
    if (scan) return scan;
    scan = discovery.scan().then(found => {
      const added = found.filter(probe => !probes.some(previous => previous.id === probe.id));
      const changed = JSON.stringify(probes) !== JSON.stringify(found);
      for (const id of details.keys()) {
        const current = found.find(probe => probe.id === id);
        const previous = probes.find(probe => probe.id === id);
        if (!current || current.backend !== previous?.backend || current.modelCount !== previous?.modelCount) details.delete(id);
      }
      if (changed) probes = found;
      scanError = undefined;
      view.message = undefined;
      if (changed) changes.fire();
      for (const probe of added) void notifyDetected(probe).catch(error => output.appendLine(error.message));
      updateDetails();
      return found;
    }).catch(error => {
      if (!scanError) output.appendLine(`设备检测失败：${error.message}`);
      scanError = error;
      view.message = '无法读取 Windows USB 设备。请查看 STM32 CMSIS-DAP 输出。';
      return undefined;
    }).finally(() => { scan = undefined; });
    return scan;
  }

  async function selectProbe(item) {
    const found = await refresh();
    if (!found) throw new Error('无法读取 Windows USB 设备。');
    if (item) {
      const connected = found.find(probe => probe.id === item.id);
      if (!connected) throw new Error('所选下载器已经断开。');
      return connected;
    }
    if (found.length === 1) return found[0];
    if (!found.length) throw new Error('未检测到 CMSIS-DAP 下载器。');
    const choice = await vscode.window.showQuickPick(found.map(probe => ({
      label: labelFor(probe), description: pickDetails(probe), probe
    })), { placeHolder: '选择 CMSIS-DAP 下载器' });
    return choice?.probe;
  }

  function reportDeviceError(error) {
    const diagnostic = error.stderr || error.stack || error.message;
    output.appendLine(String(diagnostic));
    const message = /TARGET_MISMATCH/.test(diagnostic)
      ? '实板芯片与当前支持的 STM32F103C8T6 不匹配，已取消擦除。'
      : error.stderr ? '设备操作失败。请查看「STM32 CMSIS-DAP」输出。' : error.message;
    void vscode.window.showErrorMessage(`CMSIS-DAP：${message}`);
  }

  function deviceCommand(command, action) {
    return vscode.commands.registerCommand(`stm32FireDAP.${command}`, async item => {
      try {
        const probe = await selectProbe(item);
        if (probe) await action(probe);
      } catch (error) {
        reportDeviceError(error);
      }
    });
  }

  async function runDeviceAction(probe, title, action, requireSingleProbe = false) {
    if (launching || deviceActionRunning || sessions.size || vscode.debug.activeDebugSession) {
      throw new Error('请结束当前设备操作或调试会话后重试。');
    }
    deviceActionRunning = true;
    try {
      await metadataRead;
      return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async progress => {
        const tool = await ensureOpenOcd(context.globalStorageUri.fsPath, message => progress.report({ message }));
        const connected = await refresh();
        const selected = selectConnectedProbe(connected, probe.id);
        if (requireSingleProbe && (selected.kind !== 'firedap' || connected.length !== 1)) {
          throw new Error('请只连接要擦除的 FireDAP 下载器。');
        }
        return action(tool, selected);
      });
    } finally {
      deviceActionRunning = false;
    }
  }

  async function resolveDebugConfiguration(folder, config) {
    if (launching || deviceActionRunning || sessions.size || vscode.debug.activeDebugSession?.configuration?.serverExe === 'openocd.exe') {
      void vscode.window.showWarningMessage('请先结束当前设备操作或 OpenOCD 调试，再启动 CMSIS-DAP。');
      return undefined;
    }
    launching = true;
    try {
      await metadataRead;
      const project = await projectFolder(folder);
      const found = await refresh();
      if (!found) throw new Error('无法读取 Windows USB 设备。');
      let probe = config.probeId ? selectConnectedProbe(found, config.probeId) : found[0];
      if (!probe) throw new Error('未检测到 CMSIS-DAP 下载器。请检查 USB 连接后重试。');
      if (!config.probeId && found.length > 1) {
        const choice = await vscode.window.showQuickPick(found.map(value => ({
          label: labelFor(value), description: pickDetails(value), probe: value
        })), { placeHolder: '选择用于下载的 CMSIS-DAP 下载器' });
        if (!choice) return undefined;
        probe = choice.probe;
      }
      selectConnectedProbe(found, probe.id);
      return await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'CMSIS-DAP · 准备下载并调试'
      }, async progress => {
        const tool = await ensureOpenOcd(context.globalStorageUri.fsPath,
          message => progress.report({ message }));
        progress.report({ message: '生成当前工程并确定下载文件' });
        return prepareDebug(project, async () => selectConnectedProbe(await refresh(), probe.id), tool, output);
      });
    } catch (error) {
      output.appendLine(error.stack ?? String(error));
      void vscode.window.showErrorMessage(`CMSIS-DAP：${error.message}`);
      return undefined;
    } finally {
      launching = false;
    }
  }

  context.subscriptions.push(output, discovery, changes, view,
    vscode.debug.onDidStartDebugSession(session => {
      if (session.configuration.serverExe === 'openocd.exe') sessions.add(session.id);
    }),
    vscode.debug.onDidTerminateDebugSession(session => sessions.delete(session.id)),
    vscode.debug.registerDebugConfigurationProvider(type, { resolveDebugConfiguration }),
    vscode.debug.registerDebugConfigurationProvider(type, {
      provideDebugConfigurations: async () => (await refresh() ?? []).map(probe => ({
        type, request: 'launch', name: `${labelFor(probe)} (${pickDetails(probe)})`, probeId: probe.id
      }))
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    vscode.commands.registerCommand('stm32FireDAP.refresh', async () => {
      details.clear();
      await refresh();
      changes.fire();
    }),
    deviceCommand('rename', async probe => {
      const input = await vscode.window.showInputBox({
        title: '重命名设备', value: labelFor(probe),
        prompt: '留空恢复默认名称',
        validateInput: text => text.trim().length > 60 ? '设备名称最多 60 个字符。' : undefined
      });
      if (input === undefined) return;
      await context.globalState.update(aliasKey(probe), input.trim() || undefined);
      changes.fire();
    }),
    vscode.commands.registerCommand('stm32FireDAP.firmware', () =>
      vscode.env.openExternal(vscode.Uri.parse('https://doc.embedfire.com/stm32_products/must_read/zh/latest/doc/quickstart/DAP/DAP.html'))),
    deviceCommand('identify', async probe => {
      await runDeviceAction(probe, '正在闪烁下载器指示灯', blinkProbe);
      void vscode.window.showInformationMessage('已发送闪烁指令。请查看下载器的状态灯。');
    }),
    deviceCommand('copySerial', async probe => {
      await metadataRead;
      const serial = serialFor(probe);
      if (!serial) throw new Error('此下载器没有报告序列号。');
      await vscode.env.clipboard.writeText(serial);
      void vscode.window.showInformationMessage('序列号已复制到剪贴板。');
    }),
    deviceCommand('erase', async probe => {
      if (probe.kind !== 'firedap' || (await refresh())?.length !== 1) throw new Error('请只连接要擦除的 FireDAP 下载器。');
      const confirm = '确认擦除';
      const choice = await vscode.window.showWarningMessage('整片芯片擦除', {
        modal: true,
        detail: `将通过 ${labelFor(probe)}（${serialFor(probe)}）擦除所连接 STM32F103C8T6 的全部片内 Flash。程序和数据将无法恢复。`
      }, confirm);
      if (choice !== confirm) return;
      await runDeviceAction(probe, '正在擦除 STM32F103C8T6', eraseProbeTarget, true);
      void vscode.window.showInformationMessage('整片芯片擦除完成。');
    })
  );
  if (vscode.workspace.workspaceFolders?.length) {
    void refresh();
    const interval = setInterval(() => void refresh(), 3000);
    context.subscriptions.push({ dispose: () => clearInterval(interval) });
  }
}

module.exports = { activate };
