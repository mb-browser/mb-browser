# D1 migrations

Wrangler 按**文件名字典序**应用。`0001_schema.sql` 是唯一基线：早期 squash 见 [ADR-012](../../../docs/adr/012-d1-schema-squash.md)，第二次 rebaseline（`0002`–`0008` 并入）见 [ADR-015](../../../docs/adr/015-d1-incremental-after-squash.md)。

| File | Purpose |
|------|---------|
| `0001_schema.sql` | 最终基线：users / refresh_tokens / sessions、browsers、标签与分组、instances / sync、cloudflare_accounts、History、审计、限流、app_logs、user_preferences 及全部 seed |
| `0002_takeover_requests.sql` | 接管握手请求表 |
| `0003_takeover_force.sql` | 强制接管审计字段 `forced` |
| `0004_browser_ownership.sql` | Browser 归属 / 使用级分享 / 归属审计 / Admin 留言（ADR-018） |
| `0005_browser_audit_durability.sql` | 归属操作日志快照 + 跨 Browser 删除保留；留言已读审计（ADR-018） |
| `0006_durable_metadata_config_audit.sql` | 元数据 / 配置审计快照 + 跨 Browser / 用户删除保留（ADR-018 审计完整性） |
| `0007_sync_log_durability.sql` | sync_log 快照化 + 跨 Browser 删除保留，接入全局操作日志（ADR-018） |
| `0008_user_inbox.sql` | Admin 回复、用户收件箱未读字段（ADR-018） |
| `0009_logging_v2.sql` | `app_logs` 检索列（event/trace/user/instance/route/status/duration）与 `err_json`（ADR-019） |
| `0010_browser_extensions.sql` | Browser 扩展登记（内容寻址 + 跨机稳定 ID，ADR-020） |
| `0011_proxy_profiles.sql` | 代理档案（endpoint/core）+ `browsers.proxy_profile_id` 绑定（ADR-021） |
| `0012_remove_dead_geo_template.sql` | 清理已失效的非默认 geo 模板：先解绑 browsers 再删除；`0001` 历史 seed 由本迁移移除 |
| `0013_extension_permissions.sql` | 扩展 manifest 权限/风险快照（ADR-020 trust v1）：permissions/optional/host/content matches/risk flags |
| `0014_package_licenses.sql` | 导出包许可、激活与启动计数（ADR-022） |
| `0015_sync_lock_identity.sql` | `sync_locks.holder_user_id` / `renewed_at`、`instances.user_id`（锁原子化并绑定用户；旧行为 NULL 按未绑定兼容） |
| `0016_refresh_token_rotation.sql` | `refresh_tokens.rotated_at`（轮换改为标记，区分客户端并发与重放；旧行为 NULL = 未消费） |
| `0017_login_lockout_window.sql` | `login_lockouts.window_started_at`（失败计数带时间窗、单条 UPSERT 原子计数；旧行为 NULL，未锁定的下次失败从 1 重新计数） |
| `0018_proxy_profile_grants.sql` | 代理档案分配表 `proxy_profile_grants`（档案默认仅 Admin 可见，分配给用户后才可见、可绑定） |
| `0019_app_logs_archived_at.sql` | `app_logs.archived_at` 与未归档行的部分索引（月度归档后保留热库行，修剪按「已归档且超过 45 天」；旧行为 NULL = 未归档） |
| `0020_package_launch_confirm.sql` | `package_license_launches.status`（`pending` / `confirmed`，默认 `confirmed` 兼容历史行）与待确认索引（两步计数协议；回退后由 `0022` 删除） |
| `0021_app_logs_created_at_id.sql` | `app_logs(created_at, id)` 复合索引（日志外送按游标增量读取；回退外送后由 `0022` 删除） |
| `0022_lock_revocations_and_feature_trim.sql` | `sync_lock_revocations`（管理员吊销与删锁同事务写入）；删除 `package_license_launches.status` 与待确认索引（回退两步计数）、删除 `idx_app_logs_created_at_id`（回退日志外送） |
| `0023_package_launch_request_nonce.sql` | `package_license_launches.request_nonce` 与 `(license_id, request_nonce)` 部分唯一索引（activate 按 nonce 幂等，客户端可安全重试） |
| `0024_package_launch_replay_snapshot.sql` | `package_license_launches` 增加签发时的 `max_launches_at_issue` / `license_expires_at_at_issue` 快照与 `replayed_at`（重放令牌与原令牌一致；已重放的记录不再退次） |
| `0025_package_launch_snapshot_backfill.sql` | 回填 0024 之前带 `request_nonce` 的启动记录的签发快照 |
| `0026_oauth_identities_and_trial.sql` | GitHub OAuth 身份、OAuth 短期状态、试用账号到期字段（ADR-023） |
| `0027_storage_targets.sql` | `cloudflare_accounts` → `storage_targets`（`account_id` 换算成 endpoint，`use_worker_proxy` → `upload_mode`）；`browsers.r2_prefix` → `storage_prefix`；备份状态键 `d1_backup_last_*` → `db_backup_last_*`（ADR-025） |
| `0028_proxy_profile_owner.sql` | `proxy_profiles.owner_user_id`：非空为用户私有档案（本人与 Admin 可见、可编辑、可绑定，不参与分配；用户删除时级联删除），为空为团队档案（ADR-021 修订） |

## 规则

**已 apply 的文件禁止 rewrite。** `0001` 只承载 fresh install，且在第二次 rebaseline 后重新冻结；任何新增变更从下一个编号按字典序追加（当前 `0028` 已占用，下一文件自 `0029_*.sql` 起）。

**与 `../migrations-pg/` 成对维护（ADR-025）。** 每个新迁移都要在两个目录各提交一份，文件名完全相同：

- PostgreSQL 版本：`INTEGER` 写 `BIGINT`；时间列仍是 `TEXT`，默认值写 `to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')`（对应 SQLite 的 `datetime('now')`）；布尔仍是 `INTEGER 0/1`。
- 只有一边需要做事时（例如 SQLite 改列要重建表），另一边也要放同名文件，内容可以只写 `SELECT 1;`，两边按文件名记账才能对齐。
- `apps/api/src/test/schema-parity.test.ts` 比对两边跑完后的表、列、主键、唯一约束与 `idx_*` 索引，以及文件名集合；不一致即失败。
- `migrations-pg/0001_schema.sql` 是等价于 SQLite 最终 schema 的基线，`0002`–`0026` 为占位。

历史说明：上一轮的 `0002`–`0008` 已被 rebaseline 吸收进 `0001`，这些文件名不会再出现，避免与旧库的 apply 记录冲突。

## Local dev

```bash
# 全量重放（仅开发便利）
rm -rf apps/api/.wrangler/state/v3/d1
pnpm migrate:local
```

```bash
# 只应用未执行的部分
pnpm migrate:local
```

## Production

生产**禁止** delete/recreate D1 作为常规升级，只追加 apply：

```bash
pnpm migrate:remote
```

Fresh installs never create deprecated columns（`session_version`、`cloudflare_account_id`、`proxy_config`）。
