# 架构决策记录（ADR）

**ADR** 记录「为什么这样设计」，不是 API 手册或搭建步骤。

| 文档 | 用途 |
|------|------|
| [product.md](../product.md) | 产品边界、路线图 |
| [ARCHITECTURE.md](../../ARCHITECTURE.md) | 分层、D1/R2 数据布局 |
| [api.md](../api.md) | HTTP 路由与鉴权 |

**新增 ADR：** 复制 [000-template.md](./000-template.md) → 下一编号 → 更新下表与相关 ADR 的「修订 / 被修订」字段。

## 决策链（阅读顺序）

```text
001 core→cli→shell
002 外置 CloakBrowser
003 Admin JWT ──► 005 移除 API_TOKEN
004 主 CF + 直连 R2 ──► 008 单一 master R2 ──► 011 术语同构 ──► 012 D1 squashed schema ──► 015 增量 migration
006 增量 sync ◄──► 010 History 仅 Admin ──► 014 Browser 克隆（唯一 id） ──► 016 跨 OS portable auth
005 JWT-only ──► 017 每设备 / 每客户端会话
007 Browser 配置（代理/geo/审计）
008 备注/标签
009 分组（✅）
005 鉴权 ──► 018 Browser 归属/共享/共享池（已实施）
006 增量 sync ──► 020 Browser 扩展持久化（已实施：内容寻址单份拷贝走 R2，不进 profile，启动物化）
007 Browser 配置 ──► 021 代理内核（VLESS 等）与泄漏硬化（已实施：每 Browser 一端口/一进程）
017 每设备会话 ──► 023 GitHub OAuth 与试用账号（已实施）
021 代理内核与硬化 ──► 024 各平台锁定同一 Chromium 主版本（已实施）
004 主 CF + 直连 R2 / 015 增量 migration ──► 025 自建优先（Node + SQLite/PostgreSQL + 对象存储端口），CF 降为次选
025 自建优先 ──► 023 修订（Admin 同源托管在 /admin/，ADMIN_ORIGIN = 服务器自身地址）
```

## 索引

| ID | 标题 | 状态 | 备注 |
|----|------|------|------|
| [001](./001-core-cli-shell.md) | core → cli → shell 分层 | 已接受 | |
| [002](./002-cloakbrowser-external-window.md) | CloakBrowser 外置 OS 窗口 | 已接受 | |
| [003](./003-admin-user-auth.md) | Admin 用户鉴权（pure-admin + JWT） | 已接受 | §机器 API_TOKEN 由 005 废止 |
| [004](./004-master-cf-direct-r2.md) | 主 CF 配置 + 客户端直连 R2 | 已接受 | per-browser CF 由 008 废止；012 删列 |
| [005](./005-jwt-only-auth.md) | 仅 JWT 客户端鉴权 | 已接受 | 修订 003 |
| [006](./006-incremental-browser-sync.md) | 增量 sync + 版本 manifest | 已接受 | |
| [007](./007-browser-config.md) | Browser 配置（代理、geo、审计） | 已接受 | legacy `proxy_config` 由 012 移除 |
| [008](./008-browser-metadata-single-r2.md) | 备注/标签 + 单一 master R2 | 已接受 | 旧版术语双轨由 011 废止；`cloudflare_account_id` 由 012 删列 |
| [009](./009-browser-groups.md) | 浏览器分组 | 已接受 | D1 + Admin CRUD + metadata 选组 + Desktop |
| [010](./010-browser-history-admin-only.md) | History 仅 Admin 管理 | 已接受 | Admin API/UI ✅；Desktop History 已移除 |
| [011](./011-browser-terminology-isomorphism.md) | Browser 术语全同构 | 已接受 | 废止 008 旧版术语双轨 |
| [012](./012-d1-schema-squash.md) | D1 schema 合并与废弃列移除 | 已接受 | 0001 基线；增量见 015 |
| 013 | （编号空缺） | — | 从未使用：仓库历史中没有 013 号 ADR，也没有文档引用它；后续 ADR 不回填该编号 |
| [014](./014-browser-clone-unique-id.md) | Browser 克隆（唯一 id） | 已接受 | Admin + Desktop user clone ✅ |
| [015](./015-d1-incremental-after-squash.md) | Squash 基线之后恢复增量 D1 migration | 已接受 | 冻结 0001；0002 起重新递增；只追加 |
| [016](./016-cross-os-portable-auth.md) | 跨 OS 登录靠 portable storageState | 已接受 | 不依赖密文 Cookies |
| [017](./017-per-device-sessions.md) | 每设备 / 每客户端独立会话 | 已接受 | 替代 005 的全局单会话语义 |
| [018](./018-browser-ownership-and-shared-pool.md) | Browser 归属、共享与共享池 | 已接受 | owner + 使用级分享；NULL=共享池；留言走 `admin_messages`；已实施 |
| [019](./019-logging-and-diagnostics.md) | 日志与可诊断性（LogRecord v2 + traceId） | 已接受 | 已实施；外部聚合见 [log-aggregation runbook](../runbooks/log-aggregation.md) |
| [020](./020-browser-extension-persistence.md) | Browser 扩展持久化与分发 | 已接受 | 运行时注入不持久，故持久化到 R2；内容寻址单份拷贝 + MV3/key 规范化固定跨机 ID；migration `0010`；trust v1（`0013` 权限/风险 + allowlist 策略）已实施 |
| [021](./021-proxy-core-and-leak-hardening.md) | Browser 代理内核（VLESS 等）与泄漏硬化 | 已接受 | Chromium 不支持 VLESS，需本地内核翻译；每 Browser 一端口/一进程；WebRTC/DNS 硬化；失败即启动失败；修订：五种协议、带认证 SOCKS5 走内核、用户私有档案；已实施 |
| [022](./022-portable-package-license.md) | 导出包的服务端许可与硬约束 | 已接受 | 单 Browser 导出为独立应用；服务端签发启动授权并保管 DEK；strict 每次启动联网、lease 可配；包体 AES-256-GCM |
| [023](./023-github-oauth-and-trial-accounts.md) | GitHub OAuth 登录与试用账号 | 已接受 | GitHub 登录自动建待审批账号；服务端回调 + 一次性登录码 + PKCE；试用配额与到期；migration `0026`；API、Admin、Desktop 均已实施 |
| [024](./024-cloakbrowser-single-chromium-major.md) | 各平台锁定同一 Chromium 主版本 | 已接受 | 跨平台 profile 只能在主版本不低于写入方的浏览器上打开；当前全部锁定 145；Linux arm64 上游无签名走同源 SHA256SUMS + 本地 lock 哈希；升级见 runbook |
| [025](./025-self-host-first-deployment.md) | 自建优先的部署形态，Cloudflare 降为次选 | 已接受 | Node 入口 + SQLite / PostgreSQL；对象存储端口（内置 local / R2 适配器，其它存储按端口接入）；Desktop 可选服务器地址；`cloudflare_accounts` 改名为 `storage_targets`；CF 保留为官方试用环境；修订：客户端协议版本（`X-MB-Protocol`，426）、Node 服务端防护；已实施，部分真实环境待验证 |

## 按主题

### 基础架构

001 · 002 · 005

### 平台、鉴权与存储

003 · 004 · 008 · 011 · 012 · 015 · **017**（每设备 / 每客户端会话）· **023**（GitHub OAuth 与试用账号）· **025**（自建优先 + 客户端协议版本）

### 同步

006 · 010 · **014**（Admin + Desktop user clone ✅）· **016**（跨 OS portable auth）

### Browser 域（配置与元数据）

007 · 008 · 009 · **018**（归属/共享/共享池，已实施）· **020**（扩展持久化，已实施）· **021**（代理内核，已实施）· **022**（导出包许可）· **024**（各平台锁定同一 Chromium 主版本）

### 可观测性

**019**（日志模型 v2 + traceId，已实施）

## 实现状态速查

| ADR | 代码/Schema | 待办 |
|-----|-------------|------|
| 001–012 | ✅ | 0001 squash 基线（012）；增量见 015 |
| 015 | ✅ 规范 | 0002 起重新递增；当前最新 `0027_storage_targets.sql`，下一文件自 `0028_*.sql` 起；自 025 起 `migrations/` 与 `migrations-pg/` 成对提交 |
| 018 | ✅ | `0004`–`0008` + 全路由守卫 + 分享/转交 + 留言/回复/用户收件箱 + 全局操作日志 + 三端 |
| 019 | ✅ | `LogRecord v2` + traceId + API/IPC/renderer 边界；D1 0009 + Admin 筛选/时间线 + core/CLI/文件日志；log_persist_levels + runbook + 演练自动化；错误率告警 + 同步时长 + 可选诊断包上传 + 外部聚合 runbook |
| 020 | ✅ 三平台 | D1 `0010` + 规范化 API（MV3/key/zip-slip/同名替换）+ core 物化/注入 + Desktop 扩展面板 + R2/本地缓存 GC；已在三平台 E2E 验证 |
| 021 | ✅ | `proxy_profiles`（endpoint / core）+ 每 Browser 一内核进程与端口 + WebRTC/DNS 硬化 + 失败即启动失败；完整 Admin/API/D1→Desktop E2E 覆盖；mihomo 运行时 hash + `check:binaries` 供应链硬化完成；DNS 默认 DoH/预检、geo 多 provider 并发 + 超时/重试、WebRTC 回归脚本、扩展 + VLESS 组合冒烟、`0012` 失效模板清理已实施；仅手动单节点设置，不做订阅导入/自动更新 |
| 022 | ✅ | `0014` 许可表 + `0020`/`0023`–`0025` 启动确认 / nonce 幂等 / 快照；strict 每次启动联网授权；lease 服务端契约保留，v1 导出客户端未实现离线租约，导出入口拒绝 lease |
| 023 | ✅ | `0026` OAuth 身份与试用字段；服务端回调 + 一次性登录码 + PKCE；API、Admin、Desktop 均已实施 |
| 024 | ✅ | `scripts/binaries.lock.json` 各平台同一主版本（当前 145）+ 单测约束；Linux arm64 走 SHA256SUMS + lock 哈希 |
| 025 | ✅ | `apps/server` Node 入口 + SQLite / PostgreSQL（`migrations-pg/`）+ 对象存储端口；`0027` 改名 `storage_targets`；Admin 同源 `/admin/`；客户端协议版本门禁（426）；待真实环境验证：Cloudflare 部署冒烟、compose 两种 profile、Windows 原生运行、Desktop E2E |

## 废止与修订关系

| 被影响 ADR | 决策者 | 说明 |
|------------|--------|------|
| 003 §API_TOKEN | 005 | 机器令牌路径删除 |
| 004 §per-browser R2 | 008 | 单一 default account |
| 008 §单一 master R2 | 025 | 改为默认存储目标（`storage_targets.is_default`），存储不限 R2 |
| 008 旧版术语双轨 | 011 | 全栈 browser |
| 008 §2 `cloudflare_account_id` | 012 | 列删除 |
| 007 §2 `proxy_config` | 012 | 列删除 |
| 012 §1「升级须重置 D1」 | 015 | 仅 012 落地窗口；之后增量 apply |
| 004 §存储限定 R2 | 025 | 对象存储改为端口，内置 local / R2 适配器；`cloudflare_accounts` → `storage_targets` |
| 015 §单套迁移 | 025 | SQLite / PostgreSQL 迁移成对维护 |
| 023 §Admin 回跳来源 | 025 | Admin 同源托管在 `/admin/`（Cloudflare 不再用 Pages），`ADMIN_ORIGIN` 填服务器自身地址 |
