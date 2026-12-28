# @mb-browser/desktop

仅 Electron **壳**。Browser 编排逻辑在 `@mb-browser/core`。

## 主进程结构

| 文件 | 职责 |
|------|------|
| `browser-manager.ts` | 连接 `BrowserController` + 运行时持有者 |
| `window-manager.ts` | 主窗口；有 Browser 运行时关闭确认 |
| `app-menu.ts` | 应用菜单（macOS Cmd+Q） |
| `tray.ts` | macOS 菜单栏托盘 |
| `shutdown-state.ts` | 优雅退出协调 |
| `cloak-browser-launcher.ts` | `BrowserLauncher` 适配器（CloakBrowser） |
| `settings-store.ts` | `SettingsStore` 适配器（`~/.mb-browser/settings.json`，与 CLI 同一文件，但不读也不写其中 CLI 的 `apiBaseUrl`：服务器地址用用户选择的 `serverUrl` 或构建期地址；令牌绑定签发它的服务器） |
| `ipc/handlers.ts` 的 `server:*` | 登录页 / 设置 →「服务器地址」：检查（`/health` 确认是 mb-browser）→ 切换 → 恢复默认 |
| `runtime-status.ts` | 设置 →「本机运行环境」：代理内核 / CloakBrowser 走启动链同一套校验 |
| `update-check.ts` | 新版本提示条；服务端返回 426 `client_upgrade_required` 时改为常驻「需要升级」横幅（切换服务器后撤销） |
| `electron-builder.yml` | macOS `.app` / `.dmg` 打包配置 |
| `resources/entitlements.mac.plist` | macOS 签名 entitlements（CloakBrowser 子进程） |
| `ipc/handlers.ts` | 薄 IPC → core |
| `resources/trayTemplate.png` | 菜单栏托盘图标模板 |

## macOS

退出/同步行为、托盘与开发清单见 [docs/desktop-macos.md](../../docs/desktop-macos.md)。

## 架构

见 [ARCHITECTURE.md](../../ARCHITECTURE.md) 与 ADR-001。
