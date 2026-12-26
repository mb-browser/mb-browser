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
| `settings-store.ts` | `SettingsStore` 适配器（`~/.mb-browser/settings.json`，与 CLI 相同） |
| `electron-builder.yml` | macOS `.app` / `.dmg` 打包配置 |
| `resources/entitlements.mac.plist` | macOS 签名 entitlements（CloakBrowser 子进程） |
| `ipc/handlers.ts` | 薄 IPC → core |
| `resources/trayTemplate.png` | 菜单栏托盘图标模板 |

## macOS

退出/同步行为、托盘与开发清单见 [docs/desktop-macos.md](../../docs/desktop-macos.md)。

## 架构

见 [ARCHITECTURE.md](../../ARCHITECTURE.md) 与 ADR-001。
