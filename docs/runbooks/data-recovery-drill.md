# 数据保护与恢复演练 runbook

> **适用**：Cloudflare（D1 白名单表备份 + R2）。§4 密钥轮换、§5 删除边界与 §5.2 孤儿清扫的保险两种部署都适用（操作命令分别给出）。自建 SQLite 的备份是整库快照，恢复用 `node main.js restore --list` / `restore latest`，见 [self-host.md §6 数据与备份](../self-host.md#6-数据与备份) 与下文 [§0](#0-自建服务端的备份与恢复)；PostgreSQL 由运维用外部工具备份。

本文描述 D1 备份/恢复演练的可重复步骤、密钥轮换行为、删除边界与剩余风险。适用于运维、平台管理员与发布评审。

- 范围：本地隔离的 D1/R2 测试数据（`--persist-to` 独立目录）；不连接生产
- 关联：[security.md §D1/R2](../security.md) · [deployment.md §Cron](../deployment.md) · [config-encryption-key-compromise](./config-encryption-key-compromise.md) · [secrets.md](../secrets.md)

> 生产恢复/密钥轮换需单独审批。演练证据目录（`test-results/` 下，已 gitignore）包含测试账号密码哈希与测试密文，禁止提交或外发。

---

## 0. 自建服务端的备份与恢复

自建不走本文 §2–§3、§7 的 D1 JSON 导出与 `scripts/data-drill.mjs`：

| 项 | 自建 SQLite |
|----|-------------|
| 实现 | `apps/server/src/sqlite-backup.ts`（快照）、`sqlite-restore.ts` / `restore-command.ts`（恢复） |
| 时间 | 每天 03:00 UTC（进程内调度，`MB_SCHEDULER` 默认开启）；也可 `POST /api/admin/ops/d1-backup` 手动触发 |
| 位置 | 对象存储 `backups/sqlite/<时间戳>/`：`mb-browser.sqlite.gz` + `manifest.json`（最后写；只认 `ok: true`） |
| 保留 | 30 天，始终保留最新一份完成的备份 |
| 恢复 | 先停服务，再 `node main.js restore --list` 查看、`node main.js restore latest`（或指定前缀）恢复；原库改名为 `<库文件>.pre-restore-<时间戳>` 保留，启动时自动补跑迁移。Docker Compose：`docker compose -f deploy/compose.yaml stop server` 后 `docker compose -f deploy/compose.yaml run --rm server node main.js restore latest` |
| 演练 | 在一份数据目录的副本上（另设 `MB_DATA_DIR`，不要指向生产目录）执行 restore 并启动，核对 Admin 中的用户、Browser 与同步 |

对象存储里的 Browser 数据（`browsers/` 等）不在数据库快照里。本机目录存储每个 key 一个目录、正文与指针分开存放，不能当普通文件树挑选恢复；要保护这部分数据，对整个数据卷（`MB_DATA_DIR`，Docker 下为 `mb-data` 卷）做停机或快照级备份。

---

## 1. 结论摘要

| 项目 | 结论 |
|------|------|
| D1 白名单表备份 | `manifest.json` 为 `ok:true`，含 `tables`、`restoreOrder` 与 `rowCounts` |
| 白名单表恢复到临时 D1 | 按 `restoreOrder` 插入后逐表行数应与 manifest 一致（`countMismatches: []`），外键检查无违例（`fkViolations: []`） |
| 扩展/代理档案/分享/审计/同步/消息/接管 | 均已纳入白名单，关键外键可连接 |
| 密钥轮换 | 需人工重存：旧密文在新 key 下不可读；R2 凭证与 legacy 代理密码可重存；proxy profile 需删除重建 |
| 删除边界 | Browser 删除**不可恢复**：删除后立即异步清理 `browsers/<id>/` 整个前缀，History 快照一并删除 |
| 自动 prune | 只删除可解析的合法备份前缀；未知目录/手工备份不删 |

剩余风险集中在 **R2 对象本身不在 D1 备份**、**旧备份的密钥时代**、以及 Browser 删除后的 R2 清理（删除后异步 purge `browsers/<id>/` 与 `extensions-staging/<id>/`，每日 Cron 兜底清扫 D1 已无记录且超过 7 天的前缀，带 §5.2 的保险；只覆盖 Worker 绑定的桶）。

---

## 2. D1 备份机制现状

实现：`apps/api/src/lib/d1-backup.ts`；Cron `0 3 * * *`；也可 `POST /api/admin/ops/d1-backup`。

| 项 | 现状 |
|----|------|
| 对象前缀 | `backups/d1/{ISO-timestamp}/`（`:`/`.` 替换为 `-`） |
| 文件 | `manifest.json` + 各表分片（`format: 2`）：按 rowid 每 2000 行一页；单页表为 `{table}.json`，多页表为 `{table}.0001.json`…，以 `manifest.shards[table]` 为准（旧备份无 `shards`，只有 `{table}.json`） |
| 恢复准入 | **只认 `manifest.ok === true`**；失败时写 `ok:false` 并尽量删除不完整表文件 |
| 保留 | 30 天，`pruneD1Backups` 按前缀删除 |
| 状态 | 写 `app_settings.db_backup_last_at` / `db_backup_last_ok` |
| 告警 | 失败时 `notifyAlert`（需 `ALERT_WEBHOOK_URL`） |
| Setup | `db_backup` 新鲜度 >48h 或失败为 not ok；不纳入公开 `/health` 的 503 |

### 2.1 备份表白名单

白名单以 `apps/api/src/lib/d1-backup.ts` 的 `D1_BACKUP_TABLES` 为准，文档不再重复列表，避免和代码脱节。

不备份的表登记在 `D1_BACKUP_EXCLUDED`（附理由）；`d1-backup-coverage.test.ts` 重放迁移，任何新表两边都没登记即测试失败。

manifest 同时写入 `restoreOrder`（`D1_BACKUP_RESTORE_ORDER`）：

`users` → `browser_groups` → `browser_tag_definitions` → `geo_lookup_templates` → `proxy_profiles` → `app_settings` → `user_preferences` → `browsers` → `browser_tag_assignments` → `browser_extensions` → `browser_shares` → `browser_snapshots` → `browser_access_audit` → `browser_metadata_audit` → `browser_config_audit` → `sync_log` → `admin_messages` → `takeover_requests` → `storage_targets` → `package_licenses` → `package_license_activations` → `package_license_launches`。

关键约束：`proxy_profiles` 必须先于 `browsers`（`browsers.proxy_profile_id`）；`users` 必须先于 `browsers`、`browser_extensions`、`proxy_profiles`、`browser_shares`。

### 2.2 覆盖范围与剩余缺口

| 数据 | 是否备份 | 说明 |
|------|----------|------|
| `browser_extensions` | 是 | 扩展登记可恢复；R2 `extensions/<sha>.zip` 不在 D1 备份 |
| `proxy_profiles` | 是 | 代理档案（密文）可恢复；需先于 `browsers` |
| `browser_shares` | 是 | 分享关系可恢复 |
| `browser_access_audit` / `browser_metadata_audit` / `browser_config_audit` | 是 | 审计历史可恢复 |
| `sync_log` | 是 | 同步历史可恢复 |
| `admin_messages` / `takeover_requests` | 是 | 站内消息/接管请求可恢复 |
| `package_licenses` / `package_license_activations` / `package_license_launches` | 是 | 已签发导出包许可、激活与启动计数可恢复 |
| `browser_snapshots` | 仅行 | R2 `snapshots/*.tar.gz` 不在 D1 备份 |
| `browser_extensions` 的 R2 包、Browser profile、storage-state、sync 对象、bundle | 否 | D1 备份只含元数据；R2 需独立桶级保护/保留策略 |
| `refresh_tokens`、`sessions`、`sync_locks`、`instances`、`rate_limit_buckets`、`login_lockouts` | 否 | 瞬态数据，可重建 |
| `app_logs` | 否 | 45 天热库 + 12 个月 R2 月归档，独立保留 |

### 2.3 其他备份语义细节

- `app_settings` 的 `db_backup_last_at/last_ok` 在导出**之后**写入，因此备份内的 `app_settings` 行数不包含本次状态键。属预期，不是丢失。
- `pruneD1Backups` 只删除能解析为 `backups/d1/{ISO}/` 的合法前缀；`backups/d1/manual-*` 或非法日期目录不会被删除（已加单测）。手工备份仍建议使用 `backups/manual/` 等独立前缀，避免与自动保留策略混淆。
- 备份 JSON 含 `users.password_hash` 与 `storage_targets` 的 `enc:v1:` 密文；桶必须私有，访问权限按敏感数据管理。
- 恢复时 `created_by_user_id` 等可空引用若指向已不存在的用户，恢复辅助脚本会置 NULL 并记录 `nulledReferences`；不可空引用（如 `browser_shares.user_id`）仍会通过外键检查暴露，需先补齐用户或删除对应行。

---

## 3. 恢复演练要点

### 3.1 环境与隔离

- 使用独立 persist 目录（如 `test-results/data-drill-<timestamp>/persist`），**不触碰**现有 `apps/api/.wrangler` 本地状态。
- 通过 `wrangler dev --persist-to ... --env-file ...` 启动本地 API；`.dev.vars` 不参与。
- 测试数据建议覆盖：Admin + 普通用户、分组、标签、多个 Browser、测试 R2 账号（dummy key）、代理档案、测试扩展、分享、storage-state、用户偏好、站内消息，以及扩展/配置/元数据/访问/同步审计。

### 3.2 恢复到临时 D1

1. 在独立 `restore-persist` 上执行全部 migrations，得到空 schema（会带种子行）。
2. 用 `scripts/data-drill.mjs restore` 将备份 JSON 写入该 SQLite：
   - 先 `PRAGMA foreign_keys=OFF`；
   - 清空待恢复表（仅对刚迁移的空库；**禁止对主库执行**）；
   - 按 `D1_BACKUP_RESTORE_ORDER` 插入；
   - 对可空引用做孤儿清理（`created_by_user_id`、`owner_user_id`、`group_id`、`proxy_profile_id`、消息/审计的 `browser_id` 等）；
   - 统计行数并执行 `PRAGMA foreign_key_check`。
3. 用 `wrangler d1 execute --local --persist-to ...` 独立复核关键表行数与关联。

期望：行数与 manifest 一致；`fkViolations: []`；`browsers`↔`proxy_profiles`、`browser_extensions`/`browser_shares`/`admin_messages`/审计/`sync_log` 的 browser 与 user 关联均可连接。

**备份后用户被删除**：从备份的 `users.json` 移除某用户后恢复，`countMismatches` 只剩 `users`；`nulledReferences` 会把 `browser_extensions.created_by_user_id`、`proxy_profiles.created_by_user_id`、`browser_shares.granted_by_user_id` 等可空引用置空，`fkViolations` 仍为空；不可空引用会被外键检查拦截。


### 3.3 备份与密钥时代

在密钥 A 下生成的备份，其 `storage_targets` 等密文用 key A 可解密，用轮换后的 key B 解密失败（`OperationError`）。因此：**旧备份的密文属于旧密钥时代**。轮换后若要用旧备份恢复，必须保留旧 key，或在恢复后按“重存 R2 凭证/代理密码”流程重新录入。R2 对象本身不受 `CONFIG_ENCRYPTION_KEY` 加密。

---

## 4. `CONFIG_ENCRYPTION_KEY` 轮换

实现：`apps/api/src/lib/secret-crypto.ts`（AES-GCM，`enc:v1:` 前缀，SHA-256 派生 key）。**无双 key 解密、无批量重加密工具**（与 [config-encryption-key-compromise](./config-encryption-key-compromise.md) §6 一致）。

### 4.1 轮换后的行为

| 步骤 | 结果 |
|------|------|
| key A 下写入测试 CF 账号、代理档案、legacy 代理密码 | 均以 `enc:v1:` 落库 |
| 换 key B 后读取 `/proxy-profile` | 500（解密失败） |
| 换 key B 后 `upload-credentials`（需解密 CF 账号） | 500 |
| 换 key B 后 `launch-secrets`（legacy 代理密码） | 500 |
| 用 key A 解密旧密文 | 成功 |
| 用 key B 解密旧密文 | 失败（`OperationError`） |
| key B 下重新 `PUT /api/admin/storage-targets/:id` | 200；`upload-credentials` 恢复 200 |
| key B 下重新 `PUT /api/browsers/:id/browser-config` 写 legacy 密码 | 200；`launch-secrets` 恢复 200 |
| key B 下 `PUT /api/proxy-profiles/:id` | **500**：更新逻辑会先解密旧 config |
| 删除旧 proxy profile → 新建 → 重新绑定 Browser | 200；`GET /proxy-profile` 可读 |
| 用 key B 新加密值解密 | 成功；用 key A 解密失败 |

### 4.2 轮换 runbook（当前代码能力）

1. 停写/维护窗口；备份数据库（确认 `manifest.ok:true`）并记录当前密钥版本。
2. Cloudflare：新建 R2 API Token（最小权限），不要复用可能泄露的旧 Token。自建使用本机目录存储时没有存储凭证，跳过。
3. 更新 `CONFIG_ENCRYPTION_KEY`（建议同时轮换 `JWT_SECRET`）：Cloudflare 用 `pnpm cf:put-secrets --rotate CONFIG_ENCRYPTION_KEY`；自建改 `deploy/.env` / 环境变量后重启（见 [secrets.md](../secrets.md)）。
4. 逐个重存：
   - **存储目标凭证**（如有）：Admin → 对象存储，重新保存 Access Key ID / Secret（`PUT` 不会解密旧值，可直接覆盖）。
   - **Browser legacy 代理密码**：Admin/Desktop 重新保存 `proxy.password`（`PUT browser-config` 覆盖）。
   - **`proxy_profiles`**：当前 `PUT` 会先解密旧 config，换 key 后必然失败；流程是 **删除旧档案 → 用新 key 新建 → 重新绑定 Browser**。删除会使 `browsers.proxy_profile_id` 置空，需重新绑定。
5. 验证：`/api/setup/status` 的 `encryption_key`/`storage_upload`（公开 `/health` 只给总体状态）、Desktop/CLI 同步、含代理密码的 Browser 启动。
6. 旧 key：在确认无旧密文/旧备份恢复需求后再销毁。旧 D1 备份仍需要旧 key 才能解出 CF 凭证。
7. 不要修改加密格式或私自引入双 key；若需要自动化重加密，先立 ADR。

### 4.3 风险

- `encryptSecret` 在 `CONFIG_ENCRYPTION_KEY` 为空时**拒绝写入**（503 `server_misconfigured`），不再回退明文；自建服务端生产缺该变量时不会启动。Setup 只检查缺失与 `change-me` 占位符。
- `checkEncryptionKey` 不校验密钥长度/强度；请使用至少 32 字节随机值并存入密码管理器。
- 无 `storage_targets` 变更审计；轮换后建议记录操作人/时间/账号列表。

---

## 5. 删除边界审计

| 操作 | D1 | R2 | 审计/日志 | 备注 |
|------|----|----|-----------|------|
| Browser 删除 `DELETE /api/browsers/:id` | 删除 `browsers`；`instances`/`sync_locks`/`browser_tag_assignments`/`browser_snapshots`/`browser_extensions`/`takeover_requests`/`browser_shares` 级联；`browser_config_audit`/`browser_metadata_audit`/`browser_access_audit`/`sync_log` 的 `browser_id` 置空并保留 | **立即异步清理整个前缀**：`bundle`、`storage-state`、`manifest`、`sync/*`、`snapshots/*` 全部删除，不可恢复；清理失败的残留由每日 Cron 兜底 | 删除前写 `browser_access_audit`（`action=delete`），保留 browser/actor 快照 | 活跃锁期间返回 409；Desktop 本地 `userData/browsers/{id}` 不清理 |
| 用户删除 `DELETE /api/admin/users/:id` | 不能删自己/最后一个 active admin；`users` 删除触发 `browsers.owner_user_id` 置空（回共享池）；该用户拥有的 Browser 的 `browser_shares` 先删除；`sessions`/`refresh_tokens`/`user_preferences` 级联；`browser_extensions.created_by_user_id`、`proxy_profiles.created_by_user_id` 置空 | 不删除 | 每个回池 Browser 写 `owner_user_deleted` 审计；`browser_access_audit` 保留用户名快照 | 已验证：owner 置空、share 清零、用户 session/refresh token/偏好清零，审计保留 |
| 扩展删除 `DELETE /api/browsers/:id/extensions/:extensionId` | 删除 `browser_extensions` 行 | `extensions/<sha>.zip` **保留**；GC 仅在无引用且写入满 1h 后删除；staging 24h 后删除；单次最多 500 个 | 写 `browser_extension_delete` 日志（含 sha256） | 同一 sha 被其他 Browser 引用时保留共享对象 |
| 代理档案删除 `DELETE /api/proxy-profiles/:id` | 删除 `proxy_profiles` 行；`browsers.proxy_profile_id` `ON DELETE SET NULL` | 无 | 仅日志 | Browser 回退 legacy `proxy_*` 字段；无档案审计 |
| 存储目标删除 `DELETE /api/admin/storage-targets/:id` | 删除 `storage_targets` 行 | 无 | 无审计 | 删除默认存储目标后 presign/上传不可用，需重新配置 |
| 快照删除 | 删除 `browser_snapshots` 行 | 删除对应 `snapshots/*.tar.gz` | 无 | Browser 删除时快照对象随 `browsers/<id>/` 前缀一并清理 |
| D1 备份保留 | — | `backups/d1/*` 30 天后删除 | — | 仅删除合法 ISO 前缀；未知目录/手工备份不删（见 §2.3） |
| 诊断包 | — | `client-logs/` 保留 30 天；每用户 5 次/24h，单包 20MB | Admin 可列/下载 | Cron 清理 |
| 应用日志 | `app_logs` 热库 45 天 | `backups/logs/` 12 个月 | — | 月首归档 |

### 5.1 可审计边界结论

- **R2 生命周期与 D1 元数据不是同一事务**：D1 删除成功后 `waitUntil` 异步 purge `browsers/{id}/` 与 `extensions-staging/{id}/`（失败只记 `browser.purge.fail`，不影响删除接口），每日 Cron 兜底清扫 D1 已无记录、对象最后修改超过 7 天的前缀（单次上限 20 个；带 §5.2 的保险）。影响：
  - 隐私/成本：删除 Browser 会真正删除 Cookie/Profile/快照；
  - 恢复：**删除后无法再靠「D1 备份 + 桶里残留对象」找回该 Browser 的 profile**，误删只能依赖桶级版本化 / 独立备份；
  - 只覆盖 Worker 绑定的桶；独立桶 / 非默认 `storage_prefix` 存储目标直传写入的对象不在清理范围内。
- 扩展删除是“登记先删、对象后 GC”，删除后立即不可通过 API 下载；GC 窗口内对象仍在桶内。
- 用户删除是“回池”而非“级联删除 Browser”，因此不会删除 R2；分享关系与登录态会清理。
- 审计表在 Browser 删除时保留（`browser_id` 为空、名称快照保留），可作为删除审计证据；审计表已纳入 D1 备份。

### 5.2 孤儿前缀清扫的保险与灾备操作

兜底清扫的判定是「D1 里没有这个 Browser」。D1 本身不对时（按旧备份恢复、灾备换了空库、预发 Worker 误绑生产桶），仍在使用的 Browser 也会满足这个条件，所以清扫（`sweepOrphanBrowserPrefixes`）有五道保险：

| 保险 | 行为 |
|------|------|
| 开关 | `app_settings.orphan_browser_sweep_enabled` 为 `0` / `false` / `off` 时整步跳过（记 `browser.orphan_sweep.skip`，不告警）；缺省视为开启 |
| 空表 | `browsers` 表行数为 0 → 整步跳过，发 `orphan_sweep_skipped` 告警 |
| 占比异常 | 先扫完全部 `browsers/<id>/` 前缀再决定：孤儿数 ≥ 5 且超过扫描总数的 20% → 一个都不删，告警带 `scanned` / `orphans` 数量 |
| 最小年龄 | 前缀下最后一次写入超过 **7 天**才删（原为 24 小时） |
| 留痕 | 每删一个前缀记一条 `browser.purge` info 日志（`browserId`、`deleted` 对象数、`orphanSweep: true`） |

**恢复数据库前先关闭清扫开关**（目前没有 Admin 界面，直接写 `app_settings`）：

```bash
# Cloudflare：关闭（恢复 / 切换 D1 之前执行）
wrangler d1 execute <DB> --remote --command \
  "INSERT INTO app_settings (key, value, updated_at) VALUES ('orphan_browser_sweep_enabled', '0', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"

# 自建 SQLite：服务停止时对数据目录里的库执行同一条语句（宿主机需装 sqlite3）
sqlite3 <MB_DATA_DIR>/mb-browser.sqlite \
  "INSERT INTO app_settings (key, value, updated_at) VALUES ('orphan_browser_sweep_enabled', '0', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
```

自建 PostgreSQL 用 `psql` 执行等价语句（`datetime('now')` 换成 `now()::text` 或按列类型调整）。自建 restore 会把整库（含 `app_settings`）换成快照里的版本，所以要在 **restore 之后、启动服务之前**写入。

注意事项：

1. `app_settings` 在 D1 备份白名单内（SQLite 快照是整库）：**恢复会把开关带回备份时的值**（通常是未设置 = 开启）。恢复完成后、下一次每日任务（03:00 UTC）之前，再执行一次上面的关闭语句。
2. 核对恢复后的 `browsers` 行数与桶里 `browsers/` 一级前缀数量大致相符，并确认备份之后新建的 Browser 已补录或确认放弃，再重新开启：把值改为 `1`，或删除该行。
3. 收到 `orphan_sweep_skipped` 告警时不要直接调阈值：先确认数据库与对象存储是否配对（Cloudflare：Worker 绑定的 D1 与桶，预发 / 生产是否串了；自建：`MB_DATABASE_URL` / 数据目录与 `MB_STORAGE_DIR` 是否来自同一套部署）。确属大批量正常删除（一次删掉超过 20% 的 Browser）时，这些前缀已在删除时由 `waitUntil` 清理，兜底清扫被拦下的只是清理失败的残留，可在核对后手工清理。
4. 开关与告警都拦不住「孤儿比例不高」的情形（例如按前一天的备份恢复，只少了当天新建的几个 Browser）：这时靠 7 天最小年龄留出人工发现窗口——这些 Browser 只要还在被使用（有新的上传），前缀就不会满足年龄条件。

---

## 6. R2 对象数量与成本上限建议

仓库内没有 Cloudflare 单价/配额数据，本文**不臆造**具体额度。以下只给由代码推导的对象数量模型，配额阈值请以 Cloudflare 控制台/合同为准。

### 6.1 单 Browser 对象模型

| 对象 | 数量 | 依据 |
|------|------|------|
| `bundle.tar.gz` / `manifest.json` / `storage-state.json` / `sync/head.json` | 4 | 固定 |
| `sync/versions/*.json` | ≤150 | `MAX_VERSION_JSON_RETAINED = 150` |
| `snapshots/*.tar.gz` | `snapshot_max_count`（默认 20，最大 100） | `snapshot-settings.ts` |
| `sync/objects/{aa}/{bb}/{hash}` | 无硬上限；GC 只保留最近 150 个版本引用的对象 | `sync-gc.ts`；最坏估算 ≈ 150 × bundle 文件数 |
| `extensions/<sha>.zip` | 全局内容寻址，按唯一 sha 计；一个 Browser 可有多个登记 | 多 Browser 共享一份 |

因此单 Browser 的**稳定下界**约 4 + 20 个快照对象 + 150 个版本 JSON；上界主要由 bundle 文件数与同步频率决定，不能只看 Browser 数。

### 6.2 全局对象

| 前缀 | 对象数量上限 | 说明 |
|------|--------------|------|
| `backups/d1/` | 20/天 × 30 天 = 600 | 白名单内各表 + manifest；体积约等于白名单 D1 dump × 30 |
| `backups/logs/` | 12 | 每月 1 个 gz，保留 12 个月 |
| `client-logs/` | ≤5/天/用户 × 30 天 = 150/用户 | 单包 ≤20MB → 最坏 3GB/用户 |
| `extensions-staging/` | 取决于上传并发 | 24h 后清理 |
| `extensions/` | 唯一 sha 数 | GC 无引用且 >1h 后删；单次最多 500 个 |

### 6.3 建议

1. **先定快照策略**：`snapshot_max_count` 默认 20，最大 100；快照是单 Browser 最大的可控成本项，按业务保留需求设置，不要长期留 100。
2. **为 R2 增加容量/对象数观测**：按前缀统计对象数与字节数（`browsers/`、`snapshots/`、`extensions/`、`backups/`、`client-logs/`），并设置“占账号配额百分比”告警；具体配额从 Cloudflare 侧读取，不在代码里硬编码。
3. **Browser 删除后的 R2 清理**：已实现（见 §5.1）。删除不可恢复，快照一并删除；剩余风险是误删后无法找回，只能依赖桶级版本化或独立备份。
4. **扩展 GC 积压**：单次 500 个删除上限；若一次产生大量孤儿包，需要多次 Cron 收敛，建议监控 `extension_gc` 日志的 `finalDeleted/stagingDeleted`。
5. **D1 备份体积**：30 天全量 JSON 会随 `browsers`/`users`/配置增长；监控备份前缀总字节数，必要时改为压缩或差异备份（需 ADR）。
6. **手工备份隔离**：自动保留策略已只处理合法 ISO 前缀；手工备份仍建议放在 `backups/manual/` 等独立前缀，避免与自动备份混淆。

---

## 7. 复跑步骤（本地）

> 全部在隔离目录执行；不要对主 `apps/api/.wrangler` 或生产执行。以下命令在仓库根目录。

```bash
# 1. 准备证据目录与测试 key（不打印 key）
DRILL="$(pwd)/test-results/data-drill-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DRILL"
# 用受控脚本生成 key-a.txt/key-b.txt/drill-a.env/drill-b.env；测试后删除

# 2. 迁移隔离 D1
cd apps/api
CI=1 pnpm exec wrangler d1 migrations apply mb-browser-db --local --persist-to "$DRILL/persist"

# 3. 启动本地 API（key A；--env-file 会跳过 .dev.vars）
pnpm exec wrangler dev --port 8788 --persist-to "$DRILL/persist" \
  --env-file "$DRILL/drill-a.env" --show-interactive-dev-session=false

# 4. 登录并造测试数据（Admin 默认账号见 seed.ts；仅本地）
curl -s -X POST http://127.0.0.1:8788/api/auth/login \
  -H 'content-type: application/json' \
  --data '{"username":"admin","password":"IgNDM84KjGxrcWyT","audience":"admin","clientType":"admin"}'

# 5. 备份（admin JWT）
curl -s -X POST http://127.0.0.1:8788/api/admin/ops/d1-backup \
  -H "Authorization: Bearer <admin-jwt>"

# 6. 从本地 R2 取回 manifest 与表 JSON
pnpm exec wrangler r2 object get "mb-browsers/<prefix>/manifest.json" \
  --local --persist-to "$DRILL/persist" --file "$DRILL/backup-files/manifest.json"
# 对其余 19 个表文件重复（manifest.tables）

# 7. 迁移临时恢复库
CI=1 pnpm exec wrangler d1 migrations apply mb-browser-db --local --persist-to "$DRILL/restore-persist"

# 8. 恢复 + 行数/外键检查（回到仓库根目录执行脚本）
cd ../..
pnpm exec tsx scripts/data-drill.mjs restore \
  "$DRILL/backup-files" "$(find "$DRILL/restore-persist/v3/d1" -name '*.sqlite' ! -name 'metadata.sqlite' | head -1)" \
  "$DRILL/restore-report.json"

# 9. 密钥轮换验证（可选）
pnpm exec tsx scripts/data-drill.mjs crypto "$DRILL" "$DRILL/secrets-before.json"
pnpm exec tsx scripts/data-drill.mjs crypto "$DRILL" "$DRILL/secrets-after.json"

# 10. 停止 API；确认 8788 无监听、无 workerd 残留
```

辅助脚本：`scripts/data-drill.mjs`（`crypto` / `restore` / `counts`），仅用于演练，不参与生产构建。

---

## 8. 已解除阻塞与剩余风险

### 8.1 已解除

- **备份白名单**：已加入 `browser_extensions`、`proxy_profiles`、`browser_shares`、三张审计表、`sync_log`、`admin_messages`、`takeover_requests`；恢复后不再丢失这些数据。
- **恢复顺序**：新增 `D1_BACKUP_RESTORE_ORDER` 并写入 manifest；`proxy_profiles` 先于 `browsers`，恢复后无悬空。
- **可空引用**：恢复辅助脚本会把指向已删除用户的 `created_by_user_id`、`owner_user_id`、`granted_by_user_id` 等置 NULL，并报告 `nulledReferences`。
- **prune 误删**：`pruneD1Backups` 只删除合法 ISO 备份前缀；未知目录/手工备份保留（单测覆盖）。

### 8.2 剩余风险（不阻塞 D1 恢复，但需生产评审）

1. **R2 对象不在 D1 备份**：profile、storage-state、bundle、sync 对象、snapshots、扩展包、诊断包均依赖 R2 自身持久性。需在 Cloudflare 侧配置桶级保护/版本控制/生命周期（以实际可用能力为准），并单独演练 R2 恢复。
2. **Browser 删除不可恢复**：删除后立即异步清理 `browsers/{id}/` 前缀，Cookie/Profile/History 快照一并删除。误删无法靠「D1 备份 + 桶内残留对象」找回，需要恢复窗口时应开启桶级版本化或做独立备份。
3. **旧备份的密钥时代**：轮换 `CONFIG_ENCRYPTION_KEY` 后，旧备份里的 `enc:v1:` 密文只能由旧 key 解出。需保留旧 key 到备份过期，或恢复后重存 R2 凭证/代理密码。`proxy_profiles` 的 `PUT` 在换 key 后会失败，必须删除重建并重新绑定。
4. **恢复工具尚未产品化**：`scripts/data-drill.mjs` 是演练脚本，不是生产恢复入口。生产恢复应使用评审过的工具，并复用上述恢复顺序与孤儿清理规则；恢复前必须确认目标库为空/已迁移。
5. **`takeover_requests` 真实行**：表已纳入备份；演练时建议造真实接管请求以覆盖该恢复路径。
6. **监控**：D1 备份大小/失败、R2 前缀对象数/字节数、扩展 GC 积压、client-logs 用量仍需接入告警。
7. **单表查询上限**：已按 rowid 键集分页（每页 2000 行）逐页写分片，单次查询不再随表增长；分片恢复已用合成备份冒烟，但尚未在真实大表上演练。

### 8.3 建议顺序

1. 为 R2 配置桶级保护并单独做一次 R2 恢复演练。
2. ~~定义 Browser 删除后的 R2 保留期与清理审批流程~~：已由「删除即清理，不可恢复」取代；如需恢复窗口，评估桶级版本化。
3. 把恢复顺序/孤儿清理固化到生产恢复工具，并加集成测试。
4. 每季度重跑本 runbook 的 §3，确认白名单全部表的行数、`restoreOrder` 与外键检查仍为 0 mismatch / 0 悬空。