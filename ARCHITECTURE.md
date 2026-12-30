# Architecture Overview

> 本文档帮助开发者快速理解本仓库架构，随代码演进更新。
> 现行用法见 [README.md](./README.md)，决策原因见 [docs/adr/](./docs/adr/README.md)，产品定位见 [docs/product.md](./docs/product.md)。

**项目画像**：MB Browser 是多浏览器实例持久化控制平台，自建优先（`apps/server` Node 服务端，SQLite / PostgreSQL + 本机目录），Cloudflare（Worker + D1 + R2）为次选（ADR-025）。每套浏览器环境（Cookie、LocalStorage 等）持久化在对象存储，元数据在数据库；浏览器扩展按内容寻址单独存放（`extensions/<sha256>.zip`，[ADR-020](./docs/adr/020-browser-extension-persistence.md)）；操作员通过 Desktop 或 Admin 管理，实际浏览由 **CloakBrowser 在独立 OS 窗口**运行，Electron 只是控制面板。

**使用面**：操作员（Desktop 启停/同步）、管理员（Admin 标签/分组/History/监控/日志）、自动化（CLI）、第三方系统（REST + JWT）。

## 1. Project Structure

```text
mb-browser/
├── apps/
│   ├── api/          # API 应用（Hono 路由、中间件、迁移、预签名）+ Cloudflare 入口 worker.ts
│   ├── server/       # 自建 Node 入口（首选）：SQLite / PostgreSQL 适配、本地目录 ObjectStore 适配器、计划任务、优雅退出
│   ├── desktop/      # Electron：main / preload / renderer
│   ├── standalone/   # 导出包 Windows 薄壳（ADR-022；main + tray + 启动状态窗）
│   └── admin/        # pure-admin-thin + mbbrowser 业务模块（由 API 服务端同源托管在 /admin/）
├── packages/
│   ├── core/         # 领域逻辑唯一实现：ApiClient、同步、生命周期、设置
│   ├── shared/       # 类型、API_ROUTES、locale、logger 等纯契约
│   ├── cli/          # mb-browser 终端入口
│   └── wrangler-kit/ # CF 引导、deploy-check、put-secrets、reset-password
├── docs/             # 现行说明：product / api / security / deployment / adr / runbooks
├── scripts/          # 开发辅助：dev-desktop-with-api、R2 直连验证、Linux 依赖
└── .github/workflows # CI（ci.yml，三平台矩阵）、Desktop 发版（release.yml）、E2E（e2e.yml），见 §6
```

| 想改什么 | 去哪里 |
|----------|--------|
| API、同步、锁、生命周期、设置读写 | `packages/core/src` |
| API 路由 / 数据库 / 对象存储 / 定时任务 | `apps/api/src`（应用 `app.ts`；Cloudflare 入口 `worker.ts`） |
| 自建 Node 服务端（SQLite 或 PostgreSQL + 本地存储，首选部署形态） | `apps/server/src`（入口 `main.ts`，ADR-025） |
| 桌面 UI、IPC、Electron 适配 | `apps/desktop/src/{main,preload,renderer}` |
| Admin 页面与表单 | `apps/admin/src/views/mbbrowser`、`src/api` |
| 跨端类型 / 路由常量 | `packages/shared/src` |
| DB schema | `apps/api/migrations/0001_schema.sql` + 增量 `0002+`；PostgreSQL 成对目录 `apps/api/migrations-pg/`（同名文件，`schema-parity.test.ts` 校验） |

## 2. High-Level System Diagram

```text
Desktop（Electron 控制面板）        Admin（Web，同源 /admin/）      CLI / 第三方
        │ main 直接 import core            │ HTTP                  │ HTTP
        ▼                                 ▼                        ▼
  @mb-browser/core ─── HTTP（X-MB-Protocol）──►  apps/api Hono 应用（app.ts）
        │                                     ┌──────────┴──────────┐
        ▼                            apps/server（Node，首选）      worker.ts（Cloudflare，次选）
  CloakBrowser（独立 OS 窗口）          DB 端口：SQLite / PostgreSQL     DB 端口：D1
                                     ObjectStore：本机目录             ObjectStore：R2
                                     上传方式：仅 proxy                上传方式：proxy / direct（预签名直连 R2）
```

分层优先级：

```text
core  →  cli  →  shells (desktop / admin)
```

| 层 | 包 / 应用 | 职责 |
|----|-----------|------|
| **core** | `@mb-browser/core` | API 客户端、同步、设置、Browser 生命周期（锁、心跳、同步代理） |
| **cli** | `@mb-browser/cli` | 终端入口：login / logout、settings、browsers（含 config / metadata / batch / export-package 子命令）、browser-tags、api test |
| **shell** | `apps/desktop`、`apps/admin` | 仅 UI + IPC；**不重复** browser / API / sync 逻辑 |
| **api** | `apps/api` | Hono 应用（数据库 + 对象存储端口）；服务端，不是「壳」 |
| **server** | `apps/server` | 自建运行入口：把 `app.ts` 装配到 SQLite（默认）或 PostgreSQL（`MB_DATABASE_URL`）+ 本地目录；只做适配，不写业务规则 |

依赖方向：

```text
desktop(main) ─┐
cli ───────────┼─► core ─► shared
               │
admin ─────────┘        admin ──HTTP──► API（apps/server 或 Worker）─► shared
```

**硬边界**：`core` 不得依赖 `desktop` / `admin` / `electron`；`apps/desktop` renderer 不得 import `@mb-browser/core`（会打入 Node API，打包后白屏），业务经 IPC → main → core，纯类型/纯函数用 `@mb-browser/shared`。

## 3. Core Components

### Desktop（`apps/desktop`）

Electron 36 + electron-vite；Vue 3 + UnoCSS + Pinia + vue-router + vue-i18n。CloakBrowser 在独立 OS 窗口运行，Desktop 只负责控制与同步。

```text
main
  ├─ browser-manager        # 运行中实例聚合、托盘刷新
  ├─ cloak-browser-launcher # BrowserLauncher 适配器
  ├─ ipc/handlers + auth    # renderer ⇄ core 的唯一通道；全部经 ipc/secure-handle 校验 sender frame
  ├─ settings-store         # ~/.mb-browser/settings.json（core 文件存储；原子写 0600、损坏保留现场、machine-id 独立文件）；apiBaseUrl = 用户经「服务器地址」选择的自建服务器（`serverUrl`）或构建期地址，不读也不写文件里 CLI 的值；令牌绑定签发它的服务器（`sessionApiBaseUrl`），地址不一致时不发送（core `createDesktopSettingsStore`，ADR-025）
  ├─ app-menu / tray / window-manager / app-shutdown
  └─ runtime-holder         # 共享 MbRuntimeHolder（JWT refresh + API）

preload/index.ts            # contextBridge → window.mbBrowser（窄 API；sandbox 下输出 CJS index.cjs）
renderer                    # HomeView / LoginView、stores、locales（zh / en）
```

- 启动/停止走 `BrowserController`：同步锁 → 冲突检测 → 拉取 → 准备目录（跨 OS 登录态）→ 磁盘预检（查的是拉取后的目录；硬崩溃留下的 `exit_type` 先修正再查）→ **扩展物化**（下载 zip → sha 校验 → 解包到 `<browsersRoot>/.mb-extensions/<sha256>/`，注入 `--load-extension`，ADR-020）→ 解析代理 / geo → CloakBrowser 启动；Stop 触发上传。`launchBrowser` 解析启动配置失败即中止（`launch_config_failed`），不退回无代理配置。`browserId` 在拼本地路径前校验为单个安全路径段。启动链错误（代理内核、geo、二进制校验、Session 预检）带 `LAUNCH_ERROR_CODES`（shared）里的稳定 code 经 IPC 透传，renderer 逐码给出文案（内核启动失败与 geo 失败另附技术详情，内核日志尾部由 `startProxyCore` 的内存环形缓冲提供）；未知错误在通用提示后附截断并去掉凭据的原始信息。
- 同步锁：启动 acquire（TTL 600s，服务端限幅 30–3600s）；`SyncLockKeeper`（`packages/core/src/sync/lock-keeper.ts`）从 acquire 起每 30s `renewOnly` 续期，覆盖拉取、运行与 Stop 上传，上传结束后由它释放（独立于心跳）；强制上传 / 「保留云端」同样用它。`lock_lost` 时 abort 上传（不 push）、停止周期上传并标记实例。
- 启停防重入：同一 Browser 的 start / forceUpload / 冲突处置 / 分叉在 controller 内串行；Stop 幂等（重复 Stop 与 `syncAgent.stop()` 返回同一个进行中的 Promise，应用退出时 `stopAllInstances` 因此真正等上传结束）；「跳过同步」放弃实例期间到达的任何 Stop 都返回同一个放弃流程，不再重新上传；启动中 Stop 取消启动并回滚（关浏览器、清定时器、释放锁，不上传，`start_cancelled`）；等待实例移除超时只报错不删实例。锁与实例行绑定 JWT 用户，acquire / renew / release 是带条件的单条 SQL；push / 对象 / bundle 写入要求持锁，head 用对象存储条件写推进。
- 代理（ADR-021 及修订）：节点链接解析 / 字段白名单 / mihomo 出站转换在 shared `proxy-nodes.ts`（VLESS / VMess / Trojan / Shadowsocks / Hysteria2；Admin、API、core 共用）。core 档案与**带认证的 SOCKS5**（档案或自定义代理，`socks5UpstreamForEndpoint`）都经每 Browser 一个的本地 mihomo；Desktop 启动、导出包启动、测试三条路径一致。
- 诊断（ADR-021 修订）：设置面板「本机运行环境」经 `runtime:status` 复用启动链的内核文件校验（desktop main `inspectProxyCoreBinary` / `inspectCloakBrowserBinary`）；配置面板「测试代理」经 `browsers:proxy-test` → core `testBrowserProxyProfile`（未绑定档案时测已保存的自定义代理），临时内核目录 `<browsersRoot>/.mb-proxy-core/test-<uuid>/`，分阶段（内核文件 / 内核启动 / 连接节点 / 出口查询）返回结果。私有代理档案经 `proxy-profiles:get|create|update|delete` IPC 透传 core `ApiClient`。
- 同步排除：manifest、全量 bundle 打包 / 解包共用 `shouldExcludeBrowserSyncPath`；代理内核运行目录在 `<browsersRoot>/.mb-proxy-core/<instanceId>/`，不在 browserDir 内（配置含凭据，不得进同步）。
- 拉取失败（读 head、下载 bundle / 对象、对账）一律中止启动（`sync_pull_failed`），不以空白或陈旧 profile 继续。同样中止的还有：`storage-state.json` 下载失败（404 除外；跨 OS 时先下载成功再隔离 Cookie）、遗留 bundle 解包失败、本地影子读不了、bundle 为准的 head 与 bundle 的 `syncVersion` 标记不一致。
- 接管握手：B 请求 → 服务端记录 → A 轮询弹窗/系统通知 → A 同意后自行关闭上传 → B 自动拉起；A 离线时 B/Admin 可 force。
- 系统通知：`system-notifications.ts` 统一入口（接管 + 收件箱共用）；主进程 `inbox-watcher.ts` 登录后每 30s 拉未读回复，新回复弹系统通知并通过 `inbox:unread` 更新顶栏徽标；点击通知聚焦窗口并发 `inbox:open` 打开收件箱。E2E 下禁用 watcher。
- 单实例：`main/index.ts` 在设置 userData 之后 `requestSingleInstanceLock()`，第二个进程直接 `app.exit(0)`，已有进程在 `second-instance` 中 `showMainWindow()`（后台模式下重新创建窗口）。E2E harness 为每个 fixture 指定独立 userData（`MB_BROWSER_E2E_USER_DATA_PATH`），不与本机已安装的 Desktop 抢锁。
- 第三方登录（ADR-023）：`auth:oauth-login` 调 core `startOAuthLogin`，主进程只提供 `openExternal`（仅允许当前 API 源下的 OAuth start 地址，`main/oauth-external.ts`）并保证同一时间一个流程；`auth:oauth-cancel` 中止。成功后与口令登录共用同一段落盘逻辑（`applyLoginSession`），并把主窗口拉回前台。
- 登出：
  - **主动登出**：有运行中 Browser 时主进程拒绝（`instances_running`），renderer 弹确认，确认后按关闭面板的顺序停止并同步全部 Browser。随后调用 `ApiClient.logout()` 撤销服务端会话，失败不阻塞本地清理。
  - **会话过期**：只清本地 token，运行中 Browser 保持打开；用另一账号重新登录时，先放弃旧实例（不上传）。401 只清「发出该请求时用的那个会话」：保留实例的心跳 / 续锁在重新登录之后才返回的 401 不会清掉新会话。token 到期时间按本机时钟记（收到时刻 + `exp - iat`），刷新与登录态判断不受本机与服务端时钟差影响。
  - **复位**：登出与会话过期都会调用 `browser` store 的 `resetOnLogout()`，清列表、冲突与接管轮询。
  - Admin 主动登出、CLI `logout` 也会先撤销服务端会话。
- 后台运行：关闭控制面板先停止/同步 Browser，再销毁窗口但保留托盘 + watcher；`window-all-closed` 在 background 模式不退出。停止 / 同步进行中再次点关闭会被忽略；退出因仍有实例未停止而被拒时窗口保留。系统关机 / 注销时（Windows `query-session-end` / `session-end`，Linux / macOS `powerMonitor` 的 `shutdown`）有运行中 Browser 则请求系统稍等并走同一退出流程（待 Windows 实机验证）。设置「开机启动」后 Windows 以 `--background`、macOS 以 `openAsHidden` 后台启动。
- 收件箱：渲染进程 `InboxDialog` 展示线程 / Admin 回复；打开时 `read-all` 清除未读。
- 冲突处置：本地脏 + head 前进时三选「保留云端 / 保留本机 / 分叉为副本」；保留本机走 `?force=1` full 推送，保留云端 pull 后按 manifest 清理本地多余文件。
- IPC 契约：`browsers:launch/stop/force-upload`、`takeover:*`、`browsers:resolve-sync-conflict` 返回 `{ ok, data } | { ok:false, code, message, conflict? }`。
- Session 恢复依赖 Native Chromium `--restore-last-session` + `.mb-profile-format` 校验；格式过期丢弃旧 profile。
- 退出先走 graceful shutdown，完成 Stop/同步。

### Standalone（`apps/standalone`）

ADR-022：单 Browser 导出后的 Windows 薄壳。无登录/无同步/无 renderer 构建（启动期只有一个内联 data URL 的状态窗：显示许可校验 / 重试 / 解密等阶段，浏览器打开后自动关闭；关窗 = 取消启动，与托盘 Quit 一样等启动完成后走正常关闭。它是进程里唯一的 Electron 窗口，`window-all-closed` 必须注册空监听，否则它一关应用就会退出）；启动前向许可服务申请授权，解包 `data/.payload`，退出时重新加密。许可公钥与许可服务 origin 构建期注入，打包后不接受环境变量覆盖；manifest 的 `serverUrl` 须与注入 origin 同源（取值逻辑在 core `package/shell-config.ts`）。组装见 [runbook](./docs/runbooks/standalone-package.md)。

### Admin（`apps/admin`）

pure-admin-thin + Vue 3 + Element Plus + Pinia + vue-i18n。`src/views/mbbrowser` 承载业务页：

| 路由 | 用途 |
|------|------|
| `/mbbrowser/setup` | 系统就绪检查（默认落地页） |
| `/mbbrowser/storage` | 对象存储目标（存储目标 / 上传方式） |
| `/mbbrowser/users` | 用户管理：创建、角色 / 状态、重置密码、删除 |
| `/mbbrowser/proxy-profiles` | 代理档案（ADR-021）：endpoint / core 节点配置 |
| `/mbbrowser/browser-groups` / `browser-tags` / `geo-templates` | 词表与模板 CRUD |
| `/mbbrowser/browsers` | 元数据、配置、History、Clone、归属分配 |
| `/mbbrowser/messages` | 用户留言收件箱 + 回复（ADR-018；列表加载 + 60s 刷新） |
| `/mbbrowser/audit` | 全局操作日志：归属 / 分享 / 生命周期 + 元数据 + 配置 + 同步 / 锁 / 接管（ADR-018；含已删除 Browser 快照） |
| `/mbbrowser/package-licenses` | 导出许可：列表、激活/启动记录、吊销、重置机器（ADR-022） |
| `/mbbrowser/instances` / `metrics` / `logs` | 监控、指标、服务端热日志（`app_logs`） |

Admin 与 API 同源：`pnpm build:admin`（`scripts/build-admin.mjs`）以 base `/admin/`、空 `VITE_API_BASE_URL`、hash 路由构建到 `apps/admin/dist-mounted/admin/`，自建服务端与 Worker 静态资源都挂在 `/admin/`（`/admin` 重定向到 `/admin/`）；安全响应头唯一来源 `packages/shared/src/admin-headers.ts`（`ADMIN_SECURITY_HEADERS`）。Admin 不嵌入 `BrowserController`。

### API 应用（`apps/api`）与运行入口

Hono 应用本体在 `src/app.ts`，不引用任何运行时。由两个入口装配（ADR-025）：

- `apps/server`（自建，首选）：
  - 数据库：默认 `node:sqlite` 适配 D1 形状；设 `MB_DATABASE_URL` 时用 node-postgres 连接池 + `src/adapters/pg-d1.ts`（同为 D1 形状）。启动时自动迁移（`migrations/` 或 `migrations-pg/`）。
  - 本地目录实现 `ObjectStore` 端口。
  - 进程内实现 `waitUntil` 与计划任务。
  - 对端 IP 取 socket 地址，`MB_TRUST_PROXY=n` 时取 `X-Forwarded-For` 倒数第 n 项（仅当连接来自 `MB_TRUSTED_PROXIES` 内的地址）。
  - 同源托管 Admin 静态页（`/admin/`，`src/admin-static.ts`）；`pnpm build:selfhost` 产出可整体拷贝的 `dist/`，`Dockerfile` 与 `deploy/compose.yaml` 基于它。
- `src/worker.ts`（Cloudflare，次选 / 官方试用）：D1 / R2 绑定，cron 触发，对端 IP 取 `CF-Connecting-IP`。

两个入口都把对端 IP 注入为 `env.CLIENT_IP`，业务代码只经 `resolveClientIp` 读取，不读平台专属头。

**Node 服务端防护**（Cloudflare 边缘自带的保护，自建要自己补，`apps/server/src`）：
- 请求体上限（`body-limit.ts`）：同步对象 / 暂存 / 扩展 / 诊断包上传受 `MB_MAX_UPLOAD_BYTES`（默认 4 GiB）限制，其余请求固定 16 MiB；超限 413 `payload_too_large`，分块传输边读边计数。
- 单请求时限 `MB_REQUEST_TIMEOUT_MS`（默认 1 小时，0 = 不限）。
- 只有来自 `MB_TRUSTED_PROXIES`（默认回环 + 私有网段 + 链路本地 + 100.64/10；`any` = 全信）的连接才采信 `X-Forwarded-For`，防止伪造 IP 绕过登录限流。
- `ENVIRONMENT=local` 会用仓库公开的开发密钥与默认 admin 口令，只允许监听回环地址（默认 127.0.0.1，否则拒绝启动）；非 local 缺 `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` 拒绝启动。
- 本机目录存储没有预签名能力：注入 `STORAGE_LOCAL`，保存 `direct` 存储目标返回 400 `storage_direct_unsupported`，Setup 的 `storage_upload` 检查报错。

**客户端协议门禁**：客户端带请求头 `X-MB-Protocol`（shared `API_PROTOCOL_VERSION = 2`），服务端要求 `client` audience 不低于 `MIN_CLIENT_PROTOCOL_VERSION = 2`（`lib/client-protocol.ts`）。
- 登录 / refresh / OAuth exchange（消费登录码之前）及已登录请求缺头或版本过低 → 426 `client_upgrade_required`；`admin` audience 不检查（Admin 与服务端同一份产物）；`/api/auth/logout` 豁免，旧客户端也能登出。
- 不兼容的接口变化时两个常量一起加 1。Desktop 0.3.0 与服务端必须一起升级，不兼容 0.2.x。
- Desktop 收到 426 显示常驻「需要升级」横幅（构建配置了 Release 仓库时带下载按钮），切换服务器后撤销。

**对象存储端口**（ADR-025 修订）：业务代码只经 `env.STORAGE: ObjectStore`（`src/ports/object-store.ts`）读写对象，lib / 路由里没有任何 R2 类型。
- 内置适配器：`src/adapters/r2-object-store.ts`（Worker）、`apps/server/src/fs-object-store.ts`（本地目录）。
- 测试用 `src/test/mock-object-store.ts`（内存）。
- 三者语义由同一套契约测试 `src/ports/object-store.contract.ts` 保证。新存储实现端口并通过契约即可接入。

**数据库备份端口**：`env.DB_BACKUP: DatabaseBackup`（`src/ports/database-backup.ts`），调用方只经 `lib/database-backup.ts`。
- 默认（Worker）：白名单表逐页导出 JSON → `backups/d1/`。
- 自建 SQLite：`apps/server/src/sqlite-backup.ts`，`VACUUM INTO` 整库快照 → `backups/sqlite/<时间戳>/`（`manifest.json` 为 `ok:true` 才算完成）；清理时始终保留最新一份完成的备份；恢复用 `main.js restore --list` / `restore latest`（先停服务）。忘记口令用 `main.js reset-password <username>`（可在运行中执行）。
- 自建 PostgreSQL：备份交给 `pg_dump` / 托管快照，注入的实现明确返回「外部管理」（`apps/server/src/runtime.ts` 的 `externalPgBackup`）。
- 两种实现共用 `D1_BACKUP_EXCLUDED`（会话、令牌等不进备份）和 30 天保留期。

**SQL 方言**（ADR-025 §3）：业务 SQL 只写 SQLite 与 PostgreSQL 都接受的写法（时间由应用绑定、`ON CONFLICT`、`CASE` 代替标量 MIN/MAX、不用 rowid）；PostgreSQL 适配负责 `?` → `$N`、参数类型标注、混写别名加引号、结果类型与约束报文对齐 D1。API 测试在 SQLite 与 PGlite 上各跑一遍（`test` / `test:pg`）。

中间件顺序固定：

```text
cors（expose X-Request-Id）
→ requestContext（traceId + 请求级 logger）
→ logPersist（/api/*、/login、/refresh-token）
→ accessLog（/api/*、/login、/refresh-token）
→ auth（JWT）
→ 路由
→ onError（未捕获异常兜底）
```

- `requestContext` 复用合法 `X-Request-Id`，否则生成；响应头与错误体返回 `traceId`。
- 日志模型见 [ADR-019](./docs/adr/019-logging-and-diagnostics.md)；已实施，排障见 [docs/runbooks/logging.md](./docs/runbooks/logging.md)，外部聚合见 [docs/runbooks/log-aggregation.md](./docs/runbooks/log-aggregation.md)。

路由分组（完整列表见 [docs/api.md](./docs/api.md)）：

| 前缀 | 内容 |
|------|------|
| `/health`、`/api/setup/*` | `/health` 公开健康检查；`/api/setup/status` 搭建检查清单（仅 admin） |
| `/login`、`/refresh-token`、`/api/auth/*` | pure-admin 登录 / 刷新 / me / logout / change-password |
| `/api/auth/oauth/*` | 第三方登录（ADR-023）：providers / start / callback / exchange 公开（state、一次性登录码 + PKCE 自证）；link / identities 需 JWT。提供方适配器在 `lib/oauth-providers.ts`，流程与账号在 `lib/oauth-flow.ts` |
| `/api/me/preferences` | 用户 UI 偏好（theme / color / locale） |
| `/api/me/inbox` | 用户收件箱 / 未读数 / 标记已读（ADR-018） |
| `/api/client/logs` | Desktop 诊断包上传（默认关闭，用户显式同意；20 MB / 5 次每日） |
| `/api/browsers*` | Browser CRUD、metadata、config、clone、data、sync；归属 / 分享 / 留言（ADR-018） |
| `/api/browser-tags`、`/api/browser-groups` | 用户侧标签/分组查询 |
| `/api/geo-lookup-templates` | 启动链读取 geo 查询模板（默认 / 按 id） |
| `/api/proxy-profiles` | 代理档案（ADR-021）：列表；团队档案 admin CRUD 与分配；用户私有档案本人 CRUD |
| `/api/instances` | 心跳与实例列表（非 Admin 按可见 Browser 过滤；`limit` 默认 200 / 上限 500） |
| `/api/sync/*` | 同步锁 acquire（含 `renewOnly`）/ release / status / force-release |
| `/api/browsers/:id/takeover*` | 接管握手：request / pending / latest / decision / force |
| `/api/admin/locks` | Admin 云端锁可视化（holder + stale） |
| `/api/admin/messages` | 用户留言收件箱 + 回复（ADR-018） |
| `/api/admin/audit` | 全局操作日志：归属 / 元数据 / 配置 / 同步（ADR-018） |
| `/api/admin/client-logs` | Desktop 诊断包列表 / 下载（对象存储，保留 30 天） |
| `/api/package-licenses/*` | 导出包公开许可：启动授权（license key 自证，无 JWT；ADR-022） |
| `/api/browsers/:id/package-licenses` | owner/admin 为自己可管理的 Browser 签发导出许可；`…/:licenseId/abandon` 撤销导出失败的未激活许可（ADR-022） |
| `/api/admin/package-licenses/*` | 导出包许可管理：列表 / 吊销 / 重置机器 / 激活与启动记录（ADR-022） |
| `/api/admin/*` | 用户、settings、存储目标（`storage-targets`）、标签/分组、History、日志、指标、运维、归属分配 |

### core（`packages/core`）

单一事实来源，主要模块：

| 目录 | 职责 |
|------|------|
| `api/client.ts` | REST 客户端（每个请求带 `X-MB-Protocol`） |
| `net/retry.ts` | 临时网络故障的退避重试：网络错误与 `408/429/502/503/504` 按 1/2/3/5/5s（±20%）重试，只用于 GET 与声明幂等的写（`stopped` 心跳、抢锁、释放锁、凭证、对象 / 暂存上传、R2 预签名传输、push）；Stop 的 signal 贯穿上传链路，中止后不再重发；服务端对重复 push 已是 head 的版本幂等返回，客户端重试失败后复查 head；续期与周期心跳不重试；导出包 `activate` 在服务端按 nonce 幂等（迁移 `0023`）后同样重试；Admin 序列缩短为 1/2s；`onNetworkRetry` 供 Desktop 显示重试提示 |
| `sync/` | manifest、版本同步、本地影子、排除路径、策略常量 |
| `browser/` | `BrowserController`、`BrowserLauncher`、profile 格式、会话恢复、跨 OS 认证 |
| `package/` | ADR-022 导出包：按文件加密、离线启动、许可客户端、导出编排 |
| `platform/` | 平台支持检测、机器指纹（许可绑定） |
| `auth/` | 登录与 refresh 控制器；`oauth-login.ts` 为 Desktop 第三方登录（ADR-023：127.0.0.1 回环监听 + state + PKCE，`openExternal` 与监听器可注入） |
| `settings/` | 文件设置存储、machine id、locale |
| `runtime/` | `MbRuntimeHolder` |
| `geo/` | geo 解析与代理探测 |

### CLI（`packages/cli`）

`bin.ts` 手写子命令分发；命令：`help`、`version`、`login`、`logout`、`settings show|set`、`browsers list|create|owner|share|transfer|shares|unshare|audit|message|batch|export-package`、`browsers config <id> get|set|audit`、`browsers metadata <id> get|set|audit`、`browser-tags list`、`api test`。默认不装进 PATH，仓库根用 `pnpm build:cli && pnpm cli <cmd>`。

### shared（`packages/shared`）

类型、`API_ROUTES`、locale、logger、metrics、setup / preferences 契约。新增 API 先补类型与路由常量，再实现服务端路由与客户端。

### wrangler-kit（`packages/wrangler-kit`）

`bootstrap`（创建 D1/R2）、`deploy-check`、`put-secrets`、`put-license-secrets`、`reset-password`。`reset-password` 与自建的 `main.js reset-password` 共用 `@mb-browser/api/admin-kit`（`lib/password-reset.ts` 的语句清单是唯一真源，不引用 Worker 全局类型）：自建经 D1 接口执行，Cloudflare 渲染成临时 SQL 文件交给 `wrangler d1 execute --file`。上传脚本先 `wrangler secret list`，已存在的 secret 默认跳过，`--rotate <NAME>` 才覆盖；决策逻辑在纯函数 `secret-plan.ts`，有 vitest 单测，纳入根 `pnpm test`。

## 4. Data Stores

### 数据库

自建默认 SQLite（`<MB_DATA_DIR>/mb-browser.sqlite`），设 `MB_DATABASE_URL` 用 PostgreSQL；Cloudflare 为 D1（`mb-browser-db`）。三者表结构相同：

| 域 | 表 |
|----|----|
| 账号与会话 | `users`（`status`：`active \| pending \| disabled`；`trial_expires_at` 非空即试用账号，ADR-023）、`user_identities`（第三方身份 → 账号，`UNIQUE(provider, provider_user_id)`，ADR-023）、`refresh_tokens`、`sessions`、`user_preferences` |
| 平台配置 | `app_settings`、`storage_targets`（客户端访问对象存储的方式：`direct` 预签名直传 / `proxy` 经服务端中转，ADR-025）、`geo_lookup_templates`、`proxy_profiles`（ADR-021；配置加密落库，`browsers.proxy_profile_id` 引用） |
| Browser | `browsers`、`browser_groups`、`browser_tag_definitions`、`browser_tag_assignments`、`browser_shares`、`browser_extensions`、`proxy_profiles`（`owner_user_id` 非空为用户私有档案）、`proxy_profile_grants`（团队档案分配） |
| 导出许可（ADR-022） | `package_licenses`、`package_license_activations`、`package_license_launches`（`request_nonce` 唯一，activate 按 nonce 幂等；签发时的次数上限 / 到期快照与 `replayed_at` 供重放） |
| 运行时 | `oauth_flows`（ADR-023：OAuth state 10 分钟 / 一次性登录码 60 秒，只存登录码的 SHA-256；不备份，每日清理过期行）、`instances`（`user_id`）、`sync_locks`（`holder_user_id`、`renewed_at`；Admin 恢复 / 克隆 / 手动快照期间由服务端以 `server:<op>:<uuid>` + `@server` 持有）、`sync_lock_revocations`（管理员强制释放 / 强制接管与删锁同事务写入，续期按实例判定 `lock_revoked`，保留 7 天）、`sync_log`、`takeover_requests`；每日 Cron 清理：心跳 >24h 的 running 置 stopped、停止 >30 天删除、`sync_log` / `takeover_requests` 按 `runtime_retention_days`（默认 180）删除，审计表不删 |
| 审计 / 历史 | `browser_config_audit`、`browser_metadata_audit`、`browser_access_audit`、`browser_snapshots`、`admin_messages` |
| 运维 | `app_logs`、`rate_limit_buckets`、`login_lockouts` |

`app_logs` 自 `0009` 起增加 `event/trace_id/user_id/instance_id/route/status/duration_ms/err_json`，热库 45 天、对象存储月归档 12 个月（ADR-019）；归档水位线 `app_settings.app_logs_archived_through`；归档后行留在热库并标记 `archived_at`（迁移 `0019`），只修剪已归档且超过 45 天的行。

`0001_schema.sql` 为冻结基线（ADR-012），之后只追加增量迁移（ADR-015）。自建服务端启动时自动迁移；D1 用 `pnpm migrate:local`（`dev:api`）/ `pnpm migrate:remote`（生产，禁止常规 wipe）。0.3.0 的 `0027` 把 `cloudflare_accounts` 改名为 `storage_targets`，之后不能回滚到 0.2.x。

### 对象存储

自建为本机目录（`<MB_DATA_DIR>/storage`，`MB_STORAGE_DIR` 可改）；Cloudflare 为 R2（`mb-browsers`）。key 布局相同：

```text
browsers/{browserId}/
  bundle.tar.gz                 # 全量物化包（History 快照来源；customMetadata.syncVersion 标记对应版本）。只由服务端写入，且仅当 head 仍是该版本
  bundle-staging/{versionId}.tar.gz  # 全量上传暂存，push（head CAS）成功后提升；服务端物化的中间产物为 materialize-{versionId}.tar.gz
  storage-state-staging/{versionId}.json  # 随版本暂存的 storage-state，push 成功后提升
  manifest.json
  storage-state.json
  sync/head.json                # 最新版本指针
  sync/versions/{versionId}.json
  sync/objects/{aa}/{bb}/{hash}
  snapshots/{snapshotId}.tar.gz
extensions/{sha256}.zip         # ADR-020：规范化后的扩展包（内容寻址，多 Browser 共享一份）
extensions-staging/{browserId}/{originalSha256}.zip  # 上传暂存，commit 后删除
backups/d1/{iso}/...            # Worker：表级 JSON 日备
backups/sqlite/{iso}/{mb-browser.sqlite.gz,manifest.json}  # 自建：SQLite 整库快照
backups/logs/{yyyyMm}...
client-logs/{yyyyMMdd}/{userId}/{ts}-{rand}.zip   # 用户同意的诊断包，30 天
```

本机目录适配器（`apps/server/src/fs-object-store.ts`）每个 key 一个目录：`.mbdata-<version>` 是正文（写好后不再改动），`.mbobj` 是指向当前版本的小指针；正文 fsync → rename，再 fsync 并 rename 替换指针，断电后要么旧对象、要么完整的新对象。因此它不能当普通文件树浏览或挑文件恢复，备份要整卷（`MB_DATA_DIR`）做。只支持单进程。

**全量同步**除 `bundle.tar.gz` 外，也会把 manifest 中所有文件写入 `sync/objects`，为后续增量 delta 的物化与全量拉取时的对账提供基线对象（有意冗余：稳定性优先）。全量拉取以 bundle 为种子、以 head manifest 为准。

### 本地数据

| 数据 | 位置 |
|------|------|
| Desktop / CLI 设置 | `~/.mb-browser/settings.json` |
| CLI 会话 | `~/.mb-browser/cli-session.json`（不与 Desktop 共用） |
| Browser 用户数据目录 | Desktop `userData/browsers/{id}` |
| 本地同步影子 | `{browserDir}/.mb-sync-state.json` |

## 5. External Integrations

| 集成 | 用途 | 接入方式 |
|------|------|----------|
| SQLite / PostgreSQL / 本机目录 | 自建：元数据、大文件 | `node:sqlite`、node-postgres（`MB_DATABASE_URL`）、`fs-object-store.ts` |
| Cloudflare Workers / D1 / R2 | Cloudflare 形态：后端、元数据、大文件 | Wrangler 绑定（`DB`、`BROWSERS_BUCKET`） |
| CloakBrowser | 实际浏览器进程 | Desktop `BrowserLauncher` 启动独立窗口 |
| R2 S3 API | `direct` 上传方式下客户端直连上传/下载（仅 Cloudflare 形态） | 预签名 URL + `aws4fetch` |
| Geo lookup | 时区 / locale / 代理地理匹配 | `geo_lookup_templates`（默认 ipinfo；客户端多 provider 并发兜底，先返回合法 IANA 时区者胜出；查询结果与 Browser 配置都没有合法时区时中止启动；SOCKS 代理下经 `node:http(s)` + `socks-proxy-agent` 发出） |
| 告警 Webhook | 心跳 stale / sync 失败 / 备份失败 | `ALERT_WEBHOOK_URL`（未配置则跳过） |
| GitHub OAuth App | 可选的 GitHub 登录 / 试用申请（ADR-023） | `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`（都配置才启用）；Admin 回跳来源 `ADMIN_ORIGIN`；GitHub access token 用完即丢、不落库 |

## 6. Deployment & Infrastructure

**自建（首选）**：`pnpm build:selfhost` 产出 `apps/server/dist/{main.js, migrations/, migrations-pg/, admin/}`，`node main.js` 启动；`Dockerfile` 基于同一产物，`deploy/compose.yaml` 默认 SQLite，`--profile postgres` 加 PostgreSQL。配置全部是环境变量（`apps/server/src/config.ts`），日志为 stdout JSON 行。见 [docs/self-host.md](./docs/self-host.md)。

**Cloudflare（次选）**：见 [docs/deployment.md](./docs/deployment.md)。

| 项 | 方式 |
|----|------|
| Worker | `pnpm deploy:api`（先 `build:admin`，再 `wrangler deploy`） |
| Admin | 随 Worker 发布：`wrangler.jsonc` 的 `assets.directory` 指向 `apps/admin/dist-mounted`，访问 `https://<worker>/admin/` |
| D1 迁移 | `pnpm migrate:remote` |
| 密钥 | `pnpm cf:put-secrets` 或 `wrangler secret put` |
| 首次创建资源 | `pnpm cf:bootstrap`（D1 / R2；把 D1 `database_id` 写入被忽略的本地 `apps/api/wrangler.jsonc`） |
| 账户标识 | 不入库：账户 ID 只来自 `CLOUDFLARE_ACCOUNT_ID`；仓库只跟踪 `apps/api/wrangler.jsonc.example`，`pnpm install` 缺失时从 example 复制；`pnpm check:identifiers`（CI）阻止 32 位十六进制账户 ID 与真实 `workers.dev` / `pages.dev` 子域入库，并拦截 64 位十六进制密钥、公网 IPv4 字面量与个人家目录路径 |
| 定时任务 | Cron `0 3 * * *`（自建为进程内调度）：数据库日备（`DB_BACKUP` 端口）、备份清理、日志补归档（所有未归档的已结束月份）与热 / 冷修剪、30 天诊断包清理、孤儿前缀与 bundle staging 清扫、扩展对象 GC（无引用 final + 24h staging，ADR-020）、运行时表清理、stale 心跳告警；各步经 `runCronSteps` 逐项隔离，失败发 `cron_step_fail`；Cron `*/15 * * * *`：错误率告警 |
| 部署前检查 | `pnpm deploy:check`（账户环境变量、本地 `database_id`、本地配置与 example 的漂移、账号访问） |
| CI | `.github/workflows/ci.yml` — push/PR，Ubuntu / macOS / Windows 三平台矩阵：typecheck、`check:i18n`、`check:identifiers`、`check:icons`、`check:e2e-selectors`、test、build |
| 发版 | 推版本 tag（如 `0.3.0`）触发 `release.yml`，只发布 Desktop 安装包；不发服务端镜像（自建从源码构建）；没有自动部署 |

## 7. Security Considerations

- **仅 JWT**（ADR-005）：HS256 + WebCrypto，`JWT_SECRET`；Admin 与 user 共用签发，`role` 区分权限。
- **会话（ADR-017）**：每设备/每客户端独立 `sessions` 行；JWT 使用 `sid`。同一 `clientType:machineId` 重登只替换自己；登出只撤销当前 session，改密/禁用撤销全部。refresh 时 `expires_at` 滑动续期，不超过 `created_at + sessionMaxAgeSeconds`（默认 30 天）；refresh token 一次性轮换，重放即撤销会话。
- **第三方登录与试用（ADR-023）**：首次 GitHub 登录建 `pending` 账号（不可验证的口令占位，不按邮箱合并），Admin 放行后开始试用期；redirect_uri 白名单（desktop 只允许 `127.0.0.1` 回环，admin 只允许 `ADMIN_ORIGIN`）+ state + PKCE S256；试用到期在 `authMiddleware` 判断（`trial_expired`），配额按 Browser owner 计（数量 / 存储用量 / 导出包 / 自配代理）。
- **登录限流 / 锁定**：数据库表 `rate_limit_buckets`、`login_lockouts`。IPv6 客户端按 /64 计；改密接口按用户计失败次数。
- **口令规则**：设置口令的所有入口共用 shared `checkPasswordPolicy`（至少 12 位、首尾无空白、不 trim）；登录只校验非空。
- **代理档案**：团队档案走分配制（`proxy_profile_grants`）；用户可建私有档案（`owner_user_id`，本人与 admin 可见、可绑定，不可分配，每人 50 个）；非 admin 只能看到并绑定分配给自己的团队档案与自己的私有档案；每次下发明文代理凭据写 `browser_access_audit`（`proxy_credentials_read`，ADR-021 修订）。
- **存储目标凭证**：`CONFIG_ENCRYPTION_KEY` 加密后存数据库（ADR-004 / ADR-008）。
- **密钥永不入库**：`.dev.vars`、`.env*` 已 gitignore。
- **Electron**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`（preload 为 CJS `index.cjs`），preload 仅暴露窄 API；新窗口一律拒绝、导航只限应用自身页面、renderer 有 CSP；IPC 经 `secureHandle` 校验 sender frame；renderer 拿不到 token。
- 细节见 [docs/security.md](./docs/security.md)。

## 8. Development & Testing

```bash
pnpm install
pnpm dev:desktop            # 本机 Node 服务端（apps/server/.data，自动迁移）+ Electron
pnpm dev:server             # 仅 Node 服务端
pnpm dev:api                # 仅 Worker（wrangler；先 pnpm migrate:local），E2E 用它
pnpm dev:admin              # Admin

pnpm typecheck              # 全包 TS / vue-tsc
pnpm test                   # shared → core → api（SQLite + PGlite 两遍）→ server → wrangler-kit → cli → admin → desktop，串行
pnpm test:e2e:desktop       # Desktop Playwright E2E
pnpm build                  # 全量构建
pnpm deploy:check           # 部署前检查
```

- 单测：各包 `src/**/*.test.ts`（shared、core、api、server、wrangler-kit、cli、admin、desktop）。
- E2E：`apps/desktop/e2e/`（Playwright + CloakBrowser CDP，需本地 API）。
- 本地开发同样要求登录（服务端对 `/api/*` 一律校验 Bearer JWT）：用本地种子账号登录，见 [docs/security.md](./docs/security.md)。

## 9. Future Considerations

| 项 | 状态 |
|----|------|
| 单会话导致多端互踢 | 已解决（ADR-017） |
| 批量操作缺口 | 已解决 |
| Linux / Windows 成熟度 | 进行中（Linux 文档、三平台 CI、CIM 进程检测已补） |
| 测试覆盖不足 | 待解决 |
| 导出包授权之后失败扣次 / 崩溃恢复 | 已解决：恢复专用授权已落地；两步计数落地后已回退，签发即计数 |
| 审计表保留期 | 已决定暂时永久保留；容量逼近上限时先归档 R2 再删 |
| 跨平台 CI 验证不足 | 进行中（CI 已覆盖 macOS / Windows / Ubuntu 三端矩阵） |
| 文档/代码漂移 | 持续处理 |
| 可观测性与告警 | 已解决（结构化日志：traceId 贯穿、D1 检索列、Admin 筛选/时间线、文件轮转、错误率告警、同步时长 p50/p95、可选诊断包上传；手动支持包附带原生崩溃转储；D1/R2 用量告警与外部日志聚合暂缓到上线后） |

生产上线清单见 [docs/deployment.md](./docs/deployment.md)。

## 10. Project Identification

| 项 | 值 |
|----|----|
| 名称 | MB Browser（`mb-browser`） |
| 形态 | pnpm monorepo：Desktop + Standalone + Admin + API（Server / Worker 两个入口）+ CLI |
| 运行时 | Node ≥ 22.23 · pnpm ≥ 9 · Cloudflare 账号（仅 Cloudflare 部署） |

## 11. Glossary

| 术语 | 含义 |
|------|------|
| **Browser** | 数据库 `browsers` 表的一行 + 独立 Chromium 用户数据目录（ADR-011，不叫 profile） |
| **CloakBrowser** | 实际运行的浏览器二进制，在独立 OS 窗口运行（ADR-002） |
| **Bundle** | `bundle.tar.gz` 全量物化包，History 快照的来源 |
| **Head / Version** | 对象存储 `sync/head.json` 指向的最新版本；版本由 manifest 描述 |
| **本地影子** | `.mb-sync-state.json`，记录已应用版本、上次全量与文件哈希 |
| **存储目标 / 上传方式** | `direct`：客户端用 S3 兼容预签名 URL 直传（大文件不经服务器）；`proxy`：经服务端中转（自建默认） |
| **History** | 仅 Admin 管理的全量快照（ADR-010） |
| **ADR** | 仓库决策记录，`docs/adr/` |
