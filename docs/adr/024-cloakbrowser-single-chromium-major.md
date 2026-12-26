# ADR-024：所有平台锁定同一 Chromium 主版本

- **状态**：已接受（已实施）
- **修订**：无
- **被修订**：无

## 背景

CloakBrowser 免费版在不同平台上的 Chromium 版本不一样。`cloakbrowser` 0.5.7 的默认值：

| 平台 | 默认版本 |
|------|----------|
| Windows x64、Linux x64 | 146.0.7680.177.5 |
| Linux arm64 | 146.0.7680.177.3 |
| macOS（Apple 芯片） | 145.0.7632.109.2 |

Browser 的 profile 会在多台机器之间同步。用 145 的 Chromium 打开 146 写过的 profile，经常在启动时崩溃（SIGTRAP），会话数据也可能损坏。Desktop 启动前已经有检查（`isChromiumProfileNewerThanBinary`）：profile 比本机浏览器新就拒绝打开。结果是：只要在 Windows 或 Linux 上打开过一次的 Browser，在 macOS 上就再也打不开了。

查上游发布记录：macOS 最新的免费版是 145.0.7632.109.2；之后的 146 免费版没有 macOS 包，更新的版本只有 Pro（付费）。所以短期内没法靠升级 macOS 来统一版本。

## 决策

1. **所有支持的平台锁定同一个 Chromium 主版本。** 版本写在 `scripts/binaries.lock.json`，单测（`apps/desktop/src/main/binaries-lock.test.ts`）要求各平台主版本一致。补丁版本可以不同，因为 profile 兼容性只看主版本。
2. 用 `cloakbrowser` 的 `CLOAKBROWSER_VERSION` 锁定。Desktop 启动时从 lock 读取本平台的版本，在 `cloakbrowser` 加载前写入环境变量（`cloak-pin-env.ts` 是 `main/index.ts` 的第一个 import，并由 `electron.vite.config.ts` 的 `manualChunks` 打成独立 chunk，保证先于 `cloakbrowser` 求值）；下载、版本检测、启动都按锁定的版本走。
3. 首次使用时先下载锁定版本，并在**第一次启动前**按 lock 中的 SHA256/大小校验关键可执行文件（`cloak-browser-launcher.ts`）。以前首次下载是先启动，下次启动才校验。
4. **上游没有签名时的例外**：Linux arm64 唯一的 145 免费版（145.0.7632.159.7）没有 `SHA256SUMS.sig`，`cloakbrowser` 的官方下载路径强制要求签名，会拒绝下载。因此该平台在 lock 里声明 `unsignedUpstream`，下载改走库的「自建镜像」模式（`CLOAKBROWSER_DOWNLOAD_URL` 指向 CloakBrowser 官方 GitHub Release），压缩包用同源 `SHA256SUMS` 校验。最终的信任依据是我们记录在 lock 中、解包后文件的 SHA256，第一次启动前就会校验。
5. 升级时所有平台必须一起换到新的主版本，按 [CloakBrowser 升级手册](../runbooks/cloakbrowser-upgrade.md) 执行。不允许降低主版本（除非所有现有 profile 都重建）。

当前锁定：Windows x64、Linux x64、macOS 为 145.0.7632.109.2；Linux arm64 为 145.0.7632.159.7。

## 后果

### 正面

- 同一个 Browser 可以在任意支持的平台上打开，不再因为平台版本差异被单向拦住。
- 版本升级变成一次明确的发布动作，而不是跟着库的默认值悄悄变化。
- 首次下载也在启动前校验，堵上了「先启动、后校验」的缺口。

### 负面

- Windows、Linux 从 Chromium 146 回到 145，反检测补丁回到上游 3 月的水平。
- 已经被 146 打开过的 profile，锁定后会被版本检查拦住，需要删除重建，或克隆成新的 Browser（产品尚未上线，没有兼容负担）。
- Linux arm64 的上游包没有签名，供应链保护比其他平台弱，依赖 HTTPS、同源 `SHA256SUMS`，以及我们人工核对后记录的文件哈希。
- 升级速度取决于最慢的平台（目前是 macOS 的免费版）。

## 曾考虑的替代方案

- **保留各平台默认版本，跨平台时克隆**：可行，但用户要理解版本差异，每次换平台都要克隆，会话同步也就断了。
- **强制打开更新的 profile**：会崩溃或损坏数据，再把损坏的数据同步回云端；否决。
- **只让 Linux arm64 留在 146**：能保留签名校验，但 arm64 上的 profile 到不了其他平台。用户选择锁定 145、放宽下载校验。
- **使用 Pro 版**：需要付费授权，不适合开源项目的默认配置。

## 参考

- [Desktop 发布硬化](../runbooks/desktop-release-hardening.md)
- [CloakBrowser 升级手册](../runbooks/cloakbrowser-upgrade.md)
- [ADR-014 Browser 克隆](./014-browser-clone-unique-id.md)
