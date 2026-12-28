# Runbook — 三端原生 E2E 矩阵

> **适用**：两者——开发测试，与生产部署形态无关（本地 API 由测试脚本启动）。

> 三端原生全量：每个平台**自己运行 Playwright**，不是由 Windows 远端驱动。
> 双端接管场景见 [e2e-two-node.md](./e2e-two-node.md)。

## 1. 覆盖范围

一条命令在 Windows、Ubuntu、macOS 上分别原生运行 6 个 spec、共 9 个用例：

| spec | 用例数 | 内容 |
|---|---|---|
| `browser-batch.spec.ts` | 1 | 多选批量启停 |
| `browser-config.spec.ts` | 1 | API 配置在启动时生效 |
| `browser-metadata.spec.ts` | 1 | 元数据在列表/面板可见 |
| `browser-sync.spec.ts` | 1 | 真实 CloakBrowser 启动 → 浏览 → 停止上传 → 重启恢复 |
| `browser-takeover.spec.ts` | 3 | 409 提示、接管同意、拒绝、Admin 强夺 |
| `sync-conflict.spec.ts` | 2 | 保留本机覆盖、分叉副本 |

**不包含** `two-node-*.spec.ts`：双端用例需要 Windows 编排 + 远端节点，仍用
`E2E_NODE=ubuntu|macos pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts`。

## 2. 前置条件

脚本是 Node ESM，**Windows / macOS / Linux 都能直接执行**，不需要 PowerShell。

三端各自需要：

- 仓库、Node、pnpm、依赖、构建产物；脚本会同步源码并重建。
- 本机 API 使用 `127.0.0.1:8787` + 本地 D1；**每台机器独立**，不需要互通。
- 已登录的 GUI 会话：
  - Windows：当前桌面；
  - Ubuntu：GNOME/Wayland 会话（脚本优先走 XWayland，见 §5）；
  - macOS：已登录用户，SSH 可直接启动 Electron。
- 运行脚本的机器上 `node` / `pnpm` 在 PATH；macOS 用 nvm 时先 `export PATH=<nvm bin>:$PATH`。
- 远端节点 SSH 免密：`ssh -o BatchMode=yes <user>@<host> true`。
- 节点上四件套齐全：Node ≥ `engines.node`、pnpm、`apps/desktop/vendor/proxy-core` 内核、
  `electron/dist` 非空。缺任何一项时脚本直接给出具名错误（见 §3.1），不会等到用例超时。

节点参数复用 `apps/desktop/e2e/e2e.config.local.json` 的 `ssh` / `repoPath` / `sshKey` /
`pathPrepend` / `noSandbox`。**不需要** `cdpPort` / `localCdpPort`（原生运行由 Playwright 自己管理）。

本机（`local`）节点可选配置：

```json
{
  "local": { "noSandbox": true }
}
```

`local.noSandbox` 只影响 Linux；也可直接用环境变量 `E2E_DESKTOP_NO_SANDBOX=1`。
没有配置文件时，脚本仍可只跑 `local`。

## 3. 运行

```bash
# 默认：当前机器 + 配置中可达的远端
pnpm test:e2e:matrix

pnpm test:e2e:matrix --node local
pnpm test:e2e:matrix --node ubuntu --skip-sync
pnpm test:e2e:matrix --skip-install --skip-build
pnpm test:e2e:matrix --spec e2e/browser-metadata.spec.ts
pnpm test:e2e:matrix --dry-run
pnpm test:e2e:matrix --strict          # 不可达节点按失败处理
pnpm test:e2e:matrix --parallel        # 所有选中节点并行
pnpm test:e2e:matrix --parallel --jobs 2

pnpm test:e2e:matrix --config ./e2e.config.ci.json   # 换一份节点配置（CI 用）
pnpm test:e2e:matrix --geo-mode default              # 不覆盖 geo，保留服务端 auto_lookup
pnpm test:e2e:matrix --geo-mode cloakbrowser_geoip   # 有外网 + mmdb-lib 时才可用
```

### 3.1 节点前置自检

不能跑到用例里才发现机器缺东西，脚本在两侧各插一道检查：

| 时机 | 检查 | 失败时提示 |
|---|---|---|
| install 前 | `node -v ≥ engines.node`、`pnpm` 在 PATH、`vendor/proxy-core` 有内核 | `missing-node` / `node-too-old` / `missing-pnpm` / `missing-proxy-core` |
| e2e 前（build 后） | `electron/dist` 里有 `electron` / `electron.exe` / `Electron.app` | `missing-electron-dist` |

输出形如 `::e2e-precheck::<code>::<hint>`，`--strict` 之外也照样失败（这是硬前置，不是网络抖动），
汇总表里显示成 `precheck failed: <code>::<hint>`。本地 `local` 节点走同一套判断（Node 侧 `fs`），
远端走注入脚本里的 shell 版本。

修法就是提示里的两条命令：

```bash
node scripts/fetch-proxy-core.mjs                                  # 补代理内核
cd apps/desktop && node node_modules/electron/install.js           # 补 electron 二进制
```

调试时可只打印远端脚本（含两道检查），不发起任何 SSH：

```bash
node scripts/e2e-native-matrix.mjs --print-remote-script ubuntu
```

### 3.2 geo 模式：默认 `manual`，不碰网络

原生矩阵建 Browser 时通过 `E2E_GEO_MODE` 覆盖 geo 配置（默认 `manual` + `Etc/UTC` + `en-US`）。
原因是 `auto_lookup` 要访问公网 geo provider，离线/内网节点会在**拿锁之前**就以
`launch_config_failed` 中止，看起来像接管逻辑坏了。

`cloakbrowser_geoip` **不是**离线替代：它首次使用要下载约 70MB `GeoLite2-City.mmdb`、
访问 `api.ipify.org` / `checkip.amazonaws.com` / `ifconfig.me` 确认出口 IP，还额外依赖
`mmdb-lib`（缺该依赖时桌面端直接 `CDP not ready`）。只有方向明确要测指纹时才用它。

用例本身也不依赖 geo：矩阵 6 个 spec 断言的是启停、配置生效、元数据、同步与锁接管。
`browser-config.spec.ts` 自己会把 geo 改成 `America/Chicago`——显式传入的配置优先于环境变量，
所以那条断言不受 `E2E_GEO_MODE` 影响。

也可以直接调用 `node scripts/e2e-native-matrix.mjs`，参数相同。

### 并行执行

默认 **串行**。原因：若 Windows 原生节点与 Linux 虚拟机共用一台宿主，
Electron + CloakBrowser 会争 CPU/磁盘；串行更稳定，失败也更容易定位。

需要压缩墙钟时：

```bash
pnpm test:e2e:matrix --parallel          # 全部选中节点并行
pnpm test:e2e:matrix --jobs 2            # 最多 2 个节点同时
```

- 每台机器仍使用独立 API/D1/端口，不存在跨节点共享状态。
- 并行时控制台不再流式输出各节点日志（避免交错），完整日志在
  `test-results/e2e-native/<timestamp>/<node>.log`。
- 不同机器上的节点（如 Windows + macOS）可以放心并行。
- 同一宿主上的原生节点与虚拟机并行会争 CPU/磁盘；建议虚拟机节点单独串行跑，
  或仅在机器足够空闲时三端全并行。
- 源包只生成一次，由所有远端共享；各远端仍独立上传/解包。

### 节点选择

| 平台运行 | 默认行为 |
|---|---|
| Windows | `local` + `ubuntu` + `macos` |
| macOS | `local` + 配置中可达远端；配置里的 macOS 自身节点按本机 IP 跳过 |
| Ubuntu | `local` + 配置中可达远端；配置里的 Ubuntu 自身节点按本机 IP 跳过 |

默认会跳过 SSH 不可达的节点并继续其余平台；`--strict` 改为整体失败。
显式 `--node <name>` 时，不可达直接报错。

脚本流程：

1. 读取 `e2e.config.local.json`（可选，`--config` 可换），确定节点；本机始终是 `local`。
2. 远端：把当前工作树打包（排除 `node_modules` / `out` / `dist` / `release` / `.git` / 密钥文件）→ 经 SSH stdin 上传 → 解包。
3. **前置自检**（§3.1）：Node 版本 / pnpm / 代理内核，不满足直接失败。
4. 远端/本机：`pnpm install --frozen-lockfile` → shared/core/desktop build。
5. **运行期自检**：`electron/dist` 是否就绪。
6. 每台机器自己起 API 与 D1，运行 6 个 spec（默认 `E2E_GEO_MODE=manual`）。
7. 汇总各节点状态、耗时、日志路径（`test-results/e2e-native/<timestamp>/`）。
8. 任一节点失败时仍继续跑完其余节点，最后以非零退出。

## 4. 耗时

三端均包含真实 `browser-sync`（CloakBrowser），不是 fake launcher。耗时含源码同步、
`pnpm install` 与 shared/core/desktop 构建；`--skip-install --skip-build --skip-sync` 可显著缩短。

## 5. Ubuntu 显示：为什么优先 XWayland

Playwright 在 Wayland 原生窗口上做物理点击会卡在 `waiting for element to be visible, enabled and stable`
（与双端远端现象一致）。Ubuntu 桌面同时存在 XWayland 时，用 X11 后端可稳定通过：

```sh
export DISPLAY=:0
export XAUTHORITY=$(ls /run/user/$(id -u)/.mutter-Xwaylandauth.* | head -1)
export E2E_DESKTOP_OZONE_PLATFORM=x11
export E2E_DESKTOP_NO_SANDBOX=1   # config.noSandbox=true 时
```

矩阵脚本会自动检测 `/tmp/.X11-unix/X0` 并设置上述变量；没有 X socket 时回退到会话默认
（Wayland），此时点击相关用例可能超时。

### CDP 端口与连接稳定性

- 单端 spec 的 CloakBrowser 调试端口不再用 `19xxx + random`，改为运行时 `allocateFreePort()`
  （`e2e/helpers/ports.ts`），避免连续运行或旧浏览器未退出时撞端口。
- CDP 连接会检查是否存在 browser context；`newPage` / `evaluate` 遇到 context 关闭会重试 3 次，
  避免启动恢复期的瞬时关闭被当成产品失败。

## 6. API 生命周期

- 每台机器由 `global-setup` 启动本机 API；`global-teardown` 先 SIGTERM、1s 后 SIGKILL 进程组。
- `wrangler/workerd` 会忽略 SIGTERM，因此远端脚本在测试前后额外清理 8787：
  Linux 用 `fuser -k 8787/tcp`，macOS 用 `lsof -ti tcp:8787 | xargs kill -9`。
- 这会在远端测试机上终止已有的 8787 服务；专用测试机可以接受，开发机请先停掉自己的 dev API。
- 本机 `local` 节点不做额外清理，依赖 `global-teardown` 的 SIGKILL 兜底。

## 7. 故障排查

| 现象 | 检查 |
|---|---|
| `Cannot detect remote OS` | SSH 免密、私钥 ACL（Windows OpenSSH） |
| 源码同步很慢/包过大 | 确认 `release/`、`node_modules/` 未被包含；脚本已排除 |
| Ubuntu 点击超时 | 是否有 XWayland `/tmp/.X11-unix/X0`；`XAUTHORITY` 是否可读 |
| 只想跑本机 | `node scripts/e2e-native-matrix.mjs --node local`，不要求配置文件 |
| 远端 8787 被占用 | 远端脚本会先清理；仍失败则手动 `fuser -k 8787/tcp` / `lsof -ti tcp:8787` |
| macOS 无法启动 Electron | 用户是否登录 GUI；`caffeinate -d` 防休眠 |
| 登录 429 | 连续运行触发限流，脚本内置重试；稍等再跑 |
| `Session restore failed. No tabs were recovered.` | 历史根因是 start 与同 Browser 的 stopping/syncing 实例并发；若再出现，检查 `SessionFlush` 日志与 start/stop 串行化。 |
| 某节点失败但其他通过 | 看 `test-results/e2e-native/<timestamp>/<node>.log`；末尾汇总表给出状态 |

## 8. 与双端矩阵的分工

| 矩阵 | 目的 | 命令 |
|---|---|---|
| 原生三端 | 每个 OS 的完整单端功能（9 用例） | `pnpm test:e2e:matrix` |
| 双端接管 | 跨机器锁/接管/冲突（4 用例） | `E2E_NODE=<node> pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts` |

两者互补；发布前建议先跑原生三端，再跑 Windows↔Ubuntu、Windows↔macOS 双端。
