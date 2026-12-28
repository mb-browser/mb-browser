# ADR-008：Browser 元数据（备注/标签）+ 单一 master R2

- **状态**：已接受
- **被修订**：[ADR-011](./011-browser-terminology-isomorphism.md) 废止旧版术语双轨；[ADR-012](./012-d1-schema-squash.md) 删除 `cloudflare_account_id` 列；[ADR-025](./025-self-host-first-deployment.md) 把「单一 master R2」改为「默认存储目标」（`storage_targets.is_default`，存储不限 R2）

## 背景

mb-browser 曾在 Admin 暴露 **Browser ↔ Cloudflare account** 绑定（`Bind CF`），继承自 ADR-004 多 bucket 路由。实际部署中所有 Browser 使用**单一 master R2** 即可满足需求。运营上下文（用途、归属、CF 提示等）应放在**人类可读元数据**（notes、标签），而非 per-browser 存储路由。

用户以 **Browser**（持久 CloakBrowser 环境）思考，而非 D1 `instances`（运行遥测）或 Cloudflare 账号 ID。

## 决策

### 1. 术语

全栈统一 **Browser** / `browser`（[ADR-011](./011-browser-terminology-isomorphism.md)）。`instances` 仍为内部运行态表；`cloudflare_accounts` 为平台 R2 配置，不与 Browser 关联。

### 2. Cloudflare 存储

- 所有 sync/upload/download 仅使用 **`getDefaultCloudflareAccount()`**。
- ~~`browsers.cloudflare_account_id`~~ — **已删除**（[ADR-012](./012-d1-schema-squash.md)）；历史上曾弃用并置 NULL。
- Admin **Cloudflare** 页保留用于**平台**凭据；Browsers UI **无 Bind CF**。
- 可选 CF 提示放在 **`notes`**，而非外键。

### 3. Browser 元数据

| 存储 | 说明 |
|------|------|
| `browsers.notes` | 自由文本；所有已认证用户可编辑（共享池） |
| `browser_tag_definitions` + `browser_tag_assignments` | Admin 维护词表；用户多选标签 |

### 4. API 表面

| 路由 | admin | user |
|------|-------|------|
| `GET/POST/PUT/DELETE /api/admin/browser-tags` | ✅ | ❌ |
| `GET /api/browser-tags` | ✅ | ✅（active） |
| `GET/PUT /api/browsers/:id/metadata` | ✅ | ✅ |

Metadata PUT body：

```typescript
{
  notes?: string | null
  tagIds?: string[]   // full replace
  client?: 'desktop' | 'admin' | 'cli'
}
```

分组字段见 [ADR-009](./009-browser-groups.md)。审计：`browser_metadata_audit`。

### 5. 不变

- R2 路径：`browsers/{browserId}/…`
- Sync、browser-config（ADR-007）、`instances` heartbeat

## 后果

### 正面

- 单一云 bucket + 标签/备注，心智模型简单。
- Admin 控制分类法。

### 负面

- per-browser 多 bucket 路由退役（除非未来新 ADR）。

## 曾考虑的替代方案

- **自由格式标签** — 拒绝；Admin 固定词表。
- **保留 Bind CF** — 拒绝；改用 notes。
- **全栈 rename profile→browser** — 已由 ADR-011 完成。

## 实施状态

| 阶段 | 状态 |
|------|------|
| 8a Migration + metadata/tag API | ✅ |
| 8b Desktop + Admin UI；移除 Bind CF | ✅ |
| 8c CLI + audit | ✅ |

## 参考

- [ADR-004](./004-master-cf-direct-r2.md) · [ADR-011](./011-browser-terminology-isomorphism.md) · [ADR-012](./012-d1-schema-squash.md)
