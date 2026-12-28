# Desktop — macOS 开发与使用指南

> 控制面板（Electron）与 CloakBrowser 外置窗口的 macOS 行为说明。架构分层见 [ARCHITECTURE.md](../ARCHITECTURE.md)；本地开发见 [development.md](./development.md)，使用说明见 [desktop-guide.md](./desktop-guide.md)。

## 平台支持

仅支持 **Apple Silicon（M 系列，darwin-arm64）**。Intel Mac（darwin-x64）不在支持范围：应用启动或安装时检测到不支持的平台后，弹出提示并**强制退出**（支持矩阵见 [product.md](./product.md)「支持平台」）。

## 设计目标（对标 GoLogin）

| 行为 | GoLogin | MB Browser Desktop |
|------|---------|-------------------|
| 关 CloakBrowser 窗口 | 保存会话并上传云端 | `stopInstance` → `Syncing` → 打包 `userDataDir` 上传 R2 |
| 关控制面板红叉 | 退出应用 | 先同步 browser（若有），再彻底退出 Electron（Dock 圆点消失） |
| 完全退出 | Cmd+Q，等 Run 变绿（Ready） | Cmd+Q / 菜单 Quit / 托盘 Quit → `before-quit` 先同步 |
| 再次打开 browser | 恢复标签页与登录态 | 本地 `userDataDir` + `--restore-last-session`；空目录时拉取 `bundle.tar.gz` |

## 用户操作速查

> **语言：** 设置 → 语言可切换中文/English；托盘与全量备份弹窗随 `settings.locale` 变化（见 [development.md](./development.md)）。

### 关闭 CloakBrowser 窗口（Browser 窗口）

- 等同于 **Stop browser**：触发同步，Desktop 显示 `Stopping` → `Syncing`。
- **请等到 UI 恢复 Start 按钮**（Ready）再关整个应用或启动同一 browser。

### 关闭控制面板窗口（红叉）

- 与 **Cmd+Q** 相同：先同步运行中的 browser（若有），再**彻底退出** Electron 进程（Dock 下方圆点消失）。
- 同步期间请等待 UI 回到 Start（Ready）；勿在 `Syncing` 时强制杀进程。

### 完全退出应用

任选其一：

| 方式 | 说明 |
|------|------|
| **Cmd+Q** | 标准 macOS 退出；有 browser 运行时先自动 `stopAllInstances()` |
| 菜单 **MB Browser → Quit** | 同 Cmd+Q |
| 菜单栏 **托盘图标 → Quit** | 有 browser 运行时菜单项会标注需同步 |
| 终端 **Ctrl+C**（`pnpm dev:desktop`） | 先停 Desktop（含同步），再停 API；再按一次强制退出 |

### 从 Dock / 托盘重新打开

- **Dock 点 Electron 图标** 或 **托盘左键**：重新显示控制面板。
- Cloak 子浏览器仍可能短暂出现在 Dock；**关窗后会尽快结束进程**（不再长时间挂着等自愿退出），避免误点 Dock reopen 空窗覆盖会话。请只用 Desktop Start/Stop 管理 Browser。

## 主进程模块（开发者）

| 文件 | 职责 |
|------|------|
| `apps/desktop/src/main/app-shutdown.ts` | 统一优雅退出：关面板 / Cmd+Q / SIGINT 均先 `stopAllInstances` |
| `apps/desktop/src/main/window-manager.ts` | 主窗口生命周期；有 browser 运行时关红叉走 `gracefulAppShutdown` |
| `apps/desktop/src/main/app-menu.ts` | macOS 应用菜单（About / Edit / View / Window / Quit） |
| `apps/desktop/src/main/tray.ts` | 菜单栏托盘（仅 `darwin`）；动态 Quit 文案 |
| `apps/desktop/src/main/shutdown-state.ts` | 退出标记；通知 renderer 停止轮询 |
| `apps/desktop/src/main/index.ts` | `before-quit` 优雅退出；`SIGINT` 开发退出 |
| `packages/core/src/browser/browser-restore.ts` | 启动时恢复本地 / 云端 bundle |
| `packages/core/src/browser/sync-agent.ts` | 关闭时 `storageState` + 磁盘 bundle 上传 |
| `scripts/dev-desktop-with-api.mjs` | 开发时先停 Desktop 再停 API |

### 退出与同步顺序

```text
Cmd+Q / Quit / SIGINT
  → gracefulAppShutdown({ quitApp: true })
  → markAppShuttingDown (renderer 停止轮询)
  → stopAllInstances (每 browser: close browser → wait pid → bundle upload → release lock)
  → destroyTray
  → app.quit

关 CloakBrowser 窗口
  → context 'close' → stopInstance (同上，单个 browser)

关控制面板红叉
  → gracefulAppShutdown({ windowToClose, quitApp: true })
  → stopAllInstances（逐个 browser：关浏览器 → 同步 bundle → 释放锁）
  → 确认 instances 为空
  → 关闭控制面板 → destroyTray → app.quit() → app.exit(0) 兜底
```

## Playwright E2E（真实 Desktop）

在已构建的 Electron 上跑端到端测试（Playwright `_electron` + CloakBrowser CDP）：

```bash
pnpm --filter @mb-browser/desktop test:e2e:install   # 首次：Chromium（CDP 用）
pnpm test:e2e:desktop
```

| 环境变量 | 默认 | 说明 |
|----------|------|------|
| `E2E_API_URL` | `http://127.0.0.1:8787` | API 地址（global-setup 先 `pnpm migrate:local`，没在跑时自动起 Worker，即 `dev:api`） |
| `E2E_USERNAME` / `E2E_PASSWORD` | `admin` / `IgNDM84KjGxrcWyT` | 登录凭据 |
| `E2E_SKIP_BUILD` | — | `1` = 跳过 global-setup 内 build |

测试使用独立 `MB_BROWSER_SETTINGS_PATH` / `MB_BROWSER_BROWSERS_DIR`，不污染 `~/.mb-browser/`。

## 本地开发

```bash
# 推荐：自动启动本机 Node 服务端（apps/server/.data，启动时自动迁移）+ Desktop
pnpm dev:desktop

# 仅 Desktop（另开终端 pnpm dev:server；要测 Worker 形态则先 pnpm migrate:local 再 pnpm dev:api，E2E 用的就是它）
pnpm --filter @mb-browser/desktop dev
```

## 登录与 API 地址

- **开发**：`pnpm dev:desktop` 使用 `apps/desktop/.env.development` 中的 `VITE_API_BASE_URL`（默认 `http://127.0.0.1:8787`）。本地默认账号：`admin` / `IgNDM84KjGxrcWyT`（`ensureDefaultAdmin`）。
- **生产打包**：默认 API 地址写在 `apps/desktop/.env.production`，打进包内；用户可在登录页或设置里切换到自建服务器（ADR-025）。
- **设置**：仅登录后可见；主题 / 主题色 / 语言同步到 `GET|PATCH /api/me/preferences`。

## macOS 安装包（.app / .dmg）

将 Desktop 打成可分发的 macOS 应用（API 地址来自 `.env.production`）：

```bash
# 仓库根目录 — 产出 DMG + ZIP
pnpm run pack:mac
```

产物路径：

| 文件 | 说明 |
|------|------|
| `apps/desktop/release/MB Browser-<version>-arm64.dmg` | 安装镜像（拖入「应用程序」） |
| `apps/desktop/release/MB Browser-<version>-arm64.zip` | 压缩包 |
| `apps/desktop/release/mac-arm64/MB Browser.app` | 未打 DMG 时的 `.app` |

配置见 `apps/desktop/electron-builder.yml`。当前为 **ad-hoc 签名**（`identity: '-'`），本机可运行；分发给其他 Mac 可能需在「隐私与安全性」中允许，或使用 Apple Developer ID 签名 + 公证。

首次运行：

1. **登录**（JWT 写入 `~/.mb-browser/settings.json`）
2. CloakBrowser 首次启动会从网络安装到 `~/.cloakbrowser`（若 Gatekeeper 拦截见下文）
3. 需要换生产 API 时改 `.env.production` 后重新 `pack:mac`

### 验证清单（macOS）

- [ ] Start browser → 打开网页 → 关 CloakBrowser → Desktop 显示 Syncing → 再 Start 标签页仍在
- [ ] 有 browser 运行时关控制面板红叉 → 出现确认框 → Cancel 不关闭
- [ ] 确认 Stop & Close → browser 停止且窗口关闭 → Dock 仍有图标
- [ ] 托盘 → Show Control Panel → 窗口恢复
- [ ] Cmd+Q 有 browser 运行时先同步再退出，终端无 `ECONNREFUSED` 刷屏
- [ ] Ctrl+C 一次：Desktop 先退出；API 后退出

## 故障排查（macOS）

### Electron 无法启动（`ENOENT`）

见 [development.md § Desktop Electron](./development.md#desktop-electron-enoent--无法启动)。

### CloakBrowser 被 Gatekeeper 拦截

```bash
xattr -dr com.apple.quarantine ~/.cloakbrowser
```

### 无害日志

- `IMKCFRunLoopWakeUpReliable` — Electron/macOS 常见
- CloakBrowser `--no-sandbox` 黄条 — CloakBrowser 默认 stealth 参数

### 会话未恢复

1. 关窗后是否等到 **Syncing 结束**？
2. 本地 browser 用户数据目录：`~/Library/Application Support/@mb-browser/desktop/browsers/{id}/` 是否有 `Default`？
3. R2 / API 是否运行（`curl -s http://127.0.0.1:8787/health`）？

### 关 CloakBrowser 后 Desktop 仍显示 running

`launchPersistentContext` 的 `browser()` 在运行期为 `null`，旧逻辑误判「未关闭」。现已通过 `pages()` + `attachBrowserShutdownWatch` 检测关窗，并用 `pgrep` 等待 Chromium 进程退出后再打包同步。

用户点击 CloakBrowser **窗口关闭**时，context 已关闭，不再调用 `storageState()`（避免报错），直接等待进程退出并上传磁盘 `bundle.tar.gz`。

关窗检测使用 `startBrowserLifecycleWatch`：除 Playwright 事件外，每 400ms 用 `pgrep` 检查 Chromium 进程是否仍在使用 browser 用户数据目录；进程退出即触发与 **Stop** 相同的同步流程，无需再点 Desktop Stop。

### 每次启动多一个空白页 / 标签未恢复 / 重复标签

**现行唯一路径：** Chromium **SessionRestore**（`--restore-last-session` + Preferences）+ 格式戳 `.mb-profile-format`。  
**无戳记 / 旧格式：** 启动时**丢弃**本地 `Default` 等旧数据（不做迁移），再按新逻辑初始化。  
成功：`[SessionRestore] restored N tab(s)`、`session boot=native`；标签与前台均由 Chromium Session 负责。  
有 Session 却恢复失败：`session boot=restore-failed` → **不**打开起始页，Start 失败（实例 error）。  
无 Session（首次）：起始页。搜索：出口大陆 → 百度，否则 Google。

**磁盘预检（A+B）：** Home 列表 **Precheck** 可手动查看 Pass/Fail；Start 在拉取云端数据之后自动跑同一套检查（查的是即将启动的目录）。Session 空文件会**阻断启动**；`exit_type≠Normal`（硬崩溃 / 强杀）在手动 Precheck 里仍显示为失败，Start 时会先改回 `Normal` 再查，不再阻断；format stamp 缺失仅为警告。预检只看磁盘健康，**不保证**下次 SessionRestore 一定成功。

常见原因：关窗未等 Syncing、进程被强杀 → 原生 Session 未刷全。关窗后会轮询 Session 落盘或进程退出（上限约 4s）再条件 terminate。

## 增量同步（ADR-006）

日常 Stop/Start 以 **增量** 为主（只传/拉变更文件），由 `.mb-sync-state.json` + 云端 `sync/head.json` 协调。

**建议全量备份**（弹窗）当任一条件满足：

- 距上次全量 ≥ 30 天  
- 自上次全量累积增量 **> 20MB**  
- 自上次全量增量次数 **≥ 120**  

可选 **稍后**（最多再 10 次增量），之后强制全量。详见 [incremental-sync.md](./incremental-sync.md)。

## 同步进度

- Stop / 关 CloakBrowser 时，控制面板显示分阶段状态：Closing browser → Saving session → Waiting for exit → Packing → Uploading → Done。
- Start 时显示：Checking session → Acquiring lock → Pulling sync → Preparing profile → Opening browser → Restoring tabs。
- 同步失败显示 **Sync failed**，可点 **Retry sync**。

## 诊断日志

- Settings → **Diagnostics**：打开本地日志文件夹，或导出 support pack（zip：`meta.json` + 最近日志）。
- 日志目录：`~/Library/Application Support/@mb-browser/desktop/logs/`（按日滚动，约保留 7 天）。
- 不含浏览器 profile / Cookie / token。反馈 SessionRestore 等问题时优先发 support pack。

## History（全量历史）

> **ADR-010：** History **不在 Desktop 管理**。列表/恢复/删除仅在 **Admin**（Browsers 页 History 对话框）。Desktop 已移除 History 面板。

- 每次成功同步仍可在后端自动追加 History 条目（条数上限见 Admin Setup `snapshot_max_count`），但 Desktop **不展示、不提供 Restore**。
- 运维回滚请在 Admin 操作（实现见 [ADR-010](./adr/010-browser-history-admin-only.md)）。

## 后续增强（未实现）

- 打包后 **自定义 Dock / Tray 图标**（当前使用 Electron 默认图标；托盘仍用 `resources/trayTemplate.png` 占位）
- Apple Developer ID **正式签名 + 公证**（当前 ad-hoc，见 `electron-builder.yml`）

## 相关文档

- [ARCHITECTURE.md](../ARCHITECTURE.md) — 分层与数据存储
- [development.md](./development.md) — 通用开发规范
- [development.md](./development.md) — 本地开发环境
- [ADR-002](./adr/002-cloakbrowser-external-window.md) — 外置 CloakBrowser 窗口
