# ADR-009：Browser 分组

- **状态**：已接受
- **依赖 schema**：[ADR-012](./012-d1-schema-squash.md)（`browser_groups`、`browsers.group_id` 已入库）

## 背景

ADR-008 引入**标签**与**备注**，支持多维筛选与运营上下文。随着 Browser 数量增长，仅靠标签难以表达稳定的**业务归属**（例如「客户 A 项目」「测试环境批次」）：

- 标签适合交叉分类；不适合作为唯一的「列表分区」心智模型。
- 运营人员需要按**组**浏览、折叠、批量感知一批 Browser，且每组有固定的**组名**与**组描述**。

产品说明见 [product.md](../product.md)。本 ADR 在标签之外增加**浏览器分组**，与标签并存、职责分离。

## 决策

### 1. 术语

| 概念 | 说明 |
|------|------|
| **浏览器分组** | 运营容器；含组名、组描述；用于列表分区与批量浏览 |
| **标签** | 多维分类（ADR-008）；一个 Browser 可有多个标签 |
| **Browser** | D1 `browsers` 一行 |

### 2. 数据模型

**分组表**（Admin CRUD）：

```text
browser_groups
  id              TEXT PRIMARY KEY
  name            TEXT NOT NULL UNIQUE
  description     TEXT NULL
  sort_order      INTEGER NOT NULL DEFAULT 0
  created_at      TEXT NOT NULL
  updated_at      TEXT NOT NULL
```

**Browser 归属**（可选、至多一组）：

```text
browsers.group_id  TEXT NULL REFERENCES browser_groups(id) ON DELETE SET NULL
```

- 一个 Browser **最多归属一个组**；`group_id` 为 NULL 表示「未分组」。
- 需要多容器归属时，使用**标签**，不扩展为多组联结表（v1）。

### 3. 与标签的关系

| 维度 | 分组 | 标签 |
|------|------|------|
| 基数 | 0 或 1 组 / Browser | 0..N 标签 / Browser |
| 维护 | Admin CRUD 组；用户分配 Browser 到组 | Admin CRUD 词表；用户多选标签 |
| 用途 | 列表分区、批次浏览、组级描述 | 搜索、筛选、交叉分类 |

### 4. API 表面

| 路由 | admin | user |
|------|-------|------|
| `GET/POST/PUT/DELETE /api/admin/browser-groups` | ✅ | ❌ |
| `GET /api/browser-groups` | ✅ | ✅ |
| `GET /api/browsers`（列表） | ✅ | ✅ — 含 `groupId`、`groupName`（或嵌套 `group` 摘要） |
| `PUT /api/browsers/:id/metadata` 扩展 | ✅ | ✅ — 可选 `groupId: string \| null` |

分组 CRUD body（Admin）：

```typescript
{
  name: string
  description?: string | null
  sortOrder?: number
}
```

Metadata PUT 扩展（与 ADR-008 并存）：

```typescript
{
  notes?: string | null
  tagIds?: string[]
  groupId?: string | null   // null = 移出分组
  client?: 'desktop' | 'admin' | 'cli'
}
```

审计：复用或扩展 `browser_metadata_audit`，记录 `group_id` / 组名变更。

### 5. UI

| 端 | 行为 |
|----|------|
| **Admin** | 分组 CRUD 页；Browsers 列表按组筛选/展示 |
| **Desktop** | Browser 列表按组分区或筛选；编辑元数据时选择分组 |
| **CLI** | `browser-groups list`；`browsers metadata set` 支持 `groupId` |

### 6. core 与分层

- 分组 CRUD 与分配逻辑放在 **`@mb-browser/core`**（`ApiClient` + 类型在 `shared`）。
- Admin / Desktop / CLI 仅调用 core；不重复校验规则。

### 7. 不变的部分

- 分组**不影响** R2 路径、同步策略或 CloakBrowser 启动（纯 D1 元数据）。
- 不引入按组的权限隔离（与 ADR-007/008 相同：**共享 Browser 池**）。

## 后果

### 正面

- 列表可按业务批次组织，降低大量 Browser 下的认知负担。
- 组描述承载批次级上下文，减少重复 notes。
- 与标签正交：分组 + 标签可同时使用。

### 负面

- 多一张表 + `browsers.group_id`（[ADR-012](./012-d1-schema-squash.md) 已创建）；列表 API 需 join 或 denormalize 组名。
- 「仅允许一组」可能在少数场景下不够用（需用标签补偿）。

## 曾考虑的替代方案

| 方案 | 结论 |
|------|------|
| **仅标签、不做分组** | 拒绝 — 标签无法替代「单一主容器 + 组描述」的分区体验 |
| **多组联结表**（M:N） | 拒绝（v1）— 复杂度高；交叉归属用标签 |
| **嵌套分组**（树形） | 拒绝（v1）— 可后续 ADR 扩展 |
| **自由文本 `group_name` 列在 browsers** | 拒绝 — 无法统一重命名、排序与组级描述 |
| **分组驱动 R2 prefix** | 拒绝 — 存储路由已由 ADR-008 固定为单一 master R2 |

## 参考

- [product.md](../product.md) — 产品定位与路线图
- [ADR-008](./008-browser-metadata-single-r2.md) — 标签与 notes
