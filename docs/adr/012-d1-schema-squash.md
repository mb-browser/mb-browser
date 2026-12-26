# ADR-012：D1 Schema 合并与废弃列移除

- **状态**：已接受
- **修订**：[ADR-008](./008-browser-metadata-single-r2.md) §2（`cloudflare_account_id` 由「弃用」改为「删除」）、[ADR-007](./007-browser-config.md) §2（移除 legacy `proxy_config`）
- **修订**：[ADR-015](./015-d1-incremental-after-squash.md) — squash 仅作基线，之后增量
- **修订**：第二次 rebaseline：`0002`–`0008` 并入 `0001`，删除 `users.session_version`，见下文「修订记录」

## 背景

011 完成 Browser 术语同构后，D1 仍保留 **8 个增量 migration**（`0001_init` … `0008_browser_metadata`），其中含：

- 已废弃的 `browsers.cloudflare_account_id`（ADR-008 不再读写）
- ADR-007 结构化代理后的 legacy `proxy_config` 列与回退逻辑
- 分散的 `ALTER TABLE`、一次性 `UPDATE`，不利于新环境 bootstrap

ADR-009 的 `browser_groups` / `browsers.group_id` 尚未入库。

## 决策

### 1. 单一 squashed migration

- **删除** `0002`–`0008` 及旧 `0001_init.sql`
- **仅保留** `apps/api/migrations/0001_schema.sql` 作为 fresh install 的完整 schema
- **不提供**从旧 8 文件 schema 的增量升级 migration；升级须 **重置 D1** 或维护窗口内手工 DDL

### 2. 移除的列

| 表 | 列 | 原因 |
|----|-----|------|
| `browsers` | `cloudflare_account_id` | ADR-008 单一 master R2 |
| `browsers` | `proxy_config` | ADR-007 结构化 `proxy_server` 等为唯一存储 |

### 3. 新增（ADR-009 schema 先行）

- 表 `browser_groups`
- 列 `browsers.group_id` → `browser_groups(id) ON DELETE SET NULL`

API / UI 实现仍按 ADR-009 分阶段交付；本 ADR 仅定 schema。

### 4. `browsers` 宽表职责（不变）

同一行承载：identity（`name`, `r2_prefix`）、metadata（`notes`, `group_id`）、launch config（ADR-007 列）、`created_by_user_id`（统计用）。

### 5. 代码同步

- 共享类型 `Browser` 移除 `cloudflareAccountId`、`proxyConfig`
- API create/update 不再接受上述字段
- `browser-config` 移除 `proxy_config` 回退解析

## 后果

### 正面

- 新开发者一条 migration 看清全库
- 无幽灵列、无双读逻辑
- ADR-009 groups 与现有表同批创建

### 负面

- 已有本地/远程 D1 须重置或手工迁移
- 无法从仍含 `profiles` 表的 pre-011 DB 直接跳到本 schema（须先 011 或全量重置）

## 修订记录

发布前无需兼容旧数据，执行第二次 rebaseline：

- 旧的 `0002`–`0008` 全部并入 `0001_schema.sql`：`sessions`、`refresh_tokens.session_id`、平台标签 seed、限流表（`rate_limit_buckets` / `login_lockouts`）、`app_logs`、`user_preferences`、各项 `app_settings` seed。
- 删除 `users.session_version`（ADR-017 的 per-device session 已不再使用）。
- 迁移目录只剩 `0001_schema.sql`；后续从 `0002` 起增量。

## 参考

- [migrations/README.md](../../apps/api/migrations/README.md) — 本地重置命令
