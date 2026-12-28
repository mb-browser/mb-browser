# Desktop 发布硬化

> **适用**：两者——Desktop 打包与发布，与服务端是自建还是 Cloudflare 无关。

- **状态**：mihomo + CloakBrowser 运行时 hash / `check:binaries` / 平台 pin 已在 Windows/macOS/Linux 落地；签名/公证/自动更新需在发布环境执行
- **关联**：[ADR-021](../adr/021-proxy-core-and-leak-hardening.md) · [security](../security.md) · [deployment](../deployment.md)

## 1. 当前供应链 guard

| 层 | 机制 |
|----|------|
| mihomo 下载 | 固定版本 + archive sha256 + **解包后 binarySha256/binarySize**（`scripts/proxy-core.lock.json`） |
| mihomo 运行时 | `apps/desktop/src/main/proxy-core-bin.ts` 启动前校验同目录 `proxy-core.lock.json`，不匹配/缺 lock fail-closed；按 mtime+size 缓存 |
| 打包 | `fetch-proxy-core.mjs` 生成 `vendor/proxy-core/proxy-core.lock.json`；electron-builder `extraResources` 带入 `resources/proxy-core/` |
| 本地检查 | `pnpm check:binaries`：mihomo hash/size + `cloakbrowser` 包版本 + 平台浏览器版本 |
| WebRTC | `pnpm check:cloak-webrtc`：CloakBrowser 0 ICE 候选 |
| CloakBrowser | `scripts/binaries.lock.json` 按平台 pin 浏览器版本（各平台同一 Chromium 主版本，[ADR-024](../adr/024-cloakbrowser-single-chromium-major.md)）+ 关键可执行文件 sha256/size；启动时 `cloak-pin-env.ts` 写 `CLOAKBROWSER_VERSION`，首次下载后、启动前即由 `cloak-browser-bin.ts` fail-closed 校验（Windows chrome.exe/chrome.dll、macOS 入口 + Framework、Linux chrome）；上游无签名的版本（当前 linux-arm64）走同源 SHA256SUMS，靠本地哈希兜底；包版本 0.5.7；升级见 [cloakbrowser-upgrade.md](./cloakbrowser-upgrade.md) |

**红线**：

- 生产不得设置 `MB_PROXY_CORE_BIN`；该覆盖会绕过 hash 校验（仅开发自定义构建）。
- 生产不得设置 `CLOAKBROWSER_BINARY_PATH`；该本地回退会跳过 CloakBrowser hash 校验。
- 不删除/跳过 `proxy-core.lock.json` 或 `binaries.lock.json`；缺失时绑定代理/启动 Browser 必须失败。
- `check:binaries` 失败不得发布。

## 2. macOS 签名 / 公证

当前 `electron-builder.yml` 的 `identity: '-'` 是本地 ad-hoc；生产发布必须替换为 Developer ID。

```bash
# 环境变量只放 CI secret，不写仓库
export CSC_LINK=/path/to/developer-id-application.p12
export CSC_KEY_PASSWORD='***'
pnpm pack:mac
```

发布前：

```bash
codesign --verify --deep --strict --verbose=2 "MB Browser.app"
spctl -a -vv "MB Browser.app"
xcrun notarytool submit "MB Browser-<version>-arm64.dmg" \
  --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_PASSWORD" --wait
xcrun stapler staple "MB Browser-<version>-arm64.dmg"
xcrun stapler validate "MB Browser-<version>-arm64.dmg"
```

检查项：

- Hardened Runtime 开启；`resources/entitlements.mac.plist` 最小权限。
- 签名覆盖 app、Electron Framework、helper、CloakBrowser/mihomo 资源。
- `spctl` 通过；公证 ticket 已 staple；离线安装仍可验证。
- 不使用 `--no-verify`/跳过 Gatekeeper 的发布说明。

## 3. Windows 签名

```powershell
# CI secret；不要提交证书
$env:WIN_CSC_LINK = "C:\secrets\codesign.pfx"
$env:CSC_KEY_PASSWORD = "***"
pnpm pack:win

Get-AuthenticodeSignature "release\MB Browser-<version>-x64-setup.exe" | Format-List
```

检查项：

- Authenticode 签名 + 时间戳；安装包和主 exe 都签。
- SmartScreen 信誉需要时间积累；发布说明不要建议用户关闭 Defender。
- NSIS 安装/升级/卸载路径抽查；`cleanup` 不删除用户数据。

## 4. Linux

- AppImage/deb 目前无签名；发布时提供 SHA256SUMS，可选 GPG 签名。
- 检查 `chrome-sandbox`/AppArmor 文档（`docs/desktop-linux.md`）。
- mihomo/CloakBrowser 仍走同一 lock/check。
- 打包后必须确认 `resources/binaries.lock.json`、`resources/proxy-core/*` 存在：AppImage 可用 `--appimage-extract` 解包后跑完整 E2E，deb 用 `dpkg-deb --contents/-x` 检查。
- `deb` 构建需要 `ar`（binutils）；最小 CI 镜像若缺包会失败，安装 `binutils` 后重跑；无 root 方法见 [linux-packaging.md](./linux-packaging.md)。

## 5. 自动更新（未实现）

当前没有 electron-updater，只有**应用内新版本提示**（`apps/desktop/src/main/update-check.ts`）：查 GitHub `releases/latest`，提示用户到 Release 页面手动下载。打开的地址由主进程校验并保存（只接受 `https://github.com/<repo>/releases/`），renderer 传不进 URL。

引入自动更新前必须：

1. 更新元数据签名（macOS EdDSA / Windows Authenticode）。
2. 灰度/回滚：按版本号与渠道；失败可回退上一版。
3. 兼容顺序：数据库迁移 → 服务端（含 Admin）→ Desktop。服务端按 `X-MB-Protocol` 拒绝低于 `MIN_CLIENT_PROTOCOL_VERSION` 的客户端（`426 client_upgrade_required`，Desktop 显示「需要升级」横幅），所以提高最低协议版本前要让更新通道先把客户端带上来；0.3.0 起 Desktop 与服务端须一起升级，见 [upgrade.md](../upgrade.md)。
4. 更新失败不阻塞启动；下载/校验失败保留旧版本。
5. 更新日志与崩溃上报不包含 token/profile。

## 6. 发布前命令

```bash
pnpm typecheck
pnpm test
pnpm check:binaries
pnpm check:cloak-webrtc
pnpm pack:win   # 或 pack:mac / pack:linux
```

打包后至少做一次：安装 → 登录 → 启动扩展+代理 Browser → 出口/geo → Stop → 确认 mihomo/端口/目录回收。

用解包后的二进制跑完整路径 E2E 时，设置 `E2E_DESKTOP_EXECUTABLE` 指向解包目录中的可执行文件（示例见 [linux-packaging](./linux-packaging.md) §4）。

## 7. 未做 / 后续

- 自动更新与回滚实现。
- 发布流水线 secrets/证书托管、SBOM、可重复构建。
- macOS/Windows 实机签名验证需在发布环境执行；本仓库不保存任何证书。
- CloakBrowser 的 hash 覆盖关键可执行文件，不是整目录 Merkle；资源 pak/字体等非可执行资产未逐一 pin。