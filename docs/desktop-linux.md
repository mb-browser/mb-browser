# Desktop — Linux 开发与使用指南

> 控制面板（Electron）与 CloakBrowser 外置窗口的 Linux 行为说明。架构分层见 [ARCHITECTURE.md](../ARCHITECTURE.md)；本地开发见 [development.md](./development.md)，使用说明见 [desktop-guide.md](./desktop-guide.md)；对照 macOS / Windows 见 [desktop-macos.md](./desktop-macos.md)、[desktop-windows.md](./desktop-windows.md)。

## 平台支持

支持 **Ubuntu 系列 x64 与 arm64**（判定口径：`/etc/os-release` 的 `ID` 或 `ID_LIKE` 含 `ubuntu`）。其他发行版（Debian / Fedora / Arch…）与其他架构（如 riscv64）不在支持范围：应用启动时检测（平台 + 架构 + 发行版）到不支持的平台后，弹出提示并**强制退出**（支持矩阵见 [product.md](./product.md)「支持平台」）。arm64 安装包需在 arm64 主机原生构建。

## 平台差异

| 行为 | macOS | Windows | Linux |
|------|-------|---------|-------|
| 应用菜单 | 系统菜单栏 | 窗口内菜单栏 | 窗口内菜单栏（`buildDefaultMenu()`） |
| 托盘 | 菜单栏托盘 | 系统托盘 | 系统托盘（StatusNotifierItem / AppIndicator） |
| 退出快捷键 | Cmd+Q | Alt+F4 | Ctrl+Q / 关最后一个窗口 |
| 关闭最后一个窗口 | 应用继续驻留 | 退出应用 | 退出应用（`window-all-closed` 非 darwin 直接 `quit`） |
| 进程终止信号 | SIGTERM | `taskkill /PID /T` 与 `/F` | SIGTERM / SIGKILL |
| Chromium PID 查询 | `pgrep -f` | PowerShell CIM（`Get-CimInstance`） | `pgrep -f` |
| CloakBrowser 路径 | `~/.cloakbrowser` | `%USERPROFILE%\.cloakbrowser` | `~/.cloakbrowser` |
| 设置文件 | `~/.mb-browser/settings.json` | `%USERPROFILE%\.mb-browser\settings.json` | `~/.mb-browser/settings.json` |
| 沙箱 | 系统默认 | 系统默认 | 非 root 的 `chrome-sandbox` 常不可用，dev 脚本自动加 `--no-sandbox` |

## 系统依赖

Electron 需要 GTK3 / NSS / ALSA / X11 等运行库，CloakBrowser 还需要其自带的 Chromium 依赖。仓库提供一键脚本（Ubuntu / Debian 系）：

```bash
bash scripts/linux-arm64-setup-deps.sh
```

脚本安装的关键包：

```text
libgtk-3-0t64 libnotify4 libnss3 libxss1 libxtst6 xdg-utils
libatspi2.0-0 libuuid1 libsecret-1-0 libasound2t64
libgbm1 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1
libxfixes3 libxrandr2 libcups2t64 xvfb
```

- Ubuntu 22.04 及更早版本把 `-t64` 后缀去掉（`libgtk-3-0`、`libasound2`、`libcups2`）。
- 其他发行版按同名库替换（Fedora：`gtk3 nss alsa-lib libXScrnSaver` 等）。
- 无桌面环境（服务器 / 容器）时安装 `xvfb`，见下文「无显示环境」。

## 沙箱与 AppArmor

Linux 上 Chromium 需要 setuid sandbox 或 unprivileged user namespace：

1. **开发态（推荐）**：`pnpm dev:desktop` 在 Linux 上会自动附加 `--no-sandbox --disable-setuid-sandbox`（见 `apps/desktop/scripts/dev.mjs`），无需 root。
2. **一次性修好 chrome-sandbox**（有 sudo 时更接近生产行为）：

   ```bash
   sudo chown root:root node_modules/.pnpm/electron@*/node_modules/electron/dist/chrome-sandbox
   sudo chmod 4755 node_modules/.pnpm/electron@*/node_modules/electron/dist/chrome-sandbox
   ```

3. **Ubuntu 23.10+ / 24.04** 默认限制 unprivileged user namespace，即使 sandbox 权限正确也可能启动失败：

   ```bash
   # 临时（重启失效）
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0

   # 持久
   echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/99-apparmor-userns.conf
   sudo sysctl --system
   ```

安装包（AppImage / deb）没有 dev 脚本的自动参数，若目标机器无法启用 sandbox，可用 `--no-sandbox` 启动，或按上面第 2/3 步处理。

## 本地开发

```bash
pnpm install
pnpm dev:desktop            # 自动启动本机 Node 服务端（apps/server/.data，启动时自动迁移）+ Electron

# 或分开
pnpm dev:server
pnpm --filter @mb-browser/desktop dev

# Worker 形态（Desktop E2E 用它）：先 pnpm migrate:local，再 pnpm dev:api
```

默认账号 `admin` / `IgNDM84KjGxrcWyT`（`ensureDefaultAdmin`）。API 地址来自 `apps/desktop/.env.development` 的 `VITE_API_BASE_URL`。

## 路径速查

| 内容 | 路径 |
|------|------|
| 设置（含 token、machineId、locale） | `~/.mb-browser/settings.json` |
| CloakBrowser 二进制与缓存 | `~/.cloakbrowser`（可用 `CLOAKBROWSER_BINARY_PATH` 覆盖） |
| 浏览器数据目录 | `app.getPath('userData')/browsers`，开发态通常为 `~/.config/@mb-browser/desktop/browsers` |
| 日志 | `app.getPath('userData')/logs`（Settings → **Diagnostics** 可直接打开） |
| 下载的 support pack | `~/Downloads`（`app.getPath('downloads')`） |

> `app.getPath('userData')` 在 Linux 上等于 `$XDG_CONFIG_HOME`（默认 `~/.config`）下的应用目录；目录名由应用名决定，打包版与开发态可能不同。以 **Settings → Diagnostics** 打开的实际目录为准。

## AppImage / deb 打包

```bash
pnpm run pack:linux
```

产物（`apps/desktop/electron-builder.yml` 的 `linux` 段）：

| 文件 | 说明 |
|------|------|
| `apps/desktop/release/MB Browser-<version>-<arch>.AppImage` | 单文件可执行，`chmod +x` 后直接运行 |
| `apps/desktop/release/MB Browser-<version>-<arch>.deb` | Debian/Ubuntu 安装包（electron-builder/fpm 需要 `ar`/binutils） |
| `apps/desktop/release/linux-unpacked/` | 未压缩目录，便于排查 |

最小镜像/无 root 环境构建 deb 见 [linux-packaging.md](./runbooks/linux-packaging.md)。

首次运行：

1. 登录（JWT 写入 `~/.mb-browser/settings.json`）
2. CloakBrowser 首次启动会下载到 `~/.cloakbrowser`；离线环境可预置二进制，但 `CLOAKBROWSER_BINARY_PATH` 会跳过运行时 hash，仅限开发/离线兜底，生产禁止。
3. 需要换生产 API 时改 `apps/desktop/.env.production` 后重新 `pack:linux`；构建期未注入 API 会回退 `127.0.0.1:8787`。

## Desktop E2E（Playwright）

```bash
pnpm --filter @mb-browser/desktop test:e2e:install   # 首次：Chromium（CDP 用）
pnpm test:e2e:desktop                                # 有桌面会话时
```

无显示环境（CI / 服务器）：

```bash
sudo apt-get install -y xvfb
xvfb-run --auto-servernum pnpm test:e2e:desktop
```

本地跑 E2E 的两个前提（renderer 开启 sandbox）：

- Electron 的 `chrome-sandbox` 必须为 `root:root` 且 `4755`，否则启动即 `FATAL: The SUID sandbox helper binary was found, but is not configured correctly`。`pnpm install` 重新解压 Electron 后需再执行一次：

  ```bash
  cd apps/desktop
  S=$(node -p "require('path').join(require('path').dirname(require('electron')), 'chrome-sandbox')")
  sudo chown root:root "$S" && sudo chmod 4755 "$S"
  ```

- 支持矩阵外的开发机（如 Debian / Fedora、Intel Mac / Windows ARM64）上，平台守卫会弹窗并退出；E2E helper 设置 `MB_BROWSER_E2E_ALLOW_UNSUPPORTED_PLATFORM=1`（仅在 `MB_BROWSER_E2E=1` 时生效）放行，fake launcher 用例可正常跑。真实浏览器用例在这类机器上还需要：
  - `CLOAKBROWSER_BINARY_PATH=~/.cloakbrowser/chromium-<版本>/chrome`（`binaries.lock.json` 无该平台条目，此开发覆盖会跳过 lock 校验）；
  - Ubuntu 23.10+ 默认限制非特权 user namespace；若 CloakBrowser 报 `No usable sandbox`，可临时 `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`，跑完改回 `1`。

CI 中的手动 E2E 见 `.github/workflows/e2e.yml`（`workflow_dispatch`，Linux 走 `xvfb-run`）。环境变量同 macOS：`E2E_API_URL`、`E2E_USERNAME` / `E2E_PASSWORD`、`E2E_SKIP_BUILD`。

## 无显示环境（服务器 / 容器 / 虚拟机）

无法 `sudo apt-get install xvfb` 时，可把 Xvfb 解压到用户目录：

```bash
mkdir -p ~/opt/xvfb-extract && cd /tmp
apt-get download xvfb xserver-common xserver-xorg-core
dpkg-deb -x xvfb_*.deb ~/opt/xvfb-extract
dpkg-deb -x xserver-common_*.deb ~/opt/xvfb-extract
dpkg-deb -x xserver-xorg-core_*.deb ~/opt/xvfb-extract
~/opt/xvfb-extract/usr/bin/Xvfb :99 -screen 0 1280x800x24 &
DISPLAY=:99 pnpm --filter @mb-browser/desktop dev
```

## 验证清单（Linux）

- [ ] Start browser → 打开网页 → 关 CloakBrowser → Desktop 显示 Syncing → 再 Start 标签页仍在
- [ ] 有 browser 运行时关控制面板 → 先同步 browser 再退出进程
- [ ] Ctrl+Q（或菜单 Exit）有 browser 运行时先同步再退出
- [ ] 托盘图标可见，菜单含 Show Control Panel / Quit
- [ ] 多选多个 Browser → 批量启动 → 批量停止（每个各自同步）
- [ ] AppImage `chmod +x` 后可启动并登录
- [ ] deb 安装后从应用菜单启动
- [ ] Settings → Diagnostics 能打开日志目录并导出 support pack

## 故障排查（Linux）

### Electron 启动即退出 / 缺共享库

```bash
ldd node_modules/.pnpm/electron@*/node_modules/electron/dist/electron | grep "not found"
```

按缺失库名安装（多数在上面的依赖脚本里）。常见：`libgbm.so.1`、`libnss3.so`、`libasound.so.2`、`libgtk-3.so.0`。

### `The SUID sandbox helper binary was found, but is not configured correctly`

见上文「沙箱与 AppArmor」。开发态用 `pnpm dev:desktop`（自动 `--no-sandbox`），或修正 `chrome-sandbox` 权限 / 关闭 userns 限制。

### 托盘图标不显示

Electron 在 Linux 使用 StatusNotifierItem。GNOME 需要启用 AppIndicator 扩展（Ubuntu 自带 `gnome-shell-extension-appindicator`，可能默认未启用）；否则用窗口内 **File → Exit** 退出。KDE / Xfce 一般开箱可用。

### Wayland 下缩放异常 / 输入法不可用

Electron 默认走 XWayland，通常更稳。若确需原生 Wayland，可尝试：

```bash
ELECTRON_OZONE_PLATFORM_HINT=wayland <应用或 pnpm dev:desktop>
```

这是可选项，不是默认配置。

### CloakBrowser 未找到或下载失败

1. 检查 `~/.cloakbrowser` 是否可写、磁盘是否足够
2. 离线环境预置二进制并设置 `CLOAKBROWSER_BINARY_PATH=/path/to/chrome`
3. 应用在下载失败 3 次后会提示改用本地 Chrome/Chromium（见 `apps/desktop/src/main/binary-fallback.ts`）

### 端口被占用

Desktop 使用随机 CDP 端口，API 默认 8787。可用 `E2E_API_URL` 覆盖 E2E 的 API 地址。

### 会话未恢复

1. 关窗后是否等到 **Syncing 结束**？
2. 本地 browser 数据目录（`userData/browsers/{id}/`）是否有 `Default` 子目录？
3. API 是否运行（`curl -s http://127.0.0.1:8787/health`）？

### 关 CloakBrowser 后 Desktop 仍显示 running

关窗检测用 `pgrep -f <browserDir>` 轮询（`packages/core/src/browser/process-exit.ts`）。若系统缺少 `pgrep`（精简容器），安装 `procps`；否则只能靠 Desktop 的 Stop 按钮收尾。

## 相关文档

- [ARCHITECTURE.md](../ARCHITECTURE.md) — 分层与数据存储
- [desktop-macos.md](./desktop-macos.md) — 会话恢复、增量同步、Diagnostics 细节
- [desktop-windows.md](./desktop-windows.md) — Windows 托盘、NSIS、Defender 排错
- [development.md](./development.md) — 本地开发；[self-host.md](./self-host.md) / [deployment.md](./deployment.md) — 生产部署
- [ADR-002](./adr/002-cloakbrowser-external-window.md) — CloakBrowser 外置窗口
