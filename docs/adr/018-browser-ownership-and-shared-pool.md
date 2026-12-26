# ADR-018：Browser 归属、共享与共享池

- **状态**：已接受
- **决策要点**：
  - 普通用户不可删除共享池 Browser；改为通过留言通道通知 Admin（请求/收件箱形态）。
  - 共享池对任何用户可见可用，但不可管理；分配仅 Admin。
  - Owner 可主动转交，也可按「完整登录账号」分享给其他用户。
  - 共享池写权限采用本文建议：Admin 独占管理。
  - 实时通道：当前无 WebSocket / Durable Object 基础设施，留言采用「持久化收件箱 + 轮询/刷新」；WS 如需要另立 ADR，不在本决策范围内。

> 本 ADR 只定义「谁拥有、谁可见、谁能用、谁能管」；不改变同步锁、接管握手与 History 仅 Admin（[ADR-010](./010-browser-history-admin-only.md)）的既有语义。
>
> 注：接管曾尝试加入 owner 校验后撤销。本 ADR 不是回滚该决策，而是引入**显式归属模型**后重新定义接管边界：接管仍按「锁持有者决定」执行，归属只决定**谁能看到并发起**。

## 背景

当前 Browser 是一个**全局无归属的共享池**：

- `browsers` 表虽有 `created_by_user_id`，但 `POST /api/browsers` 并未写入（`apps/api/src/routes/browsers.ts`），且该列不参与任何访问控制。
- `GET /api/browsers` 返回全量，无 actor 过滤（`apps/api/src/lib/browser-list.ts`）。
- 按 id 的读写端点（metadata / config / credentials / data / sync / clone / takeover / delete）没有归属校验；`DELETE /api/browsers/:id` 任何已登录用户都可删除任意 Browser。
- Admin 与普通用户的差异只在**管理面权限**，不在**可见范围**。

多用户协作下这无法回答「这个 Browser 是谁的、能不能动」。产品需要：

1. Browser 可归属到某个用户，并可转交；
2. Owner 可把 Browser 分享给其他用户（按完整登录账号）；
3. Admin 维护共享池，负责分配 / 收回；
4. 普通用户只看到「自己的 + 分享给我的 + 共享池」，不能越权操作。

**术语澄清**：归属对象是 **Browser**（D1 行、配置资产），不是 **Instance**（某台设备上的一次运行，`instances.browser_id + machine_id`）。Instance 是运行时记录，不参与归属。

## 决策

### 1. 三种访问面

| 面 | 判定 | 可见 | 可用（启动/同步） | 可管理（改配置/删除/分配） |
|----|------|------|------------------|---------------------------|
| **私有** | `owner_user_id = 某用户` | owner + 被分享者 + Admin | owner、被分享者 | owner + Admin |
| **共享池** | `owner_user_id IS NULL` | 所有 active 用户 | 所有 active 用户 | 仅 Admin |
| **分享** | `browser_shares` 有行 | 被分享者 | 被分享者 | 仅 owner + Admin |

**访问角色优先级**：`admin > owner > shared > pool > none`。一个用户对同一 Browser 只取最高角色。

### 2. 数据模型

新 migration `0004_browser_ownership.sql`（`0002`/`0003` 已分别被 takeover 占用）：

```sql
ALTER TABLE browsers ADD COLUMN owner_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX idx_browsers_owner_user_id ON browsers(owner_user_id);

-- 分享：owner 授权其他用户「使用」，不含管理权
CREATE TABLE browser_shares (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (browser_id, user_id)
);
CREATE INDEX idx_browser_shares_user_id ON browser_shares(user_id);

-- 归属/分享/生命周期审计（0005 起快照化，Browser 删除后仍保留）
CREATE TABLE browser_access_audit (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,              -- create / delete / clone / assign / revoke / transfer / share / unshare / owner_user_deleted
  actor_user_id TEXT NOT NULL,
  actor_username TEXT NOT NULL DEFAULT '',
  from_user_id TEXT NULL,
  from_username TEXT NULL,
  to_user_id TEXT NULL,
  to_username TEXT NULL,
  details_json TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_browser_access_audit_browser ON browser_access_audit(browser_id, created_at);
CREATE INDEX idx_browser_access_audit_created ON browser_access_audit(created_at);

-- 给 Admin 的留言（「请求/留言」交互形态）
CREATE TABLE admin_messages (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL,        -- 快照，Browser 被删后仍可读
  from_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  from_username TEXT NOT NULL,       -- 快照
  kind TEXT NOT NULL DEFAULT 'other',-- delete / edit / assign / other
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open / read / resolved
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT,
  read_by_user_id TEXT NULL,
  resolved_at TEXT,
  resolved_by_user_id TEXT NULL
);
CREATE INDEX idx_admin_messages_status ON admin_messages(status, created_at);
```

- 归属审计覆盖**创建 / 删除 / 克隆 / 分配 / 收回 / 转交 / 分享 / 取消分享 / 用户删除回池**；`browser_name`、`actor_username`、`from/to_username` 为快照，Browser 或用户删除后仍可读。
- `browser_access_audit` 不再随 Browser 删除级联清理；`GET /api/admin/audit` 与 Admin「操作日志」页提供全局查询，`GET /api/browsers/:id/access-audit` 提供单 Browser 视图（owner / Admin）。

- 存量行 `owner_user_id` 为 NULL → 全部落入共享池；升级后**可见性不变**，但共享池的写操作收紧为 Admin（见「后果」）。
- `created_by_user_id` 保留为**审计**，不参与访问控制；创建者 ≠ 拥有者。
- 用户被删除：先清空其私有 Browser 的 `browser_shares`，再删除用户；Browser 由 `ON DELETE SET NULL` 归还共享池，分享行级联删除，留言保留快照。避免回池后残留分享、日后重新分配时意外授权。
- 分配 / 转交 / 分享不改变 `group_id`、标签、`r2_prefix`、同步链、snapshots。

### 3. 权限矩阵（服务端强制）

| 操作 | Owner | 被分享者 | 其他用户（pool） | 其他用户（私有） | Admin |
|------|-------|----------|------------------|------------------|-------|
| 列表 / 详情 | ✅ | ✅ | ✅（共享池） | ❌ 404 | ✅ 全量 |
| 启动 / 停止 / 同步 / 接管 | ✅ | ✅ | ✅ | ❌ | ✅ |
| 读取配置 / launch-secrets | ✅ | ✅ | ✅ | ❌ | ✅ |
| 改 metadata / config / credentials | ✅ | ❌ 403 | ❌ 403 | ❌ 404 | ✅ |
| 删除 | ✅ | ❌ 403 | ❌ 403（可留言） | ❌ 404 | ✅ |
| 分享 / 取消分享 | ✅ | ❌ | ❌ | ❌ | ✅ |
| 转交 owner | ✅ | ❌ | ❌ | ❌ | ✅ |
| Admin 分配 / 收回 | — | — | — | — | ✅ |
| 克隆 | ✅ | ❌ 403 | ❌ 403 | ❌ 404 | ✅ |
| History / snapshots 管理 | ❌（ADR-010） | ❌ | ❌ | ❌ | ✅ |
| 给 Admin 留言 | ✅ | ✅ | ✅ | ❌ | — |

**「不能操作」的落地**：共享池与「分享给我」的 Browser 都是**只读使用**：

- 可启动、停止、同步、发起接管（数据会写回同一 Browser，这是共享的本意）；
- 不可改配置 / 元数据 / 凭证，不可删除、不可再分享/转交、不可克隆；
- 需要变更时，走「给 Admin 留言」通道（共享池）或请 owner 操作（分享）。

**字段级可见性（v1 不做细分）**：有 `use` 权限即可看到 Browser 的 `name / group / tags / notes`，并可调用 `launch-secrets` 取得解密后的代理密码——这是「能启动」的必要条件，等同于共享登录态。敏感备注不要写入共享池 Browser；若后续需要字段级隐藏，另立决策。

**同步写权限同样随 `use` 授予**：共享池/分享用户可调用 sync push、raw bundle/storage-state 写入，包括 `?force=1` 覆盖；这是「能同步」的必然结果。沿用已有的 `conflict_overwrite` 审计；若需要「只读同步」，另立决策。

### 4. 访问判定

- 所有按 id 的 Browser 子路由统一调用 `resolveBrowserAccess(db, actor, browserId)`（API 侧 helper，不在各 route 复制）。
- 返回 `none` → **404**（不泄露存在性）；角色存在但缺少该操作权限 → **403**。
- 列表过滤在 SQL 完成，不做客户端过滤：

```sql
WHERE b.owner_user_id = :me
   OR b.owner_user_id IS NULL
   OR EXISTS (SELECT 1 FROM browser_shares s WHERE s.browser_id = b.id AND s.user_id = :me)
```

Admin 不加条件。批量操作逐 id 走同一 helper：不可见 id 返回 404，不影响其余 id。

**守卫覆盖范围（P1 必须逐条）**：

- `GET/PUT/DELETE /api/browsers/:id`
- metadata（GET/PUT）、browser-config（GET/PUT）、launch-secrets、config-audit
- storage-state / manifest / bundle（GET/PUT/POST）
- sync status / head / versions / objects / push / fail
- lock 查询与 acquire、takeover 全部端点、clone、batch
- `instances` 的 heartbeat / list / get

**例外**：`lock/release` 允许持有者实例凭 `instanceId` 无条件释放（归属变更后仍需清理，否则锁悬挂至 TTL）。
> 修订：锁绑定 JWT 用户后，这个例外仍成立，但释放者必须是同一用户（旧的未绑定行只校验实例）。归属检查不变；锁身份与 stale 判定见 [incremental-sync.md](../incremental-sync.md)。

**批量动作授权**：`tag_add` / `tag_remove` / `group_set` 需要 `manage`（共享池仅 Admin）；启停类需要 `use`；Admin 批量删除 / 克隆维持 Admin 专属。

- `GET /api/browsers` 响应为每个 actor 计算并返回：
  - `ownerUserId`、`ownerUsername`
  - `isPool`（`owner_user_id IS NULL`）
  - `accessRole`：`admin | owner | shared | pool`
  - `capabilities`：`{ use, manage, share, delete, clone }`（`share` 含转交；服务端权威，UI 不重复硬编码策略）

### 5. 分配 / 转交 / 分享

**目标用户解析**：一律要求**完整登录账号（username）**，trim 后精确匹配，区分大小写；不接受昵称、邮箱、模糊搜索。目标必须存在且 `status='active'`，否则 `400 user_not_found`。

| 动作 | 发起者 | 输入 | 语义 |
|------|--------|------|------|
| **Admin 分配 / 收回** | Admin | `ownerUserId: string \| null` | 设为 owner，或收回归池 |
| **转交** | Owner（或 Admin） | `username` | owner 变为目标用户，原 owner 立即失去隐式权限 |
| **分享** | Owner（或 Admin） | `username` | 目标获得「使用」权；不改变 owner |
| **取消分享** | Owner（或 Admin） | `userId` | 删除分享行 |

规则：

- 不可转交/分享给**自己**、**Admin**、**共享池 Browser**（无 owner；池由 Admin 分配）。
- 重复分享幂等；转交时删除目标用户原有的 share 行（已成为 owner，冗余）。
- **转交保留现有分享**：分享是 Browser 级授权，新 owner 可在分享列表中看到并撤销。
- **Admin 收回归池时清空分享**：回池后全用户可见，分享行已无意义。
- **运行中保护**：转交、收回归池、删除在存在**活跃锁**（未过期）时返回 `409 browser_in_use`，要求先停止实例，或由 Admin 先 `force-release`。避免旧 owner 的 stop-upload 在权限变更后 404，导致本地变更无法上传。
- 分享不改变 owner，可随时进行，不受运行状态限制。
- 归属变更后，旧 owner 的后续请求返回 404；`lock/release` 作为清理例外仍允许持有者实例释放。
- 所有动作写 `browser_access_audit`，记录 actor / from / to 与时间。

### 6. 共享池与给 Admin 留言

共享池 = `owner_user_id IS NULL`。Admin 可把它分配给用户（离开池），也可把私有 Browser 收回归池。

普通用户对共享池（以及任何自己无管理权的 Browser）的变更诉求，走**留言**：

- **传输方式**：轮询 / 刷新（Admin 端列表加载 + 定时刷新，建议 30–60s），**不引入 WebSocket**。依据：当前仓库与 `wrangler.jsonc` 没有任何 WS / Durable Object 基础设施（仅有 D1、R2、cron）；此规模下轮询足够，WS 是过度设计。即便引入 WS，离线留言仍需落表——WS 只能替代「送达」，不能替代「存储」。
- 若产品确认要实时通道，另立 ADR（Durable Object Hub + 客户端重连/心跳 + 接管/消息/在线状态统一迁移）；本表的留言模型可原样复用，届时只替换通知传输。
- **不复用 `takeover_requests`**：接管是实例间 60s 握手，留言是用户→Admin 的异步事项，语义与生命周期不同。
- `kind`：`delete`（申请删除）、`edit`（申请改配置/元数据）、`assign`（申请分配给自己）、`other`。
- `body` 必填（1–2000 字符）；对浏览器有 `use` 权限的用户可留言。
- Admin 可标记 `read` / `resolved`；不自动执行（Admin 人工处理）。
- **Admin 回复**：Admin 可对留言写入回复；回复后线程状态置 `resolved`，并清空用户已读时间，使回复重新计入未读。
- **用户收件箱**：Desktop 顶栏提供收件箱入口；列出自己提交的留言线程与 Admin 回复，未读回复显示徽标 + `新回复` 标记。打开收件箱后调用 `read-all` 清除未读；轮询间隔 30s，不引入 WebSocket。
- **系统通知**：登录后主进程 `inbox-watcher` 每 30s 拉未读回复；新回复弹 Electron 系统通知（与接管通知共用 `system-notifications.ts`），并通过 `inbox:unread` 更新顶栏徽标；点击通知聚焦窗口并打开收件箱。E2E 下禁用 watcher。
- **后台运行**：关闭控制面板会先停止并同步所有 Browser，然后留在托盘（不退出）继续接收消息；显式「退出」才结束进程。设置「开机启动」后登录系统即后台启动（Windows `--background`、macOS `openAsHidden`），保证不打开面板也能收到系统通知。
- 限流：复用现有 rate-limit 机制（建议 10 条/小时/用户）。
- `browser_name` / `from_username` 为快照，Browser 或用户被删除后留言仍可读。

### 7. API 表面

| 端点 | 变化 |
|------|------|
| `GET /api/browsers` | actor 过滤；`scope=mine\|shared\|pool\|all`（`all` 仅 Admin）；新增归属/能力字段 |
| `GET /api/browsers/:id` | 归属守卫（404） |
| `PUT /api/browsers/:id` | 需要 `manage`（name / UA / fingerprintSeed） |
| `POST /api/browsers` | 普通用户创建 → owner = 自己；Admin 创建默认入池，可传 `ownerUserId` |
| `DELETE /api/browsers/:id` | owner / Admin；共享池仅 Admin；活跃锁时 409 |
| `PUT /api/admin/browsers/:id/owner` | **新增**；`{ ownerUserId: string \| null }` |
| `POST /api/browsers/:id/transfer` | **新增**；`{ username: string }`；owner / Admin |
| `GET /api/browsers/:id/shares` | **新增**；owner / Admin |
| `POST /api/browsers/:id/shares` | **新增**；`{ username: string }`；owner / Admin |
| `DELETE /api/browsers/:id/shares/:userId` | **新增**；owner / Admin |
| `POST /api/browsers/:id/messages` | **新增**；`{ kind, body }`；有 use 权限即可 |
| `GET /api/me/inbox` | **新增**；当前用户收件箱（自己提交的线程 + Admin 回复 + `unread`） |
| `GET /api/me/inbox/unread-count` | **新增**；未读回复数（Desktop 30s 轮询） |
| `POST /api/me/inbox/read-all` | **新增**；打开收件箱后标记所有未读回复已读 |
| `POST /api/admin/messages/:id/reply` | **新增**；Admin 回复留言（`{ body }`；写回复并置 resolved） |
| `GET /api/browsers/:id/access-audit` | **新增**；单 Browser 归属操作日志（owner / Admin） |
| `GET /api/admin/audit` | **新增**；全局操作日志（归属 + 元数据 + 配置 + 同步 / 锁 / 接管），含已删除 Browser 快照（仅 Admin；`source=access\|metadata\|config\|sync\|all`） |
| `GET /api/admin/messages` | **新增**；Admin 收件箱（`status` 过滤） |
| `PUT /api/admin/messages/:id` | **新增**；`{ status: 'read' \| 'resolved' }` |
| metadata / config / credentials / data / sync / takeover / batch | 统一接入归属守卫；写操作按 §3；batch 按动作判定 `use` / `manage` |
| `/api/instances`、`/api/sync/lock/*` | heartbeat / list / get / lock 查询与 acquire 接守卫；非 Admin 列表按可见 Browser 过滤；`lock/release` 持有者例外 |
| clone（user） | 仅 owner 可克隆自己的；共享池 / 分享所得不可克隆 |
| clone（admin） | 可克隆任意；新 Browser 默认继承源 owner，可显式指定 `ownerUserId` |

查询参数：

```typescript
{
  scope?: 'mine' | 'shared' | 'pool' | 'all'
  // groupId / tagId / ungrouped 保持既有语义
}
```

`scope` 语义：`mine` = 我是 owner；`shared` = 别人分享给我；`pool` = 共享池；`all` = Admin 全量。普通用户默认 `mine + shared + pool`，Admin 默认 `all`。

错误约定：

| 场景 | 状态码 | code |
|------|--------|------|
| 不存在 / 无权看到 | 404 | `browser_not_found` |
| 可见但无该操作权限 | 403 | `forbidden` |
| 目标账号不存在或已停用 | 400 | `user_not_found` |
| 转交/分享给自己或 Admin | 400 | `invalid_target` |
| 对共享池做 owner 动作 | 409 | `pool_managed_by_admin` |
| 活跃锁期间转交 / 收回 / 删除 | 409 | `browser_in_use` |
| 留言正文非法 | 400 | `invalid_body` |
| 留言限流 | 429 | `rate_limited` |

### 8. 各端表现

| 端 | 变化 |
|----|------|
| **Desktop** | 列表展示「我的 / 分享给我 / 共享池」徽标与筛选；owner 行内提供「分享」「转交」（输入完整登录账号）；分享所得与共享池隐藏编辑/删除/克隆，仅保留启动与「给管理员留言」；配置页按 `capabilities` 只读；顶栏收件箱入口 + 未读徽标 + 系统通知；接管决策出现时展开分组 / 清除隐藏筛选 / 滚动并脉冲高亮目标行，决策条 sticky + 「定位目标」；关闭面板后留在托盘，支持开机后台启动 |
| **CLI** | `browsers list --scope`；`browsers share <id> <username>`；`browsers unshare <id> <userId>`；`browsers shares <id>`；`browsers transfer <id> <username>`；`browsers message <id> --kind --body` |
| **Admin** | Browser 表新增「所有者」列、分配/收回对话框（含最近操作）；留言收件箱（回复 / 标记已读 / 已解决，列表加载 + 30–60s 刷新）；`/mbbrowser/audit` 全局操作日志 |
| **core** | `ApiClient` 透传 `scope`，新增 transfer/share/messages 方法；类型放 `@mb-browser/shared`；权限判定只在服务端，客户端不推断 |

### 9. 与现有机制的关系

- **同步锁 / 接管**：与归属正交。同一 Browser 仍是单写者；共享池/分享用户都可发起接管，决定权仍在锁持有者；强夺仍仅 Admin force-release。
- **History**：仍仅 Admin（ADR-010 不变）；owner 不因归属获得 History 管理权。
- **R2**：单一 master R2（ADR-008）不变；归属只是 D1 访问控制，不引入 per-owner 存储。
- **Clone**：克隆产生新 Browser、新 id、新 `r2_prefix`；不复制 owner 之外的分享行（新 Browser 按 §7 规则确定 owner）。
- **删除**：删除 Browser 级联删除 shares；留言 / 归属 / 元数据 / 配置 / 同步日志因 SET NULL + 快照仍保留。
- **用户生命周期**：用户删除 → 私有 Browser 回池、分享行删除；仅停用（`status='disabled'`）不自动回池，由 Admin 决定。

## 后果

### 正面

- 多用户可用同一部署而互不干扰；私有资产不再出现在他人列表。
- Owner 可自行转交与分享，不必事事找 Admin；Admin 保留池与全局兜底。
- 共享池可运营：Admin 统一分配、收回、审计，责任清晰。
- 存量数据零迁移：升级瞬间全部 Browser 仍在共享池，可见性不变。
- 与分组 / 标签解耦：归属不污染既有组织模型。
- 服务端返回 `capabilities`，三端 UI 不再各自硬编码权限逻辑。

### 负面

- **破坏性变更**：共享池写操作收紧为 Admin；`GET /api/browsers` 默认结果集按 actor 缩小；共享池删除从「人人可删」变为 Admin 专属；用户克隆仅限自有 Browser。
- 所有按 id 的 Browser 子路由都要接守卫，漏一处即越权；需要覆盖各子路由的权限测试矩阵。
- 活跃锁期间转交 / 收回 / 删除返回 409，需要用户先停止或 Admin 先 force-release；运营上多一步，但避免数据丢失。
- 发布顺序：API 与 Desktop/CLI/Admin 同版本上线；旧版客户端对共享池的写操作会收到 403（接口兼容，行为收紧）。
- 分享是「使用级」授权：被分享者能启动并读写会话数据，等同共享登录态；授予前需明确风险。
- 三端 + 类型 + 文档 + E2E 的改动面较大。

## 曾考虑的替代方案

| 方案 | 不采用原因 |
|------|------------|
| **仅单 owner，无分享** | 不满足「按账号分享给其他用户」的需求；转交会迫使 owner 每次收回再分配。 |
| **仅 M:N 共享表，无 owner** | 无法表达「转交」与「谁负责管理/删除」；共享池也需要 NULL 归属。 |
| **用 group 作为权限边界** | 组是运营容器，一组可含多个 Browser，且无法表达「池」与「分享给单人」。 |
| **仅前端过滤** | 不安全：按 id 的 API 仍可越权。否决。 |
| **用 `created_by_user_id` 当 owner** | 历史数据缺失（当前创建不写入），且创建者与拥有者语义不同。保留为审计。 |
| **多 owner / 共管** | 删除、转交、责任归属复杂；v1 用「单 owner + 使用级分享」覆盖。 |
| **复用 `takeover_requests` 做留言** | TTL 60s、实例绑定、一次性决策，不适合异步事项。 |

## 实施顺序与状态

| 阶段 | 内容 | 状态 |
|------|------|------|
| **P1** | migration `0004`；`resolveBrowserAccess` + 全部按 id 路由守卫（含 instances / lock / batch / PUT）；列表 SQL 过滤与 `capabilities` | ✅ |
| **P2** | Admin 分配/收回；owner 转交/分享/取消分享；审计；活跃锁 409 + force-release 路径；Desktop 对话框 | ✅ |
| **P3** | 共享池只读使用；`admin_messages` + Admin 收件箱（轮询/刷新，不引入 WS）；Desktop 留言入口 | ✅ |
| **P4** | CLI 子命令；`docs/api.md` / `ARCHITECTURE.md` 对齐；同版本发布与 E2E | ✅ |

验收场景：

| # | 场景 | 通过标准 |
|---|------|----------|
| S1 | 用户在共享池启动 Browser | 可启动/同步；配置页只读；删除/分享按钮不可见或 403 |
| S2 | Owner 按完整账号分享 | 目标列表出现「分享给我」；目标可启动；不能改配置 |
| S3 | Owner 转交 | 原 owner 立即 404；新 owner 可管理；分享列表保留 |
| S4 | Admin 把私有 Browser 收回归池 | 全用户可见可用；原分享清空；owner 变为空 |
| S5 | 普通用户申请删除池 Browser | API 返回 403；留言落库；Admin 收件箱可见并可解决 |
| S6 | 用户被删除 | 私有 Browser 回池；分享行消失；留言快照仍可读 |

## 实施落点

- **Schema**：`0004_browser_ownership.sql`（`browsers.owner_user_id`、`browser_shares`、`browser_access_audit`、`admin_messages`）；`0005_browser_audit_durability.sql`（归属审计快照 / 跨删除保留 / 留言已读字段）；`0006_durable_metadata_config_audit.sql`（元数据 / 配置审计快照 + 跨 Browser / 用户删除保留）；`0007_sync_log_durability.sql`（sync_log 快照 + 跨 Browser 删除保留）；`0008_user_inbox.sql`（Admin 回复 / 用户已读字段）；本地 `wrangler d1 migrations apply --local` 验证通过。
- **API**：`apps/api/src/lib/browser-access.ts`（角色 / 能力 / 守卫 / 活跃锁 / 账号解析）；`browser-audit.ts`（归属日志写入 + 单 Browser / 全局读取）；`browsers`、metadata、config、data、sync、credentials、takeover、clone、batch、instances、sync lock 全部接入；新增 `browser-shares`、`browser-messages`、`admin-browser-owner`、`admin-messages`、`admin-audit`、`me-inbox` 路由。
- **操作日志覆盖**：`browser_access_audit` 记录 create / delete / clone / assign / revoke / transfer / share / unshare / owner_user_deleted，写 `browser_name`、`actor_username`、`from/to_username`、`details_json` 快照，Browser 删除后保留；`browser_metadata_audit` / `browser_config_audit` 同步快照化并对 `browser_id` 使用 SET NULL、`user_id` 去掉 FK，删除 Browser / 用户后仍保留；`sync_log` 增加 `browser_name` 快照与 SET NULL，同步 / 锁 / 接管日志同样保留；`GET /api/admin/audit` 合并四类日志（`source=access|metadata|config|sync|all`），Admin「操作日志」页统一展示。留言记录 `read_at/read_by_user_id`、`resolved_at/resolved_by_user_id`、`reply_body/replied_at/replied_by_user_id`、`user_read_at`。
- **shared/core**：`Browser` 增加 `ownerUserId` / `ownerUsername` / `isPool` / `accessRole` / `capabilities`；`BrowserListFilters.scope`；`ApiClient` 增加 owner / transfer / shares / messages / access audit / inbox 方法。
- **Desktop**：列表徽标与筛选、owner「分享 / 转交」对话框、共享池 / 分享所得只读与「给管理员留言」、配置页按 `manage` 禁用；顶栏收件箱入口 + 未读徽标；主进程 30s 轮询未读回复，新回复弹系统通知（与接管共用 `system-notifications.ts`），点击通知聚焦并打开收件箱；接管决策出现时自动展开分组、清除隐藏筛选、滚动并脉冲高亮目标行，决策条 sticky 且可「定位目标」，同时闪任务栏 / Dock；关闭面板先停止浏览器再留托盘，设置「开机启动」后登录系统后台运行。
- **Admin**：Browser 列表「所有者」列与归属分配对话框（含最近操作）；`/mbbrowser/messages` 收件箱（回复 / 标记已读 / 已解决，60s 刷新）；`/mbbrowser/audit` 全局操作日志。
- **CLI**：`browsers list --scope`、`share` / `shares` / `unshare` / `transfer` / `message` / `audit` / `owner set`。
- **实现注意**：Hono 的 `use('/:id/*')` 会匹配零段，曾把 `POST /api/browsers/batch` 误判成 `id=batch`；守卫改为精确路径或 `/:id/sync/*` 这类带固定段的模式。后续新增 Browser 子路由时沿用精确路径。

## 参考

- [ADR-008](./008-browser-metadata-single-r2.md) 备注/标签、单一 master R2
- [ADR-009](./009-browser-groups.md) 浏览器分组
- [ADR-010](./010-browser-history-admin-only.md) History 仅 Admin
- [ADR-014](./014-browser-clone-unique-id.md) Browser 克隆（唯一 id）
- [ADR-017](./017-per-device-sessions.md) 每设备 / 每客户端会话
- [ARCHITECTURE.md](../../ARCHITECTURE.md)、[docs/api.md](../api.md)
