# ADR-006：带版本 manifest 的增量 Browser 同步

- **状态**：已接受

## 背景

Browser 停止/启动当前上传并下载 Chromium `userDataDir` 的**完整** `bundle.tar.gz`。简单可靠，但 Browser 变大（缓存、IndexedDB、扩展）后变慢且昂贵。

我们需要：

- 日常 Stop/同步时**增量上传**
- 本地有数据时 Start **增量拉取**
- 上传与拉取共享的**版本文件**
- **定期全量重设基线**以限制链长度与恢复成本
- **History 快照**仍为全量 bundle（GoLogin 式恢复点）

## 决策

### 1. 版本 manifest（R2 上为权威）

每 Browser，位于 `browsers/{browserId}/sync/`：

| 对象 | 职责 |
|------|------|
| `head.json` | 指向最新版本 id + 摘要（小，优先获取） |
| `versions/{versionId}.json` | 一次同步代次的 manifest |
| `objects/{aa}/{bb}/{hash}` | 按内容寻址的文件 blob（去重） |
| `bundle.tar.gz` | **物化**的完整 Browser（拉取/History 回退） |

每个 `versions/{versionId}.json` 包含：

- `version`、`parentVersion`、`type`：`full` | `delta`
- `lastFullVersion`、`lastFullAt`
- `deltaBytesSinceLastFull`、`deltaCountSinceLastFull`
- `files`：相对路径 → `{ hash, size }`
- `deleted`：自父版本删除的路径
- `uploadedBytes`（仅本修订）

本地影子：`{browserDir}/.mb-sync-state.json`，含已应用 `version`、manifest 哈希与计数器。

### 2. 排除路径（永不进入 manifest 或 bundle）

Chromium 缓存与临时目录，如 `Default/Cache`、`Code Cache`、`GPUCache`、`ShaderCache`、`GrShaderCache`、`DawnCache`、锁文件。见 `packages/core/src/sync/exclude-paths.ts`。

### 3. 何时上传**全量** vs **增量**

| 规则 | 动作 |
|------|------|
| 无本地基线 / 首次同步 | **全量**（必需） |
| History 手动快照 | **全量**（必需） |
| 距 `lastFullAt` ≥ 30 天 | **提示全量**（用户确认） |
| `deltaBytesSinceLastFull` > **20 MB** | **提示全量** |
| `deltaCountSinceLastFull` ≥ **120** | **提示全量**（熔断） |
| 用户在提示选「稍后」 | 最多再允许 **10** 次增量，然后**强制全量** |
| 其他 | **增量** |

成功**全量**后：将 `deltaBytesSinceLastFull`、`deltaCountSinceLastFull` 置 0；`lastFullVersion` 设为当前版本。

### 4. 何时**增量拉取** vs **全量拉取**

优先**增量拉取**：

1. 获取 `head.json`
2. 与本地 `.mb-sync-state.json` 对比
3. 沿版本链从本地走到 head；仅下载缺失的 `objects/*`
4. 本地应用 `deleted` 路径

在以下任一情况切换为**全量拉取**（物化 `bundle.tar.gz`）：

- 无本地基线或链中缺失中间版本
- **待拉取字节** > **20 MB**（与上传同阈值）
- 服务端自上次全量起**链深度** > **30** 个增量
- 客户端在上传提示后选择全量

服务端在每次同步后**物化** `bundle.tar.gz`（异步 `waitUntil`），全量拉取仍为单次 HTTP GET。

### 5. History 快照

不变：每次成功同步仍可将物化 `bundle.tar.gz` 复制到 `snapshots/{uuid}.tar.gz`（仅全量）。从 History 恢复不重放增量链。

**管理界面：** 谁可查看/恢复/删除 History 见 [ADR-010](./010-browser-history-admin-only.md)（仅 Admin；Desktop 不提供）。

### 6. 实现分层

- `@mb-browser/shared`：`BrowserSyncHead`、`BrowserSyncVersion` 类型
- `@mb-browser/core`：扫描/排除/差异、策略（`evaluateUploadPlan`、`evaluatePullPlan`）、同步客户端扩展
- `apps/api`：head/version 路由、对象 PUT/GET、物化 bundle、扩展 `sync-complete`
- `apps/desktop`：同步阶段 UI；「建议全量备份」弹窗

## 后果

### 正面

- 日常 Stop/Start 仅传输变更文件
- 20 MB + 120 次 + 30 天规则防止无限增量链
- 物化 bundle 保留简单回退与 History
- 单一版本文件对称上传/拉取

### 负面

- 比仅全量 tar 部件更多（manifest、对象、删除）
- 服务端须物化 bundle 并修剪旧对象 blob
- 多机编辑仍须同步锁（既有）

## 曾考虑的替代方案

- **仅全量 tar** — 拒绝（规模上太慢/太大）
- **仅增量上传、拉取始终全量** — 拒绝（Start 仍慢）
- **无限增量链** — 拒绝；物化 + 熔断 + 20 MB 上限
- **块级 rsync** — 延后（复杂度更高）

## 常量（代码为权威）

定义于 `packages/core/src/sync/sync-policy.ts`：

| 常量 | 值 |
|------|-----|
| `DELTA_BYTES_FULL_THRESHOLD` | 20 MiB |
| `MAX_DELTA_COUNT_SINCE_FULL` | 120 |
| `FULL_BACKUP_MAX_AGE_MS` | 30 天 |
| `POSTPONE_FULL_MAX_DELTAS` | 10 |
| `MAX_DELTA_CHAIN_DEPTH` | 30 |

## 修订：同步一致性加固

- **版本保留按时间**：保留集 = 按 R2 `uploaded` 最新的 150 个版本 ∪ head ∪ head 回溯到最近 full 的链；prune 与对象 GC 共用 `computeRetainedVersionKeys`。对象 GC 增加 24 小时最小存活期，已存在对象的 PUT 会刷新存活。
- **物化失败不覆盖 bundle**：缺任一对象即判定失败；bundle 带 `customMetadata.syncVersion`，状态接口提供 `bundleVersion` / `bundleStale`。
- **bundle 为准的版本**：恢复 / 克隆版本带 `manifestSource: 'bundle'`，客户端强制全量拉取且不按空 `files` 清理本地。
- **parent 取本地基线、拉取失败不吞**：上传 `parentVersion = 影子 version`；无影子而云端有 head 的非 force 上传在客户端报冲突；读 head / 下载失败一律抛出，启动以 `sync_pull_failed` 中止；「保留云端」拉取成功后才替换影子。
- **head CAS + 写入持锁 + 全量两阶段**：head 用 R2 条件写推进，并发 push 恰好一个成功；push / 对象 / bundle 写入要求持有未过期锁；全量 bundle 先传 `bundle-staging/{versionId}.tar.gz`，push 成功才提升为正式 bundle。旧 `PUT /bundle` deprecated，过渡期保留并标记 `syncVersion: 'unknown'`。
- **全量拉取对账**：bundle 只是种子，client 版本按 head manifest 补齐 / 删除，影子以目标 manifest 为准；增量链按工作状态判断下载；本地总量超过 `SERVER_MATERIALIZE_MAX_BYTES`（移到 shared）一律 full 上传。
- **锁原子化并绑定用户**：acquire / renew / release 为带条件的单条语句；锁与实例行绑定 JWT 用户（迁移 `0015`）；ttl 限幅；stale 优先看 `sync_locks.renewed_at`。
- **持锁期间持续续期**：续期从心跳中拆出，由 `SyncLockKeeper` 覆盖 acquire 到 release 的全程（含 Stop 上传）；`lock_lost` 时上传中止且不 push。
