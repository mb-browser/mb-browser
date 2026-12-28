# Desktop — Windows 开发与使用指南

> 控制面板（Electron）与 CloakBrowser 外置窗口的 Windows 行为说明。架构分层见 [ARCHITECTURE.md](../ARCHITECTURE.md)；本地开发见 [development.md](./development.md)，使用说明见 [desktop-guide.md](./desktop-guide.md)。

## 平台支持

仅支持 **x86_64（win-x64）**。Windows ARM64 不在支持范围：应用启动时检测（Windows NSIS 安装器亦可在安装期拦截）到不支持的平台后，弹出提示并**强制退出**（支持矩阵见 [product.md](./product.md)「支持平台」）。

## macOS / Windows 行为差异

| 行为 | macOS | Windows |
|------|-------|---------|
| 应用菜单 | 系统菜单栏（应用名 → Quit） | 窗口内菜单栏（File → Quit / Alt+F4） |
| 托盘图标 | 菜单栏托盘 | 系统托盘（右下角通知区域） |
| 托盘交互 | 左键点击显示面板 | 左键显示上下文菜单；双击显示面板 |
| 退出快捷键 | Cmd+Q | Alt+F4 / 托盘右击 → Quit |
| 进程终止信号 | SIGTERM / SIGKILL | taskkill /PID /T（优雅）/ taskkill /F（强制） |
| Chromium PID 查询 | `pgrep -f` | PowerShell `Get-CimInstance Win32_Process` 过滤 `CommandLine` |
| 自动隐藏菜单栏 | 否（macOS 菜单在屏幕顶部） | 是（不使用时隐藏） |
| CloakBrowser 路径 | ~/.cloakbrowser | %USERPROFILE%\.cloakbrowser |
| 浏览器数据目录 | ~/Library/Application Support/@mb-browser/desktop/browsers | %APPDATA%/mb-browser/desktop/browsers |
| 设置文件 | ~/.mb-browser/settings.json | %USERPROFILE%\.mb-browser\settings.json |

## 用户操作速查

### 关闭 CloakBrowser 窗口（Browser 窗口）

- 与 macOS 相同：触发同步，Desktop 显示 `Stopping` → `Syncing`。
- **请等到 UI 恢复 Start 按钮**（Ready）再关整个应用或启动同一 browser。

### 关闭控制面板窗口（红叉）

- 与 Alt+F4 相同：先同步运行中的 browser（若有），再**彻底退出** Electron 进程。
- 同步期间请等待 UI 回到 Start（Ready）；勿在 `Syncing` 时强制杀进程。

### 完全退出应用

任选其一：

| 方式 | 说明 |
|------|------|
| **Alt+F4** | 标准 Windows 退出；有 browser 运行时先自动 `stopAllInstances()` |
| 菜单 **File → Quit** | 同 Alt+F4 |
| 系统托盘 **右击 → Quit** | 有 browser 运行时菜单项会标注需同步 |
| 终端 **Ctrl+C / Ctrl+Break**（`pnpm dev:desktop`） | 先停 Desktop（含同步），再停 API；再按一次强制退出 |

### 从系统托盘重新打开

- **双击托盘图标**：重新显示控制面板。

## 主进程模块（开发者）

Windows 与 macOS 共享相同的主进程模块，差异点：

| 文件 | Windows 变化 |
|------|-------------|
| `src/main/tray.ts` | 允许 win32 平台创建托盘；双击显示面板 |
| `src/main/app-menu.ts` | `buildDefaultMenu()` 提供完整 Edit/View/Window/Help 菜单 |
| `src/main/resolve-chromium-pid.ts` | 调用 core 的 `resolveMainProcessPidForBrowserDir`；Windows 走 PowerShell CIM |
| `src/main/index.ts` | 注册 `SIGBREAK`（Ctrl+Break）替代 `SIGTERM` |
| `packages/core/src/browser/process-query.ts` | PowerShell `Get-CimInstance Win32_Process` 查 PID（wmic 已在新版 Windows 移除） |
| `packages/core/src/browser/process-exit.ts` | `taskkill /PID /T`（优雅）与 `/F`（强制）替代 `pgrep` / `SIGTERM` |

## Windows 上的路径与文件占用

- **IPC 发送方校验大小写不敏感**：主进程只接受来自应用自身页面的 IPC，比较的是窗口 URL 与渲染页 `index.html` 的 file URL。Windows 文件系统不区分大小写，且 Chromium 可能把盘符规范化成大写，所以 `win32` 下路径部分按大小写不敏感比较（`isTrustedAppUrl` 的 `platform` 参数）；macOS / Linux 仍严格比较。
- **打包后不认开发服务器地址**：`app.isPackaged` 时忽略 `ELECTRON_RENDERER_URL`，既不加载它也不把它当可信来源。
- **状态文件写入重试**：`settings.json`、同步影子等用「临时文件 → rename」原子替换；`win32` 下 rename 遇 `EPERM` / `EBUSY` / `EACCES` 会重试 6 次（间隔递增，共约 0.6 秒）。其他平台这些错误是真实的权限问题，不重试。
- **设置文件被外部删除 / 损坏**：下一次写入以内存中的设置为底合并（登录态不丢）；损坏的文件仍改名为 `settings.json.corrupt-<时间>` 保留。

## Windows 安装包（NSIS 安装程序）

```bash
# NSIS 安装包（产出 .exe setup）
pnpm run pack:win
```

产物路径：

| 文件 | 说明 |
|------|------|
| `apps/desktop/release/MB Browser-<version>-x64-setup.exe` | NSIS 安装程序 |

配置见 `apps/desktop/electron-builder.yml`。

### 验证清单（Windows）

- [ ] Start browser → 打开网页 → 关 CloakBrowser → Desktop 显示 Syncing → 再 Start 标签页仍在
- [ ] 有 browser 运行时关控制面板红叉 → 先同步 browser 再退出
- [ ] 系统托盘 → 右键菜单显示 Show Control Panel / Quit
- [ ] 系统托盘 → 双击显示面板
- [ ] Alt+F4 有 browser 运行时先同步再退出
- [ ] Ctrl+C / Ctrl+Break 一次：Desktop 先退出；API 后退出
- [ ] 安装包（NSIS）正常安装并启动
- [ ] 首次运行在登录页或设置 →「服务器地址」填服务端地址（检查 → 切换）→ 登录成功后创建/启动浏览器

## 故障排查（Windows）

### Electron 无法启动

确保 Node.js ≥ 22.23、pnpm ≥ 9 已安装，并在项目根目录执行过 `pnpm install`。

### CloakBrowser 未找到

CloakBrowser 首次启动时自动下载到 `%USERPROFILE%\.cloakbrowser`。若被 Windows Defender 拦截，请：

1. 在 Windows Security → Virus & threat protection → Manage settings 中添加排除项
2. 或在终端手动允许：`Add-MpPreference -ExclusionPath "$env:USERPROFILE\.cloakbrowser"`

常见的拦截点：

| 位置 | 表现 |
|------|------|
| `%USERPROFILE%\.cloakbrowser` | 二进制解压被隔离，每次启动都重新下载 |
| 浏览器数据目录（`%APPDATA%\mb-browser\` 或打包版 userData） | 首次写入 / 解压 profile 被扫描，Start 变慢甚至 `EPERM` |
| 安装包 `.exe` | SmartScreen 拦截：More info → Run anyway |

大 profile（数百 MB）被实时保护逐文件扫描会明显拖慢 Stop 的打包与上传；排查性能问题时可临时排除上述目录。EDR 环境同样适用。

### 端口被占用

Desktop 使用随机 CDP 端口，API 默认 8787。可通过环境变量 `E2E_API_URL` 修改。

### 会话未恢复

1. 关窗后是否等到 **Syncing 结束**？
2. 本地 browser 用户数据目录：`%APPDATA%/mb-browser/desktop/browsers/{id}/` 是否有 `Default` 子目录？
3. R2 / API 是否运行（`curl http://127.0.0.1:8787/health`）？

### Taskkill 权限错误

**现象**：Stop 或退出时日志出现 `Access is denied` / `ERROR: The process "…" could not be terminated`。

**原因**（按常见度排序）：

1. Chromium 进程由**提升过权限**（管理员）的实例启动，当前 Desktop 是普通权限
2. 企业 EDR / Defender 保护了 `chrome.exe` 或 `electron.exe`
3. 进程正在自行退出，`taskkill` 撞上竞态

**处理**：

1. 不要用「以管理员身份运行」来长期运行 Desktop —— 用户目录、托盘与单实例锁会和普通会话不一致。用普通权限启动一次，让 Desktop 重新拉起 Chromium。
2. 若残留进程来自旧的提升实例：在任务管理器结束该 `electron.exe` 进程树，再用普通权限重启 Desktop。
3. 手工收尾（会丢未刷盘的 Session，优先让 Desktop 自己 Stop）：

   ```powershell
   taskkill /PID <pid> /T        # 先优雅（等价于 Desktop 第一次尝试）
   taskkill /PID <pid> /F /T     # 仍不退再强制
   ```

4. 企业 EDR：为 `electron.exe`、`chrome.exe` 与浏览器数据目录添加排除项。

> Desktop 用 `/T` 结束整棵子进程树，避免渲染进程残留继续占用 `user-data-dir` 导致下次 SessionRestore 失败。
