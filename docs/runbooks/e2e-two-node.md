# Runbook — 双端 E2E（Windows 编排 + Ubuntu/macOS 远端）

> **适用**：两者——开发测试，与生产部署形态无关（本地 API 由编排机启动）。

> 远端节点通过 SSH 启动 Electron，测试机用 SSH 隧道 + CDP 驱动同一个 UI。

## 1. 拓扑

```text
Windows（编排机）
  ├─ Worker API 127.0.0.1:8787（固定：Desktop 构建期地址）
  ├─ Playwright：本机 Electron（nodeA）
  └─ SSH 隧道（端口自动分配）：
       -L <空闲端口>:127.0.0.1:<远端空闲端口>   （本机 → 远端调试端口）
       -R 8787:127.0.0.1:8787                    （远端 8787 → 本机 API）
        远端 Linux 主机或虚拟机 / 远端 macOS（SSH 可达）
```

**为什么用反向隧道**：Desktop 启动时会把 `apiBaseUrl` 覆写为构建期地址（dev = `http://127.0.0.1:8787`），远端无法直接填 LAN IP。`-R 8787` 让远端访问「自己的 8787」时直达编排机 API。因此**不需要开放防火墙或 LAN 地址**。

### 端口策略

| 端口 | 默认 | 冲突处理 |
|---|---|---|
| 远端 Electron CDP | 动态（远端 Node `listen(0)`） | 每次启动重新分配；若绑定失败（日志 `Cannot start http server for devtools`）自动换新端口重试，最多 3 次 |
| 本机 SSH `-L` 隧道 | 动态（本机 `listen(0)`） | 每次启动重新分配；若 `ssh` 报 `Address already in use` 自动换本机端口重试，最多 3 次 |
| 远端 `-R` API 端口（8787） | 固定 | 启动前预检；被占用时立即失败并给出 `ss`/`lsof` 释放命令，不静默连错 API |
| 本机 API 8787 | 固定 | 已被健康 API 占用则复用；被其他程序占用则 10s 后明确报错 |

自动重试只对「未显式配置」的端口生效；在配置里填了 `cdpPort` / `localCdpPort` 即视为用户固定端口，绑定失败直接报错。日志会显示 `attempt 1/3` 与本次实际端口；需要固定端口调试时再配置。

两端共用同一个 API 与账号 JWT；`machineId`、`settingsPath`、`browsersDir` 必须不同。

## 2. 编排机准备（Windows）

```powershell
# API 保持默认监听 127.0.0.1 即可（远端经 SSH 反向隧道访问）
pnpm --filter @mb-browser/api dev
```

> `scripts/e2e-network-setup.ps1` 仅在「远端构建指向 LAN IP」的备选方案下需要；默认反向隧道方案不需要。

### 固定地址（推荐，避免 DHCP 漂移）

若远端是 Hyper-V 虚拟机：`Default Switch` 使用动态 DHCP，网段会随主机重启变化。可用可选辅助脚本建立独立 Internal Switch，**不动 Default Switch**（网段可用脚本参数 / `E2E_VM_IP` 覆盖）：

| 节点 | 地址 |
|---|---|
| Windows `vEthernet (mb-e2e)` | `192.168.56.1/24` |
| Ubuntu `eth1` | `192.168.56.2/24` |

首次配置：

```powershell
# Windows（管理员）：创建 mb-e2e、主机固定地址、给 VM 加第二块网卡
powershell -ExecutionPolicy Bypass -File scripts/hyperv-e2e-network.ps1
```

```bash
# VM 内（需要 sudo 密码；脚本已由 scp 放到 ~/e2e-vm-static-ip.sh）
sudo bash ~/e2e-vm-static-ip.sh
ip -4 addr show eth1   # 应为 192.168.56.2/24

# 若 netplan 提示既有文件权限过宽（不影响功能）
sudo chmod 600 /etc/netplan/01-network-manager-all.yaml
```

之后所有双端命令使用 `<user>@192.168.56.2`；Default Switch 的地址变化不再影响 E2E。

## 3. 远端准备（Ubuntu）

```bash
sudo apt update && sudo apt install -y xvfb   # 仅 xvfb 模式需要
export PATH="<node-bin>:$PATH"               # Node 不在 SSH 非登录 shell 的 PATH 时
corepack prepare pnpm@9.15.0 --activate       # corepack 缓存损坏时
cd <repo>
pnpm install --frozen-lockfile
pnpm --filter @mb-browser/shared build
pnpm --filter @mb-browser/core build
pnpm --filter @mb-browser/desktop build
```

> 源码同步：`tar -czf - --exclude=node_modules --exclude=out ... | ssh ... 'tar -xzf - -C <repo>'`（远端不是 git clone 时）。

- 显示后端：
  - 无桌面会话：默认 `xvfb-run`（需 `sudo apt install -y xvfb`）
  - Ubuntu 桌面会话（Wayland）：`E2E_REMOTE_DISPLAY=wayland`
  - macOS：`E2E_REMOTE_DISPLAY=none`
- 远端 `chrome-sandbox` 未配置时设 `E2E_REMOTE_NO_SANDBOX=1`（仅测试环境）。
- Node 不在 SSH 非登录 shell 的 PATH 时，用 `E2E_REMOTE_PATH_PREPEND`（或配置 `pathPrepend`）指定其 bin 目录；未配置则不改 PATH。
- SSH 免密：`ssh-copy-id` 或注入公钥，验证 `ssh -o BatchMode=yes <user>@<host> true`。
- 远端不需要安装 CloakBrowser（双端逻辑用 fake launcher）。

## 4. 配置与运行

动态连接参数统一放在配置文件，便于团队/三平台切换：

```bash
cd apps/desktop/e2e
cp e2e.config.example.json e2e.config.local.json
# 编辑 e2e.config.local.json：ssh / repoPath / sshKey / display / pathPrepend
```

`e2e.config.local.json` 已 gitignore；提交的 `e2e.config.example.json` 是模板。
加载顺序：环境变量 > `e2e.config.local.json` > `e2e.config.json`；`E2E_CONFIG` 可指定其他路径。

```bash
# 选择节点（默认 defaultNode，通常 ubuntu）
E2E_NODE=ubuntu pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts
E2E_NODE=macos  pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts
```

仍可用环境变量临时覆盖（CI/一次性）：

```bash
export E2E_REMOTE_SSH=<user>@<host>
export E2E_REMOTE_REPO=<repo>
export E2E_REMOTE_SSH_KEY=<ssh-key>

# 可选
export E2E_REMOTE_API_PORT=8787          # 固定（dev 构建期地址）
export E2E_REMOTE_MACHINE_ID=e2e-ubuntu
# CDP / 本机隧道端口默认动态分配；仅在需要固定端口调试时设置：
# export E2E_REMOTE_CDP_PORT=9222
# export E2E_REMOTE_LOCAL_CDP_PORT=19222
export E2E_REMOTE_BUILD=0

# Ubuntu 桌面（Wayland）必需
export E2E_REMOTE_DISPLAY=wayland
export E2E_REMOTE_XDG_RUNTIME_DIR=/run/user/1000
export E2E_REMOTE_WAYLAND_DISPLAY=wayland-0
export E2E_REMOTE_NO_SANDBOX=1

pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts
```

未设置 `E2E_REMOTE_SSH` 时该 spec 自动跳过，CI 不受影响。

## 5. 覆盖场景

| 用例 | 内容 |
|---|---|
| S6a | A 启动 → B 409 → B 请求 → A UI 同意 → A 关闭上传 → B 自动启动 |
| S6b | A 拒绝 → B 显示拒绝态，锁不变 |
| S6c | Admin force-release → A 标记「锁已丢失」→ B 启动 → A 关闭不上传 |

## 6. 故障排查

| 现象 | 检查 |
|---|---|
| `ssh command failed` | BatchMode 免密、远端仓库路径 |
| 路径出现 `<Git 安装目录>/home/...` | Git Bash 改写了环境变量；harness 已规范化。自定义调用时加 `MSYS_NO_PATHCONV=1` |
| `bad permissions`（私钥） | Windows OpenSSH 要求私钥仅当前用户可读：`icacls <key> /reset /inheritance:r /grant:r "<user>:(R)"` |
| `npx` 开始下载 electron | 未在 `apps/desktop` 下执行；harness 已改用 `./node_modules/.bin/electron` |
| 远端 8787 被占用 | 启动会立即报 `remote port 8787 is already in use`，并提示用 `ss -ltnp` / `lsof -nP -iTCP:8787` 释放旧隧道或 VM 内旧 dev 进程 |
| `CDP port not ready` | 先看本次日志的 `attempt <n>/3, cdp=<端口>`；再查远端 `/tmp/mb-browser-e2e-node.log`、xvfb 是否安装 |
| 日志出现 `attempt 2/3` 或 `3/3` | 首次分配的端口绑定失败，harness 已自动换端口；若最终失败，看远端日志是否为端口冲突还是应用启动错误 |
| 上一次测试中断、端口/进程残留 | harness 启动前按 `/tmp/mb-browser-e2e-node.pid` 清理；CDP 与隧道端口本就动态，不会复用旧端口 |
| 本机 API 8787 被其他程序占用 | 启动阶段会提示 `... already in use but /health is unavailable`；按提示释放端口或设置 `E2E_API_URL`（须与 Desktop 构建期地址一致） |
| 远端无显示 | Wayland 会话设 `E2E_REMOTE_DISPLAY=wayland`；无桌面会话用 xvfb |
| 远端点击一直等待（actionability） | 远端 CDP 上物理点击不可靠；用 `node.click(locator)`（harness 已对 remote 改用 DOM click） |
| 两端看到同一 Browser 但无法模拟 409 | 远端必须使用独立 `machineId`/`browsersDir`；A 启动后 B 才能撞锁 |
| 远端登录页 | 反向隧道是否生效（远端 `curl http://127.0.0.1:8787/health`）；settings 是否写入 |
| 远端看不到 Browser | 两端 token 是否同账号；ADR-018 归属/可见性 |
| B 收不到 409 | A 是否真的持有锁（`GET /api/sync/lock/:id`）；两端 machineId 是否不同 |
| 隧道断开 | `ssh -N -L ...` 手动验证；`ExitOnForwardFailure` 错误在 stderr |

## 7. macOS 接入

1. Mac 开「系统设置 → 通用 → 共享 → 远程登录」。
2. 在 Mac 上授权编排机的测试公钥（`<ssh-key>.pub`）：
   ```bash
   mkdir -p ~/.ssh && chmod 700 ~/.ssh
   PUB='<ssh-key.pub 的内容>'
   grep -qxF "$PUB" ~/.ssh/authorized_keys 2>/dev/null || echo "$PUB" >> ~/.ssh/authorized_keys
   chmod 600 ~/.ssh/authorized_keys
   ```
3. 验证：`ssh -i <ssh-key> <user>@<mac-ip> whoami`
4. 准备源码与依赖（macOS 需已装 nvm/Node）：
   ```bash
   # Windows 侧同步（排除 node_modules/out）
   tar -czf - --exclude=node_modules --exclude=out --exclude=dist --exclude=.git \
     package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json packages/shared packages/core apps \
     | ssh -i <ssh-key> <user>@<mac-ip> \
       'tar -xzf - -C <repo>'

   # Mac 侧（nvm 安装满足 engines.node 的 Node + corepack pnpm）
   zsh -lc 'source ~/.nvm/nvm.sh; nvm use <node-version>; cd <repo>
     pnpm install --frozen-lockfile --filter @mb-browser/desktop...
     pnpm --filter @mb-browser/shared build
     pnpm --filter @mb-browser/core build
     pnpm --filter @mb-browser/desktop build'
   ```
5. 运行：
   ```bash
   E2E_REMOTE_SSH=<user>@<mac-ip> \
   E2E_REMOTE_REPO=<repo> \
   E2E_REMOTE_SSH_KEY=<ssh-key> \
   E2E_REMOTE_DISPLAY=none \
   E2E_REMOTE_PATH_PREPEND=<node-bin> \
   pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts
   ```
6. 测试前 `caffeinate -d` 防休眠。macOS 从 SSH 直接启动 Electron 可连接 WindowServer，无需 `launchctl asuser`。
7. **端口**：CDP 与本机隧道默认动态分配，无需为 macOS 单独指定端口；本机其他程序占用某端口也不会影响测试。需要固定调试端口时再在配置里填 `cdpPort`/`localCdpPort`。

## 8. 与三端原生矩阵的分工

本 runbook 的双端用例是「Windows 编排 + 远端被驱动」，只覆盖接管/锁 4 条链路。
每个 OS 的完整单端功能（9 个用例，含真实 CloakBrowser）使用：

```powershell
pnpm test:e2e:matrix
```

见 [e2e-native-matrix.md](./e2e-native-matrix.md)。原生矩阵不需要 `cdpPort`/`localCdpPort`，也不会读取本 runbook 的隧道配置。

三套 Desktop 同场接力（Windows + Ubuntu + macOS）见 [e2e-three-node.md](./e2e-three-node.md)：

```bash
pnpm test:e2e:three-node
```

## 9. 站点数据持久化 E2E（Cookie / localStorage / IndexedDB）

| 用例 | 命令 | 覆盖 |
|---|---|---|
| 单机 | `pnpm exec playwright test e2e/browser-persistence.spec.ts --reporter=line` | 真实 CloakBrowser 写入普通 Cookie、HttpOnly Cookie、localStorage、IndexedDB → 停止并上传 → **移走本地 profile** → 重启 → 从云端全量拉取并断言三份数据恢复（同 OS 走本地 Cookie，不触发隔离） |
| 跨节点 | `pnpm exec playwright test e2e/browser-persistence-cross-node.spec.ts --reporter=line` | Windows 写入 → 停止上传 → Ubuntu 节点（`ubuntu` 配置）启动同一 Browser → 跨 OS portable auth（隔离 Windows 密文 Cookie + 注入云端 storageState）→ 经 `-L` CDP 隧道 + `-R` 探针页端口断言三份数据在 Linux 恢复 |

要点：

- 探针页与断言在 `e2e/helpers/persistence-page.ts`（本地 `127.0.0.1` HTTP 服务，不依赖外网）。
- 跨节点用例使用 `launchRemoteNodeByName('ubuntu', { realLauncher: true, cloakCdp: true, reversePorts: [probePort] })`，要求远端有可用的**真实 CloakBrowser** 与已登录的图形会话（Wayland：`/run/user/1000/wayland-0`）；未配置 `ubuntu` 时自动跳过。
- 跨 OS 的 Cookie 不能直接解密（Windows DPAPI vs Linux keyring），依赖同步的 portable `storageState` 注入；用例会断言运行实例的 `portableAuthRestored === true`，并在远端 profile 留下 `.mb-cookie-quarantine/` 证据。
- 等待条件必须是实例 `status === 'running'`：Start 后 stop 按钮在 `starting`（拉取/启动中）阶段就会出现，过早断言会误判。
- 用例结束会删除测试 Browser；远端 `/tmp/mb-browser-e2e/browsers/<id>` 目录可手动清理。
