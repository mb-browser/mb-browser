# ADR-015：Squash 基线之后恢复增量 D1 migration

- **状态**：已接受
- **修订**：[ADR-012](./012-d1-schema-squash.md) §1（「升级须重置 D1」仅适用于 012 落地窗口）
- **修订**：`0001` 重新吸收 `0002`–`0008`（第二次 rebaseline，发布前无需兼容旧数据）；此后从 `0002_*.sql` 重新递增
- **被修订**：[ADR-025](./025-self-host-first-deployment.md) §3（新增 `migrations-pg/`，SQLite / PostgreSQL 迁移按编号成对提交）

## 背景

ADR-012 用单一 `0001_schema.sql` 结束早期破坏性演进。仓库随后已追加 `0002_seed_platform_tags.sql`、`0003_*`、`0004_*`。原规则仍写「只有 0001、生产只能重建」——与现状冲突，且阻塞一切生产 schema 变更。

## 决策

1. **`0001_schema.sql` 是当前基线**（fresh install 完整 schema）。第二次 rebaseline 后重新冻结：禁止改列、禁止改已发出去的 CREATE。
2. **从 `0002` 起重新递增**：上一轮的 `0002`–`0008` 已并入 `0001`，不再存在。
3. **此后只追加** `0002_*.sql`、`0003_*.sql`… Wrangler lexical order。
4. **本地**仍可用删除 `.wrangler/state/v3/d1` 做全量重放（开发便利）。
5. **生产禁止** delete/recreate D1 作为常规升级；只 `wrangler d1 migrations apply mb-browser-db --remote`。
6. 新环境：apply 0001…N 全序列，不必手工 DDL。

## 后果

- 生产可加表/加列而不丢数据。
- 012 的 squash 价值保留在 0001；不再声称「永远只有一个文件」。
