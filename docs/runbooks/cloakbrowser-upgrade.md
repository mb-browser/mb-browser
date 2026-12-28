# CloakBrowser 升级手册

> **适用**：两者——Desktop 浏览器内核升级，与服务端部署形态无关。

用于升级 CloakBrowser（Chromium）和 `cloakbrowser` npm 库。约束来自 [ADR-024](../adr/024-cloakbrowser-single-chromium-major.md)：**所有平台锁定同一个 Chromium 主版本**，主版本只能升，不能降。

## 什么时候升级

- 上游免费版在所有支持的平台（Windows x64、Linux x64、Linux arm64、macOS Apple 芯片）上都出了新的主版本，通常 macOS 最晚；
- 或者当前版本有必须修的安全漏洞、检测问题，并且所有平台都有新的主版本可用。

**只要有一个平台缺包，就不升级。** 只升部分平台，主版本又会不一致，升级过的平台写出的 profile 在其他平台上就打不开了。

## 1. 核对上游版本

```bash
# 免费版（排除 pro）及每个版本覆盖的平台
gh api --paginate 'repos/CloakHQ/CloakBrowser/releases?per_page=100' \
  --jq '.[] | select(.tag_name|test("pro")|not) | "\(.tag_name) \(.published_at[:10]) " + ([.assets[].name] | join(","))' | head -30
```

选一个四个平台都有包的主版本；在这个主版本里，每个平台优先选**带 `SHA256SUMS.sig` 的最新补丁版**。各平台补丁版本可以不同（例如 linux-arm64 是 `.159.7`，其他平台是 `.109.2`），只有主版本必须一致。

同时查一下 `cloakbrowser` 库的最新版本（`pnpm view cloakbrowser version`），读它的更新日志：如果 `CLOAKBROWSER_VERSION`、下载/签名逻辑或 `binaryInfo()` 的行为有变化，要同步修改 `apps/desktop/src/main/binaries-lock.ts` 和启动器。

## 2. 下载并校验压缩包

把每个平台的压缩包和 `SHA256SUMS`（有的话连同 `SHA256SUMS.sig`）下载到临时目录：

1. **有签名**：用 `cloakbrowser` 的 `dist/config.js` 里的 `BINARY_SIGNING_PUBKEYS` 校验 `SHA256SUMS.sig`（Ed25519），再用 `SHA256SUMS` 校验压缩包。
2. **没有签名**：对比 GitHub Release 和 `https://cloakbrowser.dev/chromium-v<版本>/SHA256SUMS` 两个来源里压缩包的 sha256，必须一致。把它记到该平台的 `unsignedUpstream.archiveSha256`。

压缩包很大（Windows 约 530 MB，Linux 约 200 MB）。先确认磁盘空间，用完就删。

## 3. 更新 `scripts/binaries.lock.json`

每个平台更新 `version`，以及关键文件（从压缩包解出）的 `size` / `sha256`：

| 平台 | 要记录的文件 |
|------|-----------|
| `win32-x64` | `chrome.exe`、`chrome.dll` |
| `darwin-arm64` | `Chromium.app/Contents/MacOS/Chromium`、`Chromium.app/Contents/Frameworks/Chromium Framework.framework/Versions/<版本>/Chromium Framework` |
| `linux-x64` / `linux-arm64` | `chrome` |

- 上游有签名的平台，**删掉**它的 `unsignedUpstream`；没有签名的，保留或添加 `{ downloadUrl, archiveSha256 }`，并在 PR 里说明原因。
- 库版本变了的话，同时更新 `cloakbrowserPackage`。

然后运行：

```bash
pnpm --filter @mb-browser/desktop exec vitest run src/main/binaries-lock.test.ts   # 各平台主版本一致、字段齐全
```

## 4. 验证

| 检查 | 命令 / 操作 |
|------|-------------|
| 单测和类型检查 | `pnpm typecheck && pnpm test` |
| 本机二进制与 lock 一致 | 先启动一次 Desktop 下载新版本，再运行 `pnpm check:binaries` |
| WebRTC 泄漏 | `pnpm check:cloak-webrtc` |
| 真实启动 | 在每个平台新建一个 Browser，打开网站并登录，关闭；再到另一个平台打开同一个 Browser，确认会话还在 |
| 升级路径 | 用新版本打开旧版本创建的 Browser，确认能正常打开（新版本可以打开旧版本的 profile） |
| Desktop E2E | `pnpm test:e2e:desktop`（至少一个平台） |

## 5. 发布

1. 升版本号（例如 `0.3.0`），在 CHANGELOG 写明「CloakBrowser 升级到 Chromium <主版本>」以及首次启动的下载大小。
2. 推送同名 tag，`release.yml` 会打三个平台的包。升级后第一次启动，客户端会自动下载新浏览器（约 150 MB）。
3. 更新 [ADR-024](../adr/024-cloakbrowser-single-chromium-major.md) 里「当前锁定」那一行。

## 回滚

- **不降主版本。** 用户一旦在新版本上打开过 profile，退回旧版本就会被版本检查拦住（或者崩溃）。
- 新版本有问题：在同一主版本内向前修（换补丁版本），或者发一个修复版客户端。
- 只有在还没有任何用户用过新版本时（例如测试阶段就发现问题），才考虑降级。降级前确认相关 profile 可以丢弃或重建。
