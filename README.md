# STM32 CMSIS-DAP

STM32 CMSIS-DAP 是 STM32CubeIDE for VS Code 的第三方补充扩展，支持 FireDAP 和符合下列条件的 CMSIS-DAP 下载器。在 VS Code 的「运行和调试」中选择 **STM32 CMSIS-DAP**，扩展会编译当前 STM32CubeMX 工程，找到对应的 `.elf`，再通过选中的下载器烧录并打开调试工具条。使用时无需手动创建或修改 `launch.json`。

[下载最新版 VSIX](https://github.com/IncomparableX/stm32-cmsis-dap/releases/latest) · [更新日志](CHANGELOG.md) · [MIT 许可证](LICENSE)

## 适用范围

| 项目 | 当前支持 |
| --- | --- |
| 系统 | Windows x64，VS Code 1.95 或更高版本 |
| 下载器 | 普通 FireDAP `0416:5021`、USB 产品名包含 `CMSIS-DAP` 的 v1 HID 下载器，以及注册标准 CMSIS-DAP 接口 GUID 的 v2 WinUSB 下载器 |
| 目标芯片 | STM32F103C8T6，通过 SWD 连接 |
| 工程 | STM32CubeMX 生成的 CMake 工程，根目录有 `.ioc` 和 `CMakeLists.txt` |
| 扩展依赖 | STM32CubeIDE for VS Code 提供的 Generic GDB Server，以及 CMake Tools |

已用普通 FireDAP 和 STM32F103C8T6 实板验证编译、烧录、回读校验以及在 `main()` 暂停。其他 v1、v2 下载器已覆盖识别和选择逻辑测试，型号兼容性以实测为准。

## 安装与使用

1. 在 VS Code 的扩展面板安装 **STM32CubeIDE for Visual Studio Code**。
2. 从 [GitHub Releases](https://github.com/IncomparableX/stm32-cmsis-dap/releases/latest) 下载 `.vsix` 安装包。在扩展面板右上角点 **⋯ → 从 VSIX 安装**，选择该文件。两个扩展应安装在同一个 VS Code 配置文件中。已安装旧版 STM32 FireDAP 时，可直接安装新版完成升级。
3. 打开 STM32 工程根目录，接上下载器和 SWD 线，并给目标板供电。检测到下载器后，右下角会弹出通知。「运行和调试」侧栏的 **CMSIS-DAP 设备** 可查看设备信息。
4. 在 CMake 中选 **Debug** 预设。打开 **运行和调试**，点击蓝色按钮，在顶部选择 **STM32 CMSIS-DAP**。连接多个下载器时，会接着让你选择实际设备。已有调试配置时，可用顶部下拉框中的自动调试配置，或通过命令面板运行 **调试：选择并开始调试**。
5. 扩展会先保存并编译当前工程。烧录成功后会打开调试控制台，默认在 `main()` 停住。按 **F5** 继续运行，或用调试工具条单步执行。

首次烧录调试需要联网获取 [xPack OpenOCD 0.12.0-7](https://github.com/xpack-dev-tools/openocd-xpack/releases/tag/v0.12.0-7)。扩展校验 SHA-256 后将工具保存到自己的 VS Code 存储目录。同一台电脑的同一 VS Code 配置文件可在多个工程中共用这份工具。

### 使用截图

![VS Code 的运行和调试面板，左侧 CMSIS-DAP 设备列表已识别 FireDAP](docs/images/vscode-device-detection.png)

图中左侧「CMSIS-DAP 设备」已列出 **FireDAP CMSIS-DAP**。使用本扩展时，在这里确认下载器已连接，再点击上方的「运行和调试」。底部控制台保留了上一次调试会话的日志。 [查看原尺寸截图](docs/images/vscode-device-detection.png)

## 设备操作

| 操作 | 行为 |
| --- | --- |
| 重命名设备 | 保存设备在本机 VS Code 中的显示名称，留空可恢复默认名称 |
| 查看固件说明 | FireDAP 设备可打开野火官方文档 |
| 闪烁 | 向下载器发送状态灯指令，亮灯效果取决于下载器固件 |
| 复制序列号 | 将界面显示的序列 ID 复制到剪贴板 |
| 整片芯片擦除 | 单个 FireDAP 连接时可用。确认后检查目标芯片和 Flash 容量，再擦除片内 Flash 的程序和数据 |

## 常见问题

- **能看到下载器，但无法启动调试。** 设备列表反映的是 USB 连接。检查目标板供电、SWDIO、SWCLK 和共地，再查看「调试控制台」或「输出 → STM32 CMSIS-DAP」。
- **CMSIS-DAP 已识别，官方设备列表仍显示「未检测到设备」。** 使用本扩展时，以独立的「CMSIS-DAP 设备」列表为准。
- **能看到多台同型号下载器，但无法选定。** 设备未报告可用于区分的序列号时，请只保留要使用的同型号下载器，避免把程序写到另一块板。
- **Windows 能看到 USB 设备，但扩展没有显示。** v1 需要设备正确报告 CMSIS-DAP HID 产品名，v2 需要固件和驱动注册标准 CMSIS-DAP WinUSB 接口。不同硬件和驱动版本的兼容性以实测为准。
- **找不到 `.elf`。** 确认打开的是工程根目录，并检查 CMake 的构建预设和编译输出。编译失败时扩展会取消下载。
- **首次下载 OpenOCD 失败。** 确认电脑可访问 GitHub Releases，再重新启动调试。

## 技术栈

| 环节 | 技术与实现 |
| --- | --- |
| VS Code 界面 | JavaScript、Node.js、VS Code Extension API。[`extension.js`](extension.js) 提供设备列表、通知和动态调试配置 |
| Windows 设备识别 | Windows PowerShell 启动扫描进程。[`probes.js`](probes.js) 管理扫描与设备选择，[`windows-probes.cs`](windows-probes.cs) 通过 C# P/Invoke 调用 Windows Configuration Manager、HID 和 WinUSB API |
| 工程构建 | CMake Tools 根据当前预设编译 STM32CubeMX 工程，STM32Cube 扩展提供对应的 `.elf` 路径 |
| 烧录与调试 | STM32Cube Generic GDB Server 启动 Arm GDB 与 xPack OpenOCD。[`openocd.js`](openocd.js) 负责获取 OpenOCD、生成连接参数和执行下载器操作，OpenOCD 通过 CMSIS-DAP 和 SWD 访问目标芯片 |
| 测试与打包 | Node.js `node:test` 执行[回归测试](test/probes.test.js)，`@vscode/vsce` 生成 VSIX 安装包 |

## 本地验证与打包

安装 Node.js 后，在项目根目录运行以下命令。

```powershell
node --test
npx --yes @vscode/vsce package -o stm32-cmsis-dap.vsix
```

## 问题反馈

报告问题时请附上 Windows、VS Code 和扩展版本、芯片型号及相关调试输出，提交前请遮盖序列号等个人设备信息。 [提交问题](https://github.com/IncomparableX/stm32-cmsis-dap/issues)

## 许可证

本仓库的扩展源码采用 [MIT 许可证](LICENSE)。OpenOCD 和 STM32Cube 等第三方工具及扩展适用各自的许可证。
