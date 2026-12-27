# MB Browser 搭建指南

本文档是 **从零到可用** 的完整搭建说明，涵盖本地开发、Admin 配置、Desktop/CLI 联调，以及生产环境部署。

相关文档：

| 文档 | 用途 |
|------|------|
| **[product.md](./product.md)** | **产品说明** — 定位、部署 vs 运维、能力边界 |
| **[secrets.md](./secrets.md)** | **Worker 生产密钥详解** — `JWT_SECRET`、`CONFIG_ENCRYPTION_KEY` |
| [ARCHITECTURE.md](../ARCHITECTURE.md) | 架构分层与设计原则 |
| [deployment.md](./deployment.md) | 生产部署精简清单 |
| [security.md](./security.md) | 密钥与鉴权规范 |
| [api.md](./api.md) | Worker HTTP API 参考 |

---

## 1. 项目是什么

**MB Browser** 是基于 Cloudflare（Worker + D1 + R2）的**多浏览器实例持久化控制平台**。产品边界与路线图见 **[product.md](./product.md)**。

| 组件 | 说明 |
|------|------|
| **云端** | Worker API + D1（元数据）+ R2（Browser 大文件） |
| **Desktop** | Electron 控制面板；CloakBrowser 在**独立 OS 窗口**运行 |
| **Admin** | Web 管理后台：Browser、标签、分组、配置、History、实例监控 |
| **CLI** | `mb-browser`，脚本与自动化 |

```text
                    ┌─────────────────┐
                    │  Admin (Web)    │  JWT 登录
                    └────────┬────────┘
                             │
┌──────────────┐    ┌────────▼────────┐    ┌──────────────┐
│ Desktop      │───►│  Worker API     │───►│ D1 + R2      │
│ (Electron)   │    │  (Hono)         │    │ (Cloudflare) │
└──────────────┘    └────────▲────────┘    └──────────────┘
       │                     │
       │              ┌──────┴──────┐
       └──────────────│  CLI        │  JWT (login)
                      └─────────────┘
```

业务逻辑在 `packages/core`；Desktop / Admin / CLI 为薄壳（[ADR-001](./adr/001-core-cli-shell.md)）。

> **Cloudflare 账号**：仅**部署 / 平台搭建**时使用（`wrangler login`、`cf:bootstrap`、`deploy:api`）。日常管理 Browser **不涉及** CF 账号绑定（[ADR-008](./adr/008-browser-metadata-single-r2.md)）。

---

## 2. 环境要求

| 项目 | 要求 |
|------|------|
| 操作系统 | **仅支持**：macOS（Apple Silicon M 系列）、Windows x64、Ubuntu 系列 x64 / arm64（各有运行文档）。其余平台（Intel Mac / Windows ARM64 / 非 Ubuntu 发行版 / 非 x64、arm64 架构）启动或安装时检测 → 弹窗提示 → 强制退出（见 [product.md](./product.md)「支持平台」）；CI 覆盖三平台构建，Desktop E2E 需真实 CloakBrowser |
| Node.js | ≥ 22.23 |
| 包管理器 | **pnpm** ≥ 9（必须使用 pnpm，不要用 npm/yarn） |
| Cloudflare | 本地开发可不登录；**生产部署**需 CF 账号 + `wrangler login` |
| 可选 | CloakBrowser（Desktop 启动 Browser 时需要） |

检查版本：

```bash
node -v    # v20+
pnpm -v    # 9+
```

---

## 3. 获取代码与安装依赖

```bash
git clone <your-repo-url> mb-browser
cd mb-browser
pnpm install
```

Monorepo 使用 **pnpm catalog** 统一管理依赖版本（见根目录 `pnpm-workspace.yaml`）。子包通过 `"依赖名": "catalog:"` 引用，版本只在 catalog 中定义一次。

---

## 4. 仓库结构

```text
mb-browser/
├── apps/
│   ├── api/          # Cloudflare Worker（Hono + D1 + R2）
│   ├── admin/        # Web 管理端（Vue + pure-admin-thin）
│   └── desktop/      # Electron 桌面控制面板
├── packages/
│   ├── core/         # 领域逻辑（API 客户端、同步、Browser 生命周期）
│   ├── cli/          # 终端命令 mb-browser
│   ├── shared/       # 类型与 API_ROUTES 契约
│   └── wrangler-kit/ # Wrangler 引导脚本
├── docs/             # 文档（本指南所在目录）
├── scripts/          # 辅助脚本（如 test-r2-direct.ts）
└── pnpm-workspace.yaml
```

---

## 5. 本地开发：第一次搭建（推荐顺序）

### 5.1 一键检查（可选）

```bash
pnpm typecheck
pnpm test
```

### 5.2 初始化 Cloudflare 本地资源

首次需要创建本地 D1、R2，并应用数据库迁移：

```bash
# 方式 A：使用项目脚本（推荐）
pnpm cf:bootstrap

# 方式 B：仅应用迁移（若资源已存在）
pnpm migrate:local
```

账户 ID 不写进仓库，`pnpm cf:bootstrap` 等命令从环境变量读取（未设置会报错退出），并把远端 D1 的 `database_id` 写入被 git 忽略的 `apps/api/wrangler.jsonc`：

```bash
CLOUDFLARE_ACCOUNT_ID=<account-id> pnpm cf:bootstrap
```

`cf:bootstrap` 会尝试：

1. `wrangler whoami`（未登录也可继续本地 dev）
2. 创建 D1 `mb-browser-db`、R2 `mb-browsers`（若不存在）
3. 应用本地 D1 migrations

迁移包括：

- `0001_schema.sql` — 完整 D1 schema（auth、browsers、sync、R2 平台配置、tags、groups、审计）

### 5.3 启动 API（终端 1）

```bash
pnpm dev:api
```

默认地址：**http://127.0.0.1:8787**

验证：

```bash
curl -s http://127.0.0.1:8787/health | jq
```

本地开发常见返回 `"status": "degraded"`（因 `CONFIG_ENCRYPTION_KEY` 仍为 dev 占位符），**不影响开发**。

### 5.4 构建 core（Admin 依赖）

```bash
pnpm --filter @mb-browser/core build
```

### 5.5 启动 Admin（终端 2）

```bash
pnpm dev:admin
```

| 项 | 值 |
|----|-----|
| 地址 | http://localhost:8848 |
| 登录页 | http://localhost:8848/#/login |
| 用户名 | `admin` |
| 密码 | `IgNDM84KjGxrcWyT` |

Admin 通过 Vite 代理将 `/login`、`/refresh-token`、`/api/*` 转发到 `http://127.0.0.1:8787`。

登录后默认进入 **MB Browser → Setup**，可查看系统就绪状态。

### 5.6 启动 Desktop（终端 3，可选）

```bash
pnpm dev:desktop
```

一条命令会自动启动本地 API + Desktop。macOS 菜单栏托盘、关窗确认、Cmd+Q 退出与 Browser 会话恢复见 **[desktop-macos.md](./desktop-macos.md)**；Windows 托盘与 NSIS 见 [desktop-windows.md](./desktop-windows.md)，Linux 依赖/沙箱/AppImage 见 [desktop-linux.md](./desktop-linux.md)。

首次启动若 Electron 二进制不完整，见 [第 11 节故障排查](#14-故障排查)。

### 5.7 构建并使用 CLI（可选）

```bash
pnpm build:cli
pnpm cli help
pnpm cli settings set apiBaseUrl http://127.0.0.1:8787
API_PASSWORD=IgNDM84KjGxrcWyT pnpm cli login admin --admin
pnpm cli api test
pnpm cli browsers list
pnpm cli browsers create "My First Browser"
```

CLI 配置：`apiBaseUrl` 等写 `~/.mb-browser/settings.json`，与 Desktop 共用。登录会话（access / refresh token、用户名、audience）单独存在 `~/.mb-browser/cli-session.json`（`0600`），不与 Desktop 共用，避免两个进程轮换同一个 refresh token 互踢，也避免 `login --admin` 的会话被 Desktop 使用。access token 过期前自动 refresh；`pnpm cli logout` 撤销服务端会话并清本地会话。`settings show` / `settings set` 的输出都不含 token。

> **注意：** `mb-browser` 默认**不在系统 PATH**。在仓库根目录用 `pnpm cli …`；全局可选 `cd packages/cli && pnpm link --global`。详见 [development.md §CLI 调用方式](./development.md#cli-调用方式)。

---

## 6. 默认开发凭证

| 用途 | 变量 / 位置 | 本地默认值 |
|------|-------------|------------|
| Admin JWT 签名 | `JWT_SECRET` | `dev-jwt-secret-change-me` |
| R2 密钥加密 | `CONFIG_ENCRYPTION_KEY` | `dev-config-encryption-key-change-me` |
| Admin 登录 | D1 `users` 表（空库首次登录自动 seed；仅 `ENVIRONMENT=local`） | `admin` / `IgNDM84KjGxrcWyT` |
| Desktop | `~/.mb-browser/settings.json` 中的 JWT | Desktop 登录页 |
| CLI | `~/.mb-browser/cli-session.json` 中的 JWT | `mb-browser login <user>` |

`admin` / `IgNDM84KjGxrcWyT` 是本地开发默认口令：Worker 侧可用 `INITIAL_ADMIN_PASSWORD` 覆盖，E2E / 演练脚本侧用 `E2E_PASSWORD` 覆盖。种子只在**空库首次登录**时写入，已有的本地 D1 保留原来的 admin 口令；要换成当前默认值，删除 `apps/api/.wrangler/state/v3/d1` 后重新执行 `pnpm migrate:local`（会清空本地数据）。

**切勿将生产密钥提交到 Git。**

### 6.1 两个生产 Wrangler Secret（必读）

生产部署前需设置（本地开发由 `pnpm dev:api` 注入 `ENVIRONMENT=local`，缺失时回退开发默认值；生产缺失则 503）：

```bash
cd apps/api
pnpm exec wrangler secret put JWT_SECRET
pnpm exec wrangler secret put CONFIG_ENCRYPTION_KEY
```

| Secret | 作用 | 谁接触 |
|--------|------|--------|
| **JWT_SECRET** | 签发与校验用户登录 JWT（Admin / CLI / Desktop） | 仅 Worker；客户端只保存登录后的 JWT |
| **CONFIG_ENCRYPTION_KEY** | AES-GCM 加密 D1 中的 R2 Access Key / Secret | 仅 Worker；Admin 提交明文一次后由 API 加密入库 |

```text
用户登录 ──► JWT_SECRET 签发 JWT ──► 访问 /api/*
Admin 配 R2 ──► CONFIG_ENCRYPTION_KEY 加密 ──► 存入 D1 ──► presign 时解密
```

与已移除的全局 `API_TOKEN` 无关（见 [ADR-005](./adr/005-jwt-only-auth.md)）。未来可为普通用户单独创建**个人 API Token**，那是另一套机制。

完整说明（泄露后果、轮换步骤、部署顺序）：**[secrets.md](./secrets.md)**。

---

## 7. 鉴权模型（JWT）

| 客户端 | 鉴权方式 | 用途 |
|--------|----------|------|
| **Admin** | `Authorization: Bearer <JWT>`（`audience: admin`） | 管理控制台 |
| **Desktop / CLI** | `Authorization: Bearer <JWT>`（`audience: client`） | 同步、心跳、拉取 CF 配置 |

公开接口（无需 token）：

- `GET /health`
- `POST /login`、`POST /refresh-token`

详见 [ADR-003](./adr/003-admin-user-auth.md)、[ADR-005](./adr/005-jwt-only-auth.md)。

---

## 8. Admin 配置流程

登录后按 sidebar **MB Browser** 菜单操作：

### 8.1 Setup（系统检查）

路径：**MB Browser → Setup**

检查项包括：

| 检查项 | 含义 |
|--------|------|
| 数据库（`database`） | D1 已绑定且可读写 |
| 数据库迁移（`migrations`） | 表结构迁移已应用（含 `users`、`storage_targets` 等） |
| 对象存储（`storage`） | Worker 已绑定 R2 桶且可读写 |
| 默认存储目标（`storage_default`） | 已配置并启用默认存储目标 |
| 客户端上传通道（`storage_upload`） | 默认存储目标为预签名直传且 Endpoint、密钥、加密密钥齐全；Worker 上仍为经服务器中转时为 not ok |
| Admin user exists | 至少 1 个可登录用户 |
| CONFIG_ENCRYPTION_KEY | 生产是否已替换 dev 占位符（**本地 FAIL 可忽略**） |

全部关键项通过即 `ready: true`。

同一页面下方的 **Session & Token** 可配置 access/refresh token 有效期（最长 24 小时），并说明**会话模型**（见 [§8.9](#89-session--token会话与设备)）。

### 8.2 对象存储（平台 R2 — 生产就绪，一次性）

路径：**MB Browser → 对象存储**（路由 `/mbbrowser/storage`）

> **不是日常 Browser 管理。** 此处录入的是**平台级** R2 直传凭证（一条存储目标）（部署后在 Admin 做一次生产就绪配置）。所有 Browser 共享默认 R2；**无** per-Browser CF 绑定（[product.md](./product.md)、[ADR-008](./adr/008-browser-metadata-single-r2.md)）。

| 字段 | 说明 |
|------|------|
| 名称 | 显示名称 |
| 上传方式 | 经服务器中转 / 预签名直传；Worker 生产环境**须用预签名直传** |
| Bucket | 桶名，如 `mb-browsers` |
| 前缀 | 对象前缀，默认 `browsers/` |
| Endpoint | S3 兼容地址，R2 为 `https://<account_id>.r2.cloudflarestorage.com`；预签名直传必填 |
| 区域 | 默认 `auto` |
| Access Key ID / Secret | R2 S3 兼容 API 凭证；预签名直传必填 |
| 默认 | 是否为默认存储目标 |

**本地开发**：预置 `Local (server proxy)`（`local-default`），上传经服务器中转，无需 R2 密钥。

**生产环境**：新增存储目标，上传方式选**预签名直传**，填 Endpoint 与 R2 凭证 → 设为**默认**。

完整分步指引（主账号、R2 Token 创建、验证清单）：**[runbooks/production-cloudflare-r2-setup.md](./runbooks/production-cloudflare-r2-setup.md)**。

### 8.3 Browser Tags（标签词表）

路径：**MB Browser → Browser Tags**（菜单路由名 `browser-tags`；界面文案为 Browser Tags / 浏览器标签）

Admin 维护标签定义（slug、label、颜色）。Desktop / CLI 用户为 Browser **多选**标签；不支持自由格式标签（[ADR-008](./adr/008-browser-metadata-single-r2.md)）。

### 8.4 Browsers（浏览器列表）

路径：**MB Browser → Browsers**（路由 `/mbbrowser/browsers`）

管理 Browser 元数据与启动配置：

| 能力 | 说明 |
|------|------|
| Notes | 自由文本运营上下文（可写 CF 提示等，非存储路由） |
| Tags | 从词表多选 |
| Browser config | 代理、geo、UA 等（[ADR-007](./adr/007-browser-config.md)） |
| **浏览器分组** | Admin **Browser Groups** + metadata 选组（[ADR-009](./adr/009-browser-groups.md)） |

**已移除**：创建/编辑 Browser 时选择 CF 账号、**Bind CF**（[ADR-008](./adr/008-browser-metadata-single-r2.md)）。

### 8.5 Geo Templates（IP 查询模板）

路径：**MB Browser → Geo Templates**

Admin 维护 geo lookup URL 与 field map；Desktop 启动时经代理探测（[ADR-007](./adr/007-browser-config.md)）。

### 8.6 Instances（实例监控）

路径：**MB Browser → Instances**

查看各 Desktop 客户端上报的心跳与运行状态（约每 10 秒刷新）。

### 8.7 History（全量历史）

> **仅 Admin 管理**（[ADR-010](./adr/010-browser-history-admin-only.md)）。Browsers 页 **History** 对话框：列表 / 恢复 / 删除 / 手动创建。Desktop **不提供** History 面板。

同步成功后后端可自动追加 History 条目；运维回滚在 Admin 操作，不在 Desktop。

### 8.8 Users（用户管理）

路径：**MB Browser → Users**（仅 `admin` 角色）

| 能力 | 说明 |
|------|------|
| 创建用户 | 用户名、密码、角色（`admin` / `user`） |
| 编辑 | 修改密码、角色、`status`（`active` / `disabled`） |
| 删除 | 移除用户（不可删除当前登录中的自己） |
| 待审批（ADR-023） | 状态筛选选 **待审批**；**放行**（默认开始试用期，可取消勾选直接转正式账号）/ **拒绝**（转为 `disabled`） |
| 试用期 | 列表显示试用到期与绑定的 GitHub 账号；**试用期** 对话框可延长 N 天、指定到期时间或转为正式账号 |

试用配额（Browser 数、存储、试用天数、导出 / 代理开关、待审批上限、GitHub 账号最少注册天数）在 **Setup → 试用账号** 修改。

Admin 的 GitHub 登录（可选）：Worker 需配置 `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`，并把 Worker 变量 `ADMIN_ORIGIN` 设为服务器自己的公开来源（Admin 与 API 同源，如 `https://mb.example.com`；Admin 回跳地址为 `<服务器>/admin/`）；GitHub OAuth App 的回调地址填 `<服务器>/api/auth/oauth/github/callback`，不是 Admin 地址（见 [secrets.md](./secrets.md#github_client_id--github_client_secret可选adr-023)）。Admin 仍只允许 `admin` 角色：管理员先用口令登录，在右上角用户菜单 → **登录方式** 绑定 GitHub，之后才能在登录页用 GitHub 登录。

权限模型：

- **admin**：Admin 控制台全部功能；平台 R2 配置、标签词表、Browser 元数据等
- **user**：Desktop / CLI（`audience: client`）同步、心跳、Browser 配置与元数据；**不可**登录 Admin 控制台
- **disabled**：登录时拒绝，已有 JWT 在下次校验时失效

非 admin 用户访问 Admin 控制台会在登录或路由守卫阶段被拒绝（`audience: admin`）。

### 8.9 Session & Token（会话与设备）

路径：**MB Browser → Setup** 页面下半部分

| 配置 | 说明 |
|------|------|
| Token lifetime | 新签发 JWT 的有效时长（秒），上限 24h，存于 D1 `app_settings.token_ttl_seconds` |
| 会话模型 | 每设备/每客户端独立 session（ADR-017）；会话键 `clientType:machineId`，JWT 使用 `sid` |

行为要点：

- Desktop、CLI、Admin Web 各自一个 session；同机 Desktop + CLI 可以同时在线
- 同一 `clientType:machineId` 重新登录只替换自己的旧会话，其它端不受影响
- 登出只撤销当前 session；改密、禁用用户、删除用户会撤销该用户全部 session
- 修改 Token lifetime 后点击 **Save** 只影响**之后新登录**签发的 token，不改变当前会话
- 旧 `users.session_version` 不再参与鉴权，后续 schema squash 时删除
- 生产部署前建议在 Setup 调整 TTL 并重新登录验证

---

### 8.10 Proxy Profiles（代理档案 / VLESS）

路径：**MB Browser → Proxy Profiles**（仅 Admin 增删改；Desktop 只读列表用于绑定）

- **endpoint**：HTTP/SOCKS 代理（server/username/password/bypass）；
- **core**：VLESS；两种录入方式——`vless://` 分享链接，或直接粘贴 mihomo/Clash `proxies` 里的单个节点 YAML（只保留白名单字段，原始 YAML 不入库）。Desktop 启动时由本地 mihomo 内核转成 `127.0.0.1` 的 HTTP 代理；内核起不来或端口不通 → **Browser 启动失败**（绝不静默直连）。

Desktop 端准备内核（约 22MB/平台，不入库）：

```bash
pnpm proxy:core:fetch                                   # 当前平台
node scripts/fetch-proxy-core.mjs --platform darwin --arch arm64
node scripts/fetch-proxy-core.mjs --all                  # 三端全量
```

版本与 sha256 固定在 `scripts/proxy-core.lock.json`（来源：GitHub Release asset digest）；`MB_PROXY_CORE_BIN` 可覆盖二进制路径。绑定入口：Desktop → Browser → 配置 → 高级 → **代理档案**（绑定后旧代理字段被忽略）。

- 代理内核 DNS：默认 `https://doh.pub/dns-query,https://dns.alidns.com/dns-query,https://1.1.1.1/dns-query`；`MB_PROXY_DNS_SERVERS`（目标域名）与 `MB_PROXY_SERVER_DNS_SERVERS`（节点 hostname）可覆盖，逗号分隔，只接受 `https://`/`tls://`。域名型节点启动前会做一次 https DoH A 记录预检，失败即中止。
- geo 查询：默认模板 ipinfo；客户端会与内置 `ipinfo` / `ipwho.is` / `ipapi.co` / `freeipapi` 并发，先到先用；`MB_GEO_FALLBACK=off` 可关闭兜底（多 provider 会看到节点出口 IP）。
- 排障：Desktop → 设置 → **本机运行环境** 显示代理内核 / 浏览器内核的文件与校验状态；配置面板代理档案旁的 **测试** 会临时起内核，经节点查出口 IP / 国家 / 时区 / 延迟，失败时说明卡在「内核文件 / 内核启动 / 连接节点 / 出口查询」哪一步并附内核日志。连通探测并发访问 gstatic / Cloudflare / Apple 三个地址，任一可达即算连通。测试只测已保存的绑定档案，每次写一条「读取代理凭据」审计（`purpose=test`，Admin 操作日志带「测试」标签）。回归用例：`apps/desktop/e2e/runtime-diagnostics.spec.ts`（不需要真实节点）。
- WebRTC 回归：`pnpm check:cloak-webrtc`（需已安装 CloakBrowser；期望 0 ICE 候选）。
- 扩展 + 代理组合：同一个 Browser 可同时绑定扩展与代理。生产迁移后建议冒烟一次（扩展 content script 标记 + 出口国家）。

## 9. Desktop 配置

打开 Desktop → 首次启动会进入 **Sign in** 页（或顶栏 **Sign out** 后重新登录）。

### 9.1 登录

登录页是 **用户名 + 密码**，下方显示当前连接的 **服务器**。
- 默认是构建期地址（`VITE_API_BASE_URL`，本地默认 `http://127.0.0.1:8787`）。
- 连接自建服务端时点「更改」，填写地址后先「检查」，再「切换到此服务器」；设置抽屉的「服务器」一节有同样的入口和「恢复默认」。
- 切换会退出当前账号，有运行中的 Browser 时要先停止。
- 公网地址必须用 `https://`，局域网和本机地址可以用 `http://`。
- Desktop 不读 `~/.mb-browser/settings.json` 里的 `apiBaseUrl`，那是 CLI 的配置。

| 字段 | 本地值 |
|------|--------|
| Username | `admin`（或 Admin 创建的 `user` 账号） |
| Password | `IgNDM84KjGxrcWyT`（本地默认） |

首次改 Worker URL（登录前）可用 CLI：

```bash
pnpm cli settings set apiBaseUrl http://127.0.0.1:8787
```

登录后 JWT 与 URL 均保存在 `~/.mb-browser/settings.json`（与 CLI 共用）。

#### GitHub 登录（可选，ADR-023）

API 配置了 `GITHUB_CLIENT_ID` 与 `GITHUB_CLIENT_SECRET`（见 [secrets.md](./secrets.md#github_client_id--github_client_secret可选adr-023)）时，登录页在口令表单下方多一个 **使用 GitHub 登录** 按钮；登录页打开时调用 `GET /api/auth/oauth/providers`，没启用或请求失败就不显示按钮。

流程（RFC 8252 回环重定向，逻辑在 core `auth/oauth-login.ts`，Desktop 主进程只负责打开浏览器与 IPC）：

1. 主进程在 `127.0.0.1` 上开一个只接一次回调的临时 HTTP 端口（端口由系统分配），生成 `state` 与 PKCE verifier；
2. 用**系统默认浏览器**打开 `<API>/api/auth/oauth/github/start?client=desktop&redirect_uri=http://127.0.0.1:<端口>/callback&…`，登录页显示「已在浏览器中打开 GitHub 授权…」和 **取消**；
3. 在浏览器里完成 GitHub 授权后，API 跳回本机端口，页面提示「可以返回 MB Browser 了」，Desktop 核对 `state` 后用一次性登录码 + verifier 换会话，窗口自动回到前台。会话与口令登录存在同一处、续期方式相同。

需要注意：

- 等待授权最多 5 分钟，超时或点 **取消** 都会关闭本地端口，可直接重试；同一时间只能有一个 GitHub 登录在进行。
- GitHub 账号第一次登录会自动建一个**待审批**账号（用户名 `gh-<login>`），登录页提示「已提交试用申请，等待管理员审核」；Admin 在 Users 页放行后，再点一次 GitHub 登录即可进入。试用到期、名额已满（`trial_closed`）、账号被拒绝都会给出对应提示。
- 防火墙 / 安全软件需允许 Desktop 在 `127.0.0.1` 上监听（不对外网开放）。系统没有默认浏览器时无法使用 GitHub 登录，请改用口令（需 Admin 为该账号设置口令）。

### 9.2 Settings — API Connection

登录后在 **Settings** 修改 Worker URL。**Test Connection** 调用公开 `GET /health`（无需登录）；保存后会自动刷新对象存储配置（需已登录）。

### 9.3 对象存储（来自服务器）

展示服务器下发的**非敏感**默认存储目标元数据：

- 存储目标名、Bucket、前缀
- 上传模式：经服务器中转（本地）或直传对象存储（生产）

### 9.4 启动 Browser

在 Home 页创建/选择 Browser → **Start**。CloakBrowser 在**独立系统窗口**打开（非 Electron 内嵌）。

停止时自动：上传 storage state + browser bundle → 释放 sync lock。

---

## 10. 数据同步流程（Direct R2）

生产环境客户端**直传 R2**，不经 Worker 转发大文件：

```text
1. Desktop 启动
   └─► GET /api/client/config          # 拉默认存储目标元数据

2. Browser 停止 / 定时同步
   └─► POST /api/browsers/:id/upload-credentials   # 获取 presigned PUT URL
   └─► PUT <presigned-url>                         # 直传 R2
   └─► POST /api/browsers/:id/sync-complete        # 更新 manifest + 审计

3. Browser 启动
   └─► POST /api/browsers/:id/download-credentials
   └─► GET <presigned-url>                         # 从 R2 拉 storage state
```

本地 **经服务器中转**（`proxy`）模式跳过 presigned，走 `/api/browsers/:id/storage-state` 等中转路由。

详见 [ADR-004](./adr/004-master-cf-direct-r2.md)。

---

## 11. 验证清单

### 11.1 基础验证

```bash
pnpm typecheck
pnpm test
pnpm build:cli && pnpm cli api test
curl -s http://127.0.0.1:8787/health
```

### 11.2 Admin 验证

1. 登录 Admin
2. **Setup** 页：`database`、`migrations`、`storage`、`storage_default` 为 OK
3. **Browsers** 页：创建一条 Browser
4. **Instances** 页：Desktop 运行后有记录

### 11.3 R2 直传验证（生产或默认存储目标为预签名直传）

```bash
# API 需运行中
API_BASE_URL=http://127.0.0.1:8787 API_PASSWORD=IgNDM84KjGxrcWyT pnpm test:r2
```

- 本地经服务器中转模式：输出 `SKIP`（正常）
- 预签名直传模式：输出 `PASS`

### 11.4 构建验证

```bash
pnpm --filter @mb-browser/api build
pnpm --filter @mb-browser/admin build
pnpm --filter @mb-browser/desktop build
```

---

## 12. 生产环境部署

完整步骤见 [deployment.md](./deployment.md)，摘要如下：

```bash
# 1. 登录 Cloudflare 并指定账户（ID 不入库）
wrangler login
export CLOUDFLARE_ACCOUNT_ID=<account-id>

# 2. 创建远程资源（首次）；D1 database_id 写入被忽略的 apps/api/wrangler.jsonc
pnpm cf:bootstrap
pnpm deploy:check

# 3. 应用远程迁移
pnpm migrate:remote

# 4. 构建 Admin 并部署 Worker（Admin 随 Worker 发布在 /admin/；wrangler.jsonc 不含 JWT/CONFIG vars）
pnpm deploy:api

# 5. 设置生产密钥（deploy 之后；CONFIG_ENCRYPTION_KEY 交互输入或从 stdin 读，不走 argv）
openssl rand -base64 32   # 自行保管
pnpm cf:put-secrets

# 6. 验证 API
curl -s https://<your-worker>.workers.dev/health

# 7. Admin 控制台 https://<your-worker>.workers.dev/admin/：Setup + 对象存储（平台 R2 直传凭证，非 per-Browser）
#    MB Browser → 对象存储 → 新增目标（预签名直传）→ 默认

# 8. 客户端配置（Desktop Settings 或 pnpm cli，见 development.md）
pnpm build:cli
pnpm cli settings set apiBaseUrl https://<your-worker>.workers.dev
API_PASSWORD=<password> pnpm cli login <username>

# 9. R2 直传 E2E
API_BASE_URL=https://<your-worker>.workers.dev API_PASSWORD=<password> pnpm test:r2
```

### 生产前必做

- [ ] 设置 `INITIAL_ADMIN_PASSWORD` secret（生产空库只用它创建 admin，无默认口令）
- [ ] 两个 Wrangler secret（`JWT_SECRET`、`CONFIG_ENCRYPTION_KEY`）已设置且非 `change-me` 占位符（缺失时 API fail-closed 返回 503）
- [ ] Admin → 对象存储：录入生产 R2 凭证（平台级），上传方式为**预签名直传**
- [ ] Admin → Setup 关键检查项通过
- [ ] `pnpm test:r2` 在生产环境 PASS

---

## 13. 常用命令速查

| 命令 | 说明 |
|------|------|
| `pnpm install` | 安装依赖 |
| `pnpm dev:api` | 本地 Worker（:8787） |
| `pnpm dev:admin` | Admin 开发服（:8848） |
| `pnpm dev:desktop` | Electron 开发 |
| `pnpm build:desktop` | 编译 Desktop（`out/`，供 preview） |
| `pnpm run pack:mac` | macOS `.dmg` + `.zip`（见 [desktop-macos.md](./desktop-macos.md)） |
| `pnpm run pack:win` | Windows NSIS 安装包（见 [desktop-windows.md](./desktop-windows.md)） |
| `pnpm run pack:linux` | Linux AppImage + deb（见 [desktop-linux.md](./desktop-linux.md)） |
| `pnpm cf:bootstrap` | 创建本地 D1/R2 + 迁移 |
| `pnpm migrate:local` | 仅应用本地 D1 迁移 |
| `pnpm migrate:remote` | 应用远程 D1 迁移 |
| `pnpm build:cli` | 构建 CLI |
| `pnpm cli <cmd>` | 运行 CLI |
| `pnpm typecheck` | 全仓 TypeScript 检查 |
| `pnpm test` | 单元测试（core + api） |
| `pnpm test:r2` | R2 直传 E2E 脚本 |
| `pnpm deploy:check` | 部署前检查 |
| `pnpm deploy:api` | 部署 Worker |

---

## 14. 故障排查

### API 启动失败 / D1 表不存在

```bash
pnpm migrate:local
# 或
cd apps/api && pnpm exec wrangler d1 migrations apply mb-browser-db --local
```

### Admin 登录 401 / 网络错误

1. 确认 `pnpm dev:api` 在 8787 端口运行
2. 确认 Admin 代理目标为 `127.0.0.1:8787`
3. 首次登录会自动创建 `admin` 用户

### CLI / Desktop `api test` 失败 Unauthorized

先登录：`API_PASSWORD=<password> pnpm cli login <username>`（管理操作用 `--admin`）。

### Desktop Electron `ENOENT` / 无法启动

macOS 上 `electron` 的 `install.js` 有时只解压出 `LICENSES.chromium.html`。恢复步骤：

```bash
ELECTRON_PKG="$(node -e "console.log(require('path').dirname(require.resolve('electron/package.json',{paths:['apps/desktop']})))")"
ZIP="$(ls -t ~/Library/Caches/electron/*/electron-v*-darwin-$(uname -m).zip | head -1)"
rm -rf "$ELECTRON_PKG/dist" && mkdir -p "$ELECTRON_PKG/dist"
unzip -q "$ZIP" -d "$ELECTRON_PKG/dist"
printf '%s' 'Electron.app/Contents/MacOS/Electron' > "$ELECTRON_PKG/path.txt"
```

`path.txt` **不要**有尾部换行。如需镜像可设置 `ELECTRON_MIRROR` 后重新 `pnpm install`。

### `pnpm test:r2` 一直 SKIP

默认本地存储目标为 **经服务器中转** 模式。要在本地测预签名直传：

1. Admin → 对象存储 → 新增存储目标，上传方式选预签名直传，填 Endpoint 与 R2 凭证
2. 设为默认
3. 重新运行 `pnpm test:r2`

### 生产 `health` 返回 `degraded`

公开的 `/health` 只给总体状态与数据库 / 对象存储 / 迁移的连通性（`database` / `storage` / `migrations`）。明细用管理员登录 Admin → Setup 查看（或带 JWT 请求 `GET /api/setup/status`）：

- `encryption_key: false` → 未设置 `CONFIG_ENCRYPTION_KEY` 或仍为 dev 占位符
- `storage_upload: false` → 默认存储目标缺 Endpoint / R2 凭证，或在 Worker 上仍为经服务器中转

### 轮换 `CONFIG_ENCRYPTION_KEY` 后 presign 失败

密钥轮换后需在 Admin → 对象存储 **重新保存**各存储目标的 R2 凭证（会重新加密）。详见 [secrets.md](./secrets.md#config_encryption_key)。

若为 **非授权修改或怀疑密钥/D1 已泄露**，按事件响应处理（含撤销 R2 Token、轮换 `JWT_SECRET`）：[runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md)。

---

## 15. 典型开发工作流（三终端）

```bash
# 终端 1
pnpm dev:api

# 终端 2
pnpm --filter @mb-browser/core build   # core 有改动时
pnpm dev:admin

# 终端 3
pnpm dev:desktop
```

改 `packages/shared` 或 `packages/core` 后：

```bash
pnpm --filter @mb-browser/shared build   # 若改了 shared
pnpm --filter @mb-browser/core build
```

改 API migration 后：

```bash
pnpm migrate:local
# 重启 dev:api
```

---

## 16. CI

推送至 `main` / `master` 或 PR 时，GitHub Actions（`.github/workflows/ci.yml`）自动执行：

- `pnpm typecheck`
- `pnpm test`
- `pnpm build:cli`
- API / Admin / Desktop build

---

## 17. 下一步阅读

| 目标 | 文档 |
|------|------|
| 理解分层与禁止事项 | [development.md](./development.md) |
| API 路由详情 | [api.md](./api.md) |
| 架构决策记录 | [adr/README.md](./adr/README.md) |

---

*文档版本：与 ADR-004（主 CF + Direct R2）、ADR-005（JWT-only）、ADR-017（每设备会话）与用户管理对齐。*
