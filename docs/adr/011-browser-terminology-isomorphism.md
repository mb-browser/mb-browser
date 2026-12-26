# ADR-011：Browser 术语全同构（代码 / API / 存储）

- **状态**：已接受
- **废止**：ADR-008 §1「内部仍用 profile」的例外

## 背景

ADR-008 仅将**面向用户**文案改为 Browser，内部仍保留 `profile`（路由 `/api/profiles`、D1 `profiles`、R2 `profiles/` 等）。产品与工程已统一以 **Browser** 为唯一概念；双轨命名增加认知成本。

## 决策

全栈使用 **browser / Browser** 作为唯一稳定名称，**不保留** profile 别名、兼容路由或双读。

| 层 | 旧 | 新 |
|----|----|-----|
| HTTP | `/api/profiles`、`/api/profile-tags` | `/api/browsers`、`/api/browser-tags` |
| Admin HTTP | `/api/admin/profile-tags` | `/api/admin/browser-tags` |
| D1 表 | `profiles`、`profile_*` | `browsers`、`browser_*` |
| D1 列 | `profile_id` | `browser_id` |
| R2 对象前缀 | `profiles/{id}/` | `browsers/{id}/` |
| CF 账号默认 prefix | `profiles/` | `browsers/` |
| R2 桶名 | `mb-browser-profiles` | `mb-browsers` |
| Worker binding | `PROFILES_BUCKET` | `BROWSERS_BUCKET` |
| 共享类型 | `Profile*`、`profileId` | `Browser*`、`browserId` |
| Core 模块 | `packages/core/src/profile/` | `packages/core/src/browser/` |
| CLI 子命令 | `profiles` | `browsers` |
| UI 组件文件 | `Profile*Panel.vue` 等 | `Browser*Panel.vue` 等 |

### 不变

- **`instances`** 表名与概念：仍表示运行中/已停止的客户端进程与 heartbeat（ADR-008）。
- **CloakBrowser** 产品名、`userDataDir` 等 Chromium 术语。
- **历史 migration** 已合并为单一 `0001_schema.sql`（[ADR-012](./012-d1-schema-squash.md)）；fresh install 直接使用 `browsers` / `browser_*`。

### 破坏性变更

- **不提供**旧 `/api/profiles` 路由、旧 CLI `profiles` 子命令或 `Profile*` 类型别名；客户端与 API 必须同版本升级。
- 已部署 R2：需把旧 key 前缀复制或重写为 `browsers/`；新部署可直接使用 `browsers/`。
- Cloudflare 控制台需创建或重命名 bucket 为 `mb-browsers`（或更新 `cloudflare_accounts.r2_bucket` 与 wrangler 配置）。

## 后果

- 文档、技能、E2E、OpenAPI 描述与代码一致。
- ADR-006/007/008/009/010 正文已按 ADR-011 修订；实现层不再保留 profile 命名。
- D1 已合并为 `0001_schema.sql`（[ADR-012](./012-d1-schema-squash.md)）。
- 新功能（Browser groups ADR-009、History ADR-010）直接在 `browsers` / `browser_*` 上实现。

## 参考

- [012-d1-schema-squash.md](./012-d1-schema-squash.md) — D1 单一 schema
