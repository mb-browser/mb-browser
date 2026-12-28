# Runbook — 三端联动接管（Windows + Ubuntu + macOS）

> **适用**：两者——开发测试，与生产部署形态无关（本地 API 由编排机启动）。

> 与 [双端 E2E](./e2e-two-node.md)、[三端原生矩阵](./e2e-native-matrix.md) 并列的另一条线路。
> 三个平台的 Desktop 同时连同一个 API，都由 Windows 上的 Playwright 通过 CDP 驱动，模拟真实用户接力。

## 1. 拓扑

```text
Windows（编排机）
  ├─ Worker API 127.0.0.1:8787 + 本地 D1
  ├─ nodeA：本机 Electron（Playwright _electron）
  ├─ nodeB：Ubuntu VM Electron（SSH 启动 + CDP 隧道 + -R 8787）
  └─ nodeC：macOS Electron（同上）
```

- 三端使用**同一个账号与 API**，但 `machineId` / settings / browsersDir 各自独立。
- 每个远端各建一条 `-R 8787`，都指向 Windows API；不需要 LAN 暴露 API。
- 测试只启动一次 API 与一个 Browser，然后在三套 UI 上完成真实接管链。

## 2. 前置条件

1. `apps/desktop/e2e/e2e.config.local.json` 同时配置 `ubuntu` 与 `macos` 节点。
2. 两端 SSH 免密、仓库已同步、已构建（spec 本身也会触发远端启动，但不会自动 build）。
3. Ubuntu 有 GUI 会话（Wayland/XWayland），macOS 已登录；见双端 runbook。
4. Windows 上对应命令可找到远端配置；否则 spec 自动 skip。

### 账号模型（每个平台一个账号）

| 平台 | 账号 | 角色 |
|---|---|---|
| A（Windows） | `e2e-three-a` | Browser owner；创建并分享 |
| B（Ubuntu） | `e2e-three-b` | shared（使用级） |
| C（macOS） | `e2e-three-c` | shared（使用级） |

- 账号由 `helpers/three-node-accounts.ts` 首次通过 Admin API 创建，之后复用并在 spec 进程内缓存登录；
  **不重复测试登录流程**，断言集中在锁归属、接管状态、head 版本、Browser 列表等数据正确性。
- Browser 由 A 创建，A 作为 owner 分享给 B/C；fork 产生的新 Browser 也会分享给 B/C 后再由三端观察。
- 单会话策略下不要在测试中途重新登录：会顶掉三端共享的 token。cleanup 使用同一账号 token。

## 3. 运行

```bash
pnpm test:e2e:three-node        # 接力：A→B→C→A 被拒
pnpm test:e2e:three-contention  # 并发争抢：B/C 同时请求，一个赢、另一个 expired
pnpm test:e2e:three-conflict    # 同步冲突三选：保留云端/本机/分叉，B/C 观察结果
```

等价于分别运行：

```bash
pnpm test:e2e:desktop -- e2e/three-node-handoff.spec.ts
pnpm test:e2e:desktop -- e2e/three-node-contention.spec.ts
pnpm test:e2e:desktop -- e2e/three-node-conflict.spec.ts
```

三条都是独立 spec，不含原生矩阵的 6 个 spec。

## 4. 场景

### 4.1 接力（handoff）

1. **A（Windows）启动** Browser，持有锁。
2. **B（Ubuntu）** 点启动 → 409 → 请求接管；A 同意 → A 停止上传 → B 自动启动。
3. **C（macOS）** 点启动 → 409 → 请求接管；B 同意 → B 停止上传 → C 自动启动。
4. **A 再次请求** → C 拒绝 → A 显示「对方拒绝」，C 保持运行。
5. 清理：停止 C、关闭三端、强制释放锁、删除 Browser。

交接后测试会确认锁连续持有 3 秒（`waitForStableLock`），避免下一端在锁抖动时抢跑。

### 4.2 并发争抢（contention）

1. A 启动并持有锁。
2. B、C **同时**点启动；两端都收到 409 并出现「请求接管」。
3. B、C **同时**发起接管请求，A 的 pending 列表只展示其中一条。
4. A 同意当前展示的请求：
   - 被同意的一端自动启动并持有锁；
   - 另一端立即收到 `expired`（服务端在 approve 后把同一 Browser 其他 `requested` 请求置为 expired），不需要等 60s TTL。
5. 测试自动识别获胜方（B 或 C），断言败方 `takeover-expired`、胜方运行中。
6. 清理同 4.1。

### 4.3 同步冲突（conflict）

A 本地有未上传改动，同时云端 head 已前进；A 通过 UI 三选，B/C 作为真实观察端。

1. **保留云端**：A 拉取云端 head，head 不变；B/C 仍是同一 Browser。
2. **保留本机**：A force full 覆盖 head；测试轮询到 head 前进；B/C 仍是同一 Browser。
3. **分叉**：A 先真实启停一次生成云端 bundle，再制造脏数据；选择分叉后 A 自动启动副本。clone 会继承源 Browser 的 share，B/C 刷新列表即可看到新 Browser。

三条用例复用同一组三端节点；B/C 通过刷新按钮模拟真实用户查看结果。

## 5. 账号与耗时

三条线路都使用每平台独立账号。独立账号会在每个 spec 进程首次运行时创建/登录一次（约 20–30s），之后复用；断言只检查锁、接管状态、head 版本与 Browser 列表等数据正确性。

这些用例覆盖的两个典型回归：

1. approved 后自动启动重试必须单飞：多个 `launchBrowser` 重叠会把刚启动的实例停掉并释放锁（store 单飞 + 同一 request 只触发一次重试）。
2. approve 后同 Browser 的其他 pending 请求由服务端立即置为 `expired`，败方 UI 在下一轮轮询就能显示结果，而不是空等 60s TTL。

## 6. 故障排查

| 现象 | 检查 |
|---|---|
| spec 被 skip | `e2e.config.local.json` 是否同时有 `ubuntu`、`macos` |
| B/C 一直不出现在列表 | A 是否把 Browser 分享给 B/C；账号是否 active |
| 某端 401 / 登录页 | 是否测试中途重新登录顶掉了 token；账号是否被禁用 |
| C 点启动直接启动（没有请求按钮） | 新持有者锁未稳定；看 `waitForStableLock` 报错与 B 端日志是否有 `lock lost` |
| 接管后新端立刻关闭 | 检查是否有并发启动重试；store 单飞修复前的典型表现 |
| 并发争抢两端都启动 | 服务端 decision 非原子或 approve 后兄弟请求未失效；检查最新 API 与 D1 |
| 败方一直 waiting 到 60s | approve 后未把同 Browser 其他 requested 置 expired；确认 API 版本 |
| 冲突对话框不关闭 | 分叉源 Browser 是否已有云端 bundle；没有 bundle 时 clone 会卡住，先做一次真实启停 |
| keep-local 后 head 未变化 | force upload 仍在进行；测试已用轮询等待，若超时看主进程日志 `force full upload start/done` |
| B/C 看不到分叉副本 | clone 会继承源 share；检查 `/api/browsers` 是否已有新 Browser 与 share 行 |
| 某端登录页 | 远端 settings 是否写入；API 隧道是否可用 |
| macOS 点击无响应 | 参考双端 runbook 的 CDP/显示排查 |

## 7. 与其它线路的关系

| 线路 | 范围 | 命令 |
|---|---|---|
| 原生矩阵 | 每个 OS 各自跑 9 个单端用例 | `pnpm test:e2e:matrix` |
| 双端 | Windows + 1 个远端的 3 条接管用例 | `E2E_NODE=ubuntu pnpm test:e2e:desktop -- e2e/two-node-takeover.spec.ts` |
| 三端联动 · 接力 | 三套 UI 同场接力，1 条端到端用例 | `pnpm test:e2e:three-node` |
| 三端联动 · 并发争抢 | B/C 同时请求，一个赢、另一个 expired | `pnpm test:e2e:three-contention` |
| 三端联动 · 同步冲突 | 保留云端/本机/分叉三选，B/C 观察 | `pnpm test:e2e:three-conflict` |
