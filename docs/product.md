# 产品说明

> **产品层权威来源。** 技术分层见 [ARCHITECTURE.md](../ARCHITECTURE.md)；设计决策见 [adr/](./adr/README.md)。

## 定位

**MB Browser** 是多浏览器实例的**持久化控制平台**，服务端可以**自建**，也可以跑在 **Cloudflare** 上（[ADR-025](./adr/025-self-host-first-deployment.md)）：

- 每套浏览器环境（Cookie、本地存储等）持久保存在服务端的**对象存储**，元数据在**数据库**管理；浏览器扩展作为 Browser 配置资产，服务端规范化（MV3 / 固定扩展 ID）后按内容寻址存储（`extensions/<sha256>.zip`），启动时物化加载（ADR-020）
- 操作员通过 **Admin** 或 **Desktop** 创建、配置、分组/打标、启动与同步实例
- 实际浏览由 **CloakBrowser** 在独立 OS 窗口运行；Electron 仅作控制面板

两种服务端形态跑同一个 API 应用（`apps/api`），功能一致：

| 形态 | 定位 | 数据库 | 对象存储 | Admin |
|------|------|--------|----------|-------|
| **自建**（`apps/server`） | **首选**；数据留在自己的服务器上，Docker 或直接 Node 运行，Windows 原生也可用于生产 | SQLite（默认）或 PostgreSQL | 本机目录（客户端上传经服务端中转） | 同源 `/admin/` |
| **Cloudflare** | 次选；官方试用环境用它 | D1 | R2（可让客户端预签名直传） | 同一 Worker 托管在 `/admin/` |

目标用户场景：需要**多套隔离浏览器身份**、**跨设备/跨会话恢复状态**、**集中运维**的团队（指纹浏览器 / 多账号运营等）。详见 [persona.md](./persona.md)（proto-persona，含待验证假设）。

## 支持平台

| target | 支持范围 | 不在范围的处理 |
|---|---|---|
| `darwin-arm64` | macOS Apple Silicon（M 系列） | Intel Mac（darwin-x64）：启动或安装时检测 → 弹窗提示 → **强制退出** |
| `win-x64` | Windows x86_64 | Windows ARM64：同左 |
| `linux-x64` | Ubuntu 系列 x86_64（`/etc/os-release` 的 `ID` 或 `ID_LIKE` 含 `ubuntu`） | 其他发行版、非 x64/arm64 架构：同左 |
| `linux-arm64` | Ubuntu 系列 arm64（判定口径同上） | 其他发行版、非 x64/arm64 架构：同左 |

检测失败即退出，**无兼容模式**。

> **关于部署凭据：** 自建只需要一台服务器和几项环境变量密钥；Cloudflare 账号只在选 Cloudflare 形态时用于创建 Worker、D1、R2（`wrangler login`、`pnpm cf:bootstrap`、`pnpm deploy:api`）。两者都**不是**日常产品里的「浏览器属性」，操作员管理 Browser 时无需关心。详见下文「部署 vs 运维」。

## 系统组成

| 角色 | 实现 | 职责 |
|------|------|------|
| **管理后台** | `apps/admin` | 标签词表、浏览器列表与配置、**History 全量历史管理**、实例监控、系统就绪检查 |
| **客户端** | `apps/desktop` | 启动/停止、**与服务端最新状态同步**、编辑配置与元数据（**不含** History 查看/恢复/删除） |
| **后端 API** | `apps/api`（Hono），由 `apps/server`（Node）或 Worker 运行 | JWT 鉴权、元数据 CRUD、同步协调、存储凭证 |
| **结构化存储** | SQLite / PostgreSQL / D1 | Browser、实例心跳、同步锁、标签、浏览器配置、审计 |
| **大文件存储** | 本机目录 / R2 | Browser 用户数据、增量同步对象、全量 bundle、History 快照 |

```text
Admin / Desktop / CLI / 第三方
         │
         ▼
    服务端 API ──► 数据库（元数据）
         │
         └──► 对象存储（大文件：proxy 经服务端中转；Cloudflare 上可选 direct 预签名直连 R2）
```

存储目标的上传方式有两种：`proxy` 经服务端中转（自建只能用这种）；`direct` 由客户端用预签名 URL 直连 R2，大文件不经 Worker，降低延迟与成本（[ADR-004](./adr/004-master-cf-direct-r2.md)）。

## 部署 vs 运维

产品生命周期分三层，避免把「部署凭据」误读为日常功能：

| 阶段 | 谁参与 | 自建 | Cloudflare |
|------|--------|------|------------|
| **部署 / 平台搭建** | 运维 / 开发者 | `docker compose -f deploy/compose.yaml up -d`，或 `pnpm build:selfhost` 后 `node main.js`；密钥写环境变量；启动时自动迁移（[self-host.md](./self-host.md)） | `wrangler login` → `cf:bootstrap` 创建 D1/R2 → `migrate:remote` → `deploy:api` → 配置 Worker 密钥（[deployment.md](./deployment.md)） |
| **生产就绪（一次性）** | 运维 | Admin **Setup** 检查清单；默认存储目标即本机目录，无需填凭证 | Admin **Setup** 检查清单；按需录入**平台级** R2 直连凭证（单一默认桶，见 ADR-008） |
| **日常运维** | 操作员 | Admin / Desktop：管理 Browser、标签、配置、同步；Desktop 启动 CloakBrowser | 同左 |

本地开发用 `pnpm dev:desktop` 起本机 Node 服务端（SQLite + 本地目录），不需要任何云账号。见 [development.md](./development.md)。

**已废弃的产品概念**（ADR-008）：按 Browser 绑定 Cloudflare 账号、Admin **Bind CF**。所有 Browser 共享平台默认存储目标；运营上下文写在 **notes**，而非存储路由。

## 逻辑分层与集成方式

领域逻辑集中在 **`@mb-browser/core`**，是 CLI、Desktop 与自动化脚本的**单一事实来源**（[ADR-001](./adr/001-core-cli-shell.md)）。

```text
                    ┌─────────────────┐
  外部程序 / CI ──► │  mb-browser CLI │ ──┐
                    └─────────────────┘   │
                                          ▼
  Desktop / Admin UI ──────────────► @mb-browser/core ──► 服务端 REST
                                          │
                                          ▼
                                   CloakBrowser（仅 Desktop）
```

| 入口 | 用法 | 典型场景 |
|------|------|----------|
| **Desktop** | 主进程 **直接 import core** | 人工操作、可视化编排 |
| **CLI** | 调用 core，可独立分发 | 脚本、CI、被其他程序 spawn |
| **REST** | 直连服务端 HTTP API（JWT）；用 client audience 登录的脚本须带请求头 `X-MB-Protocol: 2`，否则 426（见 [api.md](./api.md)） | 第三方服务、无 Node 环境集成 |

Admin 为 HTTP 壳，经 API 访问后端；不嵌入 `BrowserController` 或 CloakBrowser 启动逻辑。

## 浏览器（Browser）

产品中的 **Browser** 对应数据库表 **`browsers`** 的一行，包含：

- 独立 **Chromium 用户数据目录**（本地 `userData/browsers/{id}`，服务端对象存储镜像）
- **启动配置**：代理（密码加密存储）、时区/locale、geo 模板、UA/viewport 等（[ADR-007](./adr/007-browser-config.md)）
- **生命周期**：启动 / 停止、实例锁、心跳；Stop 触发上传、Start 触发拉取

### 组织与检索

| 能力 | 状态 | 说明 |
|------|------|------|
| **标签** | ✅ 已实现 | Admin 维护标签词表；每个 Browser 可多选；支持按标签搜索/筛选（[ADR-008](./adr/008-browser-metadata-single-r2.md)） |
| **备注** | ✅ 已实现 | 自由文本 notes；变更写入审计表 |
| **浏览器分组** | ✅ 已实现 | [ADR-009](./adr/009-browser-groups.md) — Admin CRUD + metadata 选组；Desktop 列表显示组名 |
| **批量操作** | ✅ 已实现 | Admin 标签/分组/删除/Clone；Desktop 批量启停；CLI `browsers batch` |
| **跨平台克隆** | ✅ Admin + Desktop | [ADR-014](./adr/014-browser-clone-unique-id.md) — 克隆为新 Browser id；共享 Browser 池 |

**标签 vs 分组：**

- **标签** — 多维分类与搜索（一个 Browser 可有多个标签）
- **分组** — 组织容器（一个 Browser 归属一个组，组带名称与描述）

### History（全量历史）

**History** 是独立于日常增量链的**全量恢复点**：同步物化 `bundle.tar.gz` 后，系统在对象存储保留快照副本（`browsers/{id}/snapshots/*.tar.gz`），并在数据库 `browser_snapshots` 建索引。

**产品边界：** [ADR-010](./adr/010-browser-history-admin-only.md) — History 的查看、恢复、删除、手动创建与保留策略，**仅在 Admin 端处理**。Desktop 只负责日常 Stop/Start 与云端**最新状态**对齐。

| 能力 | 负责端 | 状态 | 说明 |
|------|--------|------|------|
| **自动写入** | 后端（同步管道） | ✅ 已实现 | 物化成功后自动追加 History 条目（见 [incremental-sync.md](./incremental-sync.md)） |
| **列表查看** | **Admin** | ✅ 已实现 | Browsers 页 History 对话框；最近最多 100 条（与 `snapshot_max_count` 上限一致） |
| **恢复** | **Admin** | ✅ 已实现 | 云端恢复（snapshot → bundle + 新 full head；须 Browser 已停止） |
| **删除 / 清理** | **Admin** | ✅ 已实现 | 单条删除；服务端按平台配置自动保留并删最旧 |
| **手动创建** | **Admin** | ✅ 已实现 | 从当前 materialized bundle 创建 |
| **保留策略** | **Admin** / 平台配置 | ✅ 已实现 | `app_settings.snapshot_max_count`（默认 20，夹紧 5–100）；Admin Setup 可改；无 per-browser 覆盖 |
| **Desktop** | — | ✅ 已移除 | 不提供 History 面板（ADR-010） |

**Desktop 与 History 的关系：**

- Stop 时若同步策略要求**全量上传**（如选「Full backup now」），属于**同步行为**，会在后端产生新的 History 条目，但 Desktop **不展示、不选择、不恢复**历史版本。
- Start 时 Desktop 拉取的是 **sync head 最新链**，不是从 History 列表挑选恢复点。

**与日常同步的区别：**

| | 日常同步（head + 增量） | History 快照 |
|--|-------------------------|--------------|
| 目的 | 各客户端与**最新**云端状态对齐 | 运维在 Admin **回滚到某一历史时刻** |
| 操作端 | Desktop / CLI（Stop/Start） | **仅 Admin** |
| 存储 | `sync/versions/*`、`sync/objects/*` | `snapshots/{id}.tar.gz` |

## 持久化与同步

日常 Stop/Start 默认走**增量同步**；在时间与累积差值达到阈值时**重设全量基线**。

| 模式 | 行为 |
|------|------|
| **增量** | 仅上传/拉取变更文件；对象存储按内容寻址去重；版本 manifest 串联代次 |
| **全量** | 打包完整 `bundle.tar.gz` 并重置增量计数 |

全量触发条件（摘要）：

- **上传**：无基线；手动快照；距上次全量 ≥ 30 天；累积增量 > 20 MiB 或 ≥ 120 次
- **拉取**：无本地基线；版本链断裂；链过深；待拉取体积过大

完整策略与对象存储布局：[incremental-sync.md](./incremental-sync.md)（[ADR-006](./adr/006-incremental-browser-sync.md)）。

## 设计理念（摘要）

| 原则 | 说明 | ADR |
|------|------|-----|
| core 优先 | 壳不重复业务逻辑 | [001](./adr/001-core-cli-shell.md) |
| 外置浏览器 | CloakBrowser 独立窗口，Electron 不内嵌页面 | [002](./adr/002-cloakbrowser-external-window.md) |
| JWT 鉴权 | Admin 与用户会话分离；无全局 API Token | [003](./adr/003-admin-user-auth.md)、[005](./adr/005-jwt-only-auth.md) |
| 单一平台存储 | 所有 Browser 共享平台默认存储目标；无 per-browser 存储绑定 | [008](./adr/008-browser-metadata-single-r2.md) |
| 浏览器分组 | 组名、组描述；与标签正交 | [009](./adr/009-browser-groups.md) |
| 客户端 geo | IP 查询在客户端经代理执行，保证与出口一致 | [007](./adr/007-browser-config.md) |
| History 仅 Admin | 全量历史查看/恢复/删除不在 Desktop/CLI 暴露 | [010](./adr/010-browser-history-admin-only.md) |
| 术语同构 | 全栈 Browser，无 profile 兼容 | [011](./adr/011-browser-terminology-isomorphism.md) |
| D1 单一 schema | Squashed migration；无废弃列 | [012](./adr/012-d1-schema-squash.md) |
| Browser 克隆 | 每 id 唯一；跨 OS 试验 = 新 uuid | [014](./adr/014-browser-clone-unique-id.md) |

## 路线图

| 项 | 状态 | 备注 |
|----|------|------|
| 增量同步 + 物化 bundle | ✅ | ADR-006 |
| 浏览器配置 + 加密代理 | ✅ | ADR-007 |
| 标签 + 备注 + 审计 | ✅ | ADR-008 |
| UI i18n（Desktop + Admin） | ✅ | [development.md](./development.md) |
| Browser 术语全同构 | ✅ | [ADR-011](./adr/011-browser-terminology-isomorphism.md) |
| D1 schema 合并 | ✅ | [ADR-012](./adr/012-d1-schema-squash.md) |
| **History 全量历史（仅 Admin）** | ✅ | [ADR-010](./adr/010-browser-history-admin-only.md) |
| **浏览器分组** | ✅ | [ADR-009](./adr/009-browser-groups.md) |
| **Browser 克隆（Admin）** | ✅ | [ADR-014](./adr/014-browser-clone-unique-id.md) |
| Native SessionRestore + 磁盘预检 + Diagnostics | ✅ | Desktop；不做旧 profile 迁移 |
| **Browser 克隆（Desktop / user JWT）** | ✅ | 同 `cloneBrowserFromSource`；共享池可见性 |
| **Browser 归属、共享与共享池** | ✅ 已实现 | [ADR-018](./adr/018-browser-ownership-and-shared-pool.md) — owner + 使用级分享；NULL = 共享池；Admin 分配；留言收件箱 |

