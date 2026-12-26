# ADR-010：History 全量历史仅 Admin 管理

- **状态**：已接受

## 背景

ADR-006 定义 **History 快照**：每次同步物化 `bundle.tar.gz` 后，复制到 R2 `snapshots/{id}.tar.gz` 并在 D1 `browser_snapshots` 索引，供回滚到某一全量时刻。

当前实现将 **列表 / 恢复** 暴露在 **Desktop**（`HomeView` History 面板 + IPC）。这与产品角色划分冲突：

1. **Desktop** 面向日常操作员：启动 Browser、与云端**最新**状态同步（sync head），不应承担运维级「选版本回滚」。
2. **History 恢复** 影响云端与所有客户端的基准状态，属于**集中运维**动作，应与 Admin 其他管理能力（标签词表、Browser 配置审计）同属 **Admin**。
3. 若 Desktop 可本地 Restore，仅改本地目录而不同步云端 head，会造成多机状态分裂。

产品说明见 [product.md](../product.md) History 节。

## 决策

### 1. 职责边界

| 动作 | Desktop / CLI（user JWT） | Admin（admin JWT） |
|------|---------------------------|---------------------|
| Stop/Start 与 **最新** sync head 对齐 | ✅ | — |
| 同步管道**自动**追加 History 条目 | ✅（被动，无 UI） | — |
| 查看 History 列表 | ❌ | ✅ |
| 从 History **恢复**（云端回滚） | ❌ | ✅ |
| 删除 History 条目 | ❌ | ✅ |
| 手动创建 History（立即备份 + 可选备注） | ❌ | ✅ |
| 配置保留策略（条数上限等） | ❌ | ✅（或平台级配置） |

**CLI** 与 Desktop 相同：不提供 History 管理子命令；运维脚本须使用 **Admin 会话** 或后续专用 Admin API。

### 2. Desktop 行为（目标）

- **移除** History 面板、相关 IPC（`browsers:snapshots`、`browsers:restore-snapshot`）、preload 与 renderer 状态。
- Stop 时「Full backup now」等**同步策略**弹窗保留：属于上传全量，可在后端产生 History 条目，但 Desktop **不展示**结果、不提供 Restore。
- Start 仅拉取 **sync head** 最新链，不从 History 选择版本。

### 3. Admin 行为（计划实现）

Admin **Browsers** 详情或独立 **History** 页，针对每个 Browser：

- 列表：时间、大小、备注（手动创建时）、来源 instance（可选）
- **恢复**：将所选快照提升为当前云端权威状态（见 §4）
- **删除**：删除 D1 行 + R2 对象
- **立即备份**：基于当前物化 `bundle.tar.gz` 复制新快照，可填备注

须校验 Browser **无运行中实例**（或强制停止提示）后再恢复/删除。

### 4. 恢复语义（云端）

Admin **恢复** 不是仅改某一 Desktop 本地目录，而是**云端回滚**：

1. 将 `snapshots/{snapshotId}.tar.gz` 复制/提升为当前 `browsers/{id}/bundle.tar.gz`（物化基线）。
2. 写入新的 **full** 版本 manifest，`head.json` 指向该版本；增量链自该全量点重新开始（与 ADR-006「从 History 恢复不重放增量链」一致）。
3. 各 Desktop 下次 **Start** 时按既有 pull 规则拉取该全量/后续 head。

不在 Admin 恢复路径上直接写客户端本地 `userData` 目录。

### 5. API 表面（计划）

**迁移现有路由（Breaking，实施 ADR-010 时）：**

| 当前 | 目标 |
|------|------|
| `GET /api/browsers/:id/snapshots`（任意 JWT user） | 改为 **`GET /api/admin/browsers/:id/snapshots`**（admin JWT）或同等 admin 前缀 |
| `GET /api/browsers/:id/snapshots/:snapshotId/bundle` | Admin 下载 / 内部恢复用；不对 Desktop user 暴露 |

**新增（admin JWT）：**

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/admin/browsers/:id/snapshots` | 手动创建（可选 `note`） |
| POST | `/api/admin/browsers/:id/snapshots/:snapshotId/restore` | 云端恢复 |
| DELETE | `/api/admin/browsers/:id/snapshots/:snapshotId` | 删除条目 + R2 |

可选扩展：`browser_snapshots.note` 列存储手动备份备注。

**core：** `ApiClient` 中 snapshot 方法迁至 admin 命名空间或增加 `requireAdmin` 路由常量；Desktop / user CLI **删除**调用。

### 6. 自动保留

服务端按 `app_settings.snapshot_max_count`（默认 20，夹紧 5–100）自动删最旧（[snapshot-settings.ts](../../apps/api/src/lib/snapshot-settings.ts)）。Admin Setup 可配置；无 per-browser 覆盖。

### 7. 与 ADR-006 的关系

- ADR-006 §5 **不变**：同步管道仍自动写入 History。
- ADR-010 仅规定**谁可以管理** History，不改变 R2 布局或物化时机。

## 后果

### 正面

- Desktop 职责单一：最新状态同步，无版本选择负担。
- History 回滚集中审计，可在 Admin 侧扩展操作日志。
- 避免「仅本地 Restore」导致的多机分裂。

### 负面

- 现场操作员无法在本机自助回滚，须 Admin 权限或联系运维。
- 需迁移/删除 Desktop 已有 History UI 与测试；Admin 新 UI + API 工作量。

## 曾考虑的替代方案

| 方案 | 结论 |
|------|------|
| Desktop 可查看、仅 Admin 可恢复/删除 | 拒绝 — 查看即引导错误操作；边界不清晰 |
| Desktop 本地 Restore、不同步云端 | 拒绝 — 多机不一致 |
| CLI user 子命令 `snapshots restore` | 拒绝 — 与 Admin 运维集中化冲突 |
| History 完全取消，仅依赖 sync 链 | 拒绝 — 运维仍需命名恢复点，且 ADR-006 已投入 |

## 参考

- [product.md](../product.md)
- [ADR-006](./006-incremental-browser-sync.md)
- [incremental-sync.md](../incremental-sync.md)
