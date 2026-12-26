# ADR-007：Browser 配置（代理、地理定位、审计）

- **状态**：已接受
- **被修订**：[ADR-012](./012-d1-schema-squash.md) — 移除 legacy `proxy_config` 列

## 背景

mb-browser 通过 CloakBrowser `launchPersistentContext` 启动 Browser。早期 D1 曾用扁平字符串存代理；现改为结构化列 + 加密密码，并支持 geo 模板、审计与共享 Browser 池。

- 代理凭据曾以单一明文字符串存储（已改为结构化 + 加密，见 §2）。
- 时区/locale/地理定位与代理出口 IP 未对齐配置。
- 仅 `admin` JWT 会话可更新 browser 元数据；桌面端 `user` 角色无法编辑浏览器设置。
- 配置变更没有审计追踪。

CloakBrowser 支持结构化的 `proxy`、`timezone`、`locale`、`geoip`、`viewport` 和 `humanize`（参见上游 README）。我们需要一套一流的 **browser config** 模型、加密的代理密钥、可配置的 IP 查询模板，以及按用户可见的审计能力。

## 决策

### 1. 共享 browser 池

所有已认证用户（`admin` 和 `user`）共享同一 browser 列表。读取或 browser-config 写入**不设按用户 browser 所有权门禁**。

browser 行上可选的 `created_by_user_id` 仅用于统计，不用于授权。

### 2. 代理密码加密（D1 中加密存储）

- 使用现有 `encryptSecret` / `decryptSecret` 及 Worker `CONFIG_ENCRYPTION_KEY`（与 R2 凭据相同）在 D1 中存储 `proxy_password_enc`。
- `proxy_server`、`proxy_username`、`proxy_bypass` 作为独立非密钥列存储。
- API 永不返回解密后的密码；GET 仅暴露 `hasProxyPassword: boolean`。
- 结构化代理字段（`proxy_server` 等）为 D1 **唯一**代理存储（[ADR-012](./012-d1-schema-squash.md) 已删除 `proxy_config` 列）。

### 3. 地理定位模式

每个 browser 具有 `geo_mode`：

| 值 | 行为 |
|-------|----------|
| `auto_lookup` | **默认。** 启动前，客户端**通过 browser 代理**拉取 lookup URL，经 `field_map` 解析 JSON，推导 `timezone` / `locale`。 |
| `manual` | 直接使用 browser 的 `timezone` 和 `locale`。 |
| `cloakbrowser_geoip` | 向 CloakBrowser 传入 `geoip: true`（桌面端可选 `mmdb-lib`）。 |

IP 查询**必须在客户端**（Desktop/CLI）执行，而非 Worker，以便解析出的 IP 与代理出口一致。

### 4. 地理定位查询模板

D1 中的全局模板（`geo_lookup_templates`）：

- `url`、`method`、`headers_json`
- `field_map_json` — JSON 响应中的点路径键（例如 `"timezone": "timezone"`）
- `locale_map_json` — ISO 国家代码 → BCP 47 locale（例如 `"US": "en-US"`）

Browser 引用 `geo_lookup_template_id`；NULL 时使用 `is_default = 1` 的行。

种子模板：**ipinfo.io**（`https://ipinfo.io/json`）。

### 5. API 表面（分阶段）

| 路由 | admin | user |
|-------|-------|------|
| `GET/PUT /api/browsers/:id/browser-config` | ✅ | ✅ |
| `GET /api/browsers/:id/config-audit` | 全部行 | **仅自己的行**（`user_id = JWT sub`） |
| `GET/PUT /api/admin/geo-lookup-templates` | ✅ | ❌ |
| Browser CF binding / delete | ✅ | ❌（不变） |

审计行：`user_id`、`username`、`changed_fields`、脱敏的 `before_json` / `after_json`、`client`、可选 `instance_id`。**永不**在审计中存储代理密码或 token。

### 6. 启动流水线

```text
BrowserController.launchBrowser
  → resolveLaunchConfig (core): decrypt proxy, resolve geo by mode
  → cloak-browser-launcher: launchPersistentContext(options)
```

配置变更在 Stop 后的**下一次 Start** 生效（每次 PUT 递增 `config_version`）。

### 7. 分层

- D1 schema、加密、审计写入 → `apps/api`
- 经代理的 geo 拉取、启动配置组装 → `packages/core`
- CloakBrowser 调用 → `apps/desktop/cloak-browser-launcher.ts`
- UI → Desktop（用户主编辑器）+ Admin（模板 + 完整审计）

## 后果

### 正面

- 与 CloakBrowser 能力对齐，无需 fork 上游。
- 复用 ADR-004 中已验证的 AES-GCM 路径。
- 共享池符合小团队用法；审计保留按用户的问责。
- 可配置 lookup 模板支持多种 IP API 提供商，无需改代码。

### 负面

- 客户端 geo 查询增加 Start 延迟，且 core 需支持代理感知的 HTTP。
- 共享池意味着任何用户可修改他人 browser 的代理（靠审计缓解，非 ACL）。
- 轮换 `CONFIG_ENCRYPTION_KEY` 需重新加密代理密码（与 R2 凭据相同）。

## 已考虑的替代方案

- **D1 明文代理** — 已拒绝（决定加密）。
- **按用户 browser 隔离** — 已拒绝；改为共享池 + 审计。
- **Worker 侧 IP 查询** — 已拒绝；无法反映代理出口 IP。
- **独立 PROXY_ENCRYPTION_KEY** — 已拒绝；复用 `CONFIG_ENCRYPTION_KEY` 以限制密钥扩散。

## 实施状态

| 阶段 | 范围 | 状态 |
|------|------|------|
| 1 | D1 schema（现含于 `0001_schema.sql`，[ADR-012](./012-d1-schema-squash.md)） | ✅ |
| 2 | API browser-config CRUD + audit | ✅ |
| 3 | Core GeoResolver | ✅ |
| 4 | Launcher + resolveLaunchConfig | ✅ |
| 5 | Desktop UI + IPC | ✅ |
| 6 | Admin UI + template CRUD | ✅ |
| 7 | CLI + E2E | ✅ |
