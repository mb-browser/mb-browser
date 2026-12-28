# ADR-025：自建优先的部署形态，Cloudflare 降为次选

- **状态**：已接受（已实施）。待真实环境验证：Cloudflare 真实部署冒烟、`docker compose up` 两种 profile（默认 SQLite / `--profile postgres`）、Windows 原生运行服务端、Desktop E2E 全量回归
- **修订**：[ADR-004](./004-master-cf-direct-r2.md)（存储配置模型与上传路径不再绑定 Cloudflare R2）· [ADR-015](./015-d1-incremental-after-squash.md)（迁移改为 SQLite / PostgreSQL 成对维护）· [ADR-008](./008-browser-metadata-single-r2.md)（单一 master R2 改为默认存储目标）· [ADR-023](./023-github-oauth-and-trial-accounts.md)（Admin 同源托管在 `/admin/`，`ADMIN_ORIGIN` 填服务器自身地址）
- **被修订**：无

## 背景

服务端目前只能部署在 Cloudflare：API 是 Workers 上的 Hono 应用，数据在 D1，对象在 R2，Admin 托管在 Pages，经 Pages Functions 转发到 Worker。不想用 Cloudflare 的团队（数据要留在自己机房、所在网络访问 Cloudflare 不稳定、公司已有数据库和对象存储）现在没有办法部署。

实际耦合比部署方式看起来浅：

- 业务代码只经四个口子碰到 Workers：`c.env.DB`（D1，343 处）、`c.env.BROWSERS_BUCKET`（R2，47 处）、`waitUntil`（20 处）、一个 `scheduled` 入口；另有限流读 `CF-Connecting-IP`。
- D1 就是 SQLite。路由测试早已跑在 `node:sqlite` 实现的 D1 替身上（`apps/api/src/test/sqlite-d1.ts`，跑全部迁移），整套 API 测试一直在验证「Node + SQLite」这条路。
- 客户端直传已经走 S3 协议：`r2-presign.ts`（现为 `apps/api/src/lib/presign.ts`）用 aws4fetch 签名，账号表有 `r2_endpoint`；「经服务端中转上传」（`use_worker_proxy`）也已存在。
- Admin 的 Pages Functions 只做透明转发（登录、刷新、`/api/*`），没有业务逻辑。
- 客户端配置里的存储账号信息（`defaultAccount`）只在 Desktop 设置面板展示，同步走哪条路由由服务端决定。

真正挡住自建的有两处：

1. Desktop 的 API 地址在构建期固定（`createPinnedApiBaseUrlStore`），自建方必须自己打包客户端。
2. SQL 是 SQLite 方言。API 里 328 条手写 SQL（55 个文件），方言相关写法约 60–80 处：`datetime()` 21、标量 `MAX/MIN(a,b)` 约 20、`INSERT OR IGNORE` 4、`rowid` 3、大小写不敏感的 `LIKE` 10、依赖 `meta.changes` 31；迁移（27 个文件）里约 40 处。

## 决策

### 1. 定位

- **自建为默认推荐**：Node 服务端，Docker 交付，数据库 SQLite（默认）或 PostgreSQL，对象存储为本地磁盘或任意 S3 兼容存储（已修订，见文末「修订：对象存储端口」：S3 兼容存储只提供端口，不内置实现）。
- **Cloudflare 为次选**：用于官方托管的试用环境，以及想要 serverless、零运维的部署方。继续支持、继续测试，文档排在自建之后。
- 一套代码、两个运行入口，功能对齐。Cloudflare 入口固定使用 D1 + R2，不接 PostgreSQL。

### 2. 运行时拆分

```
apps/api/src/app.ts        Hono 应用本体：路由、中间件、业务；不引用任何运行时
apps/api/src/worker.ts     Cloudflare 入口：D1 / R2 绑定 + scheduled + waitUntil
apps/server/               Node 入口：@hono/node-server + 下面几个适配
```

业务代码只认几个窄接口（端口），由各入口注入：

| 端口 | 内容 | Cloudflare | Node |
|------|------|------------|------|
| `SqlDatabase` | `prepare/bind/first/all/run/batch`：D1 现有用法的子集 | D1 原生满足 | SQLite 适配（`node:sqlite`，WAL）/ PostgreSQL 适配（`pg`） |
| `ObjectStore` | `get/put/head/list/delete` 等：现有 R2 用法的子集 | R2 绑定原生满足 | `s3` 驱动 / `local` 驱动（已修订，见文末：只内置 `local`，S3 按端口接入） |
| `Background` | 请求结束后继续跑的任务 | `waitUntil` | 进程内登记，优雅退出时等待完成 |
| `Scheduler` | 每日维护 + 15 分钟错误率 | `scheduled` cron | 进程内定时，复用同一组 cron 步骤 |
| `ClientIp` | 限流与审计用的真实来源 IP | 入口把 `CF-Connecting-IP` 注入为 `env.CLIENT_IP` | 默认取 socket 地址；`MB_TRUST_PROXY=n` 时取 `X-Forwarded-For` 倒数第 n 项 |

接口形状沿用 D1 / R2，现有 343 + 47 处调用基本不用改，类型系统保证适配层覆盖了全部用法。

业务代码不读任何平台专属请求头：`resolveClientIp` 只认入口注入的 `CLIENT_IP`，以及带共享 secret 的同源代理头 `X-MB-Client-IP`（已修订，见文末「修订：Cloudflare 也由 Worker 托管 Admin」：该头与共享 secret 已删除）。`app.ts` 导出 `runScheduledTask(task, env, ctx)`，两个入口按各自的计时方式调用它。

### 3. 数据库：SQLite + PostgreSQL

**SQL 写法改为两种方言通用**，仍是手写 SQL，不引入 ORM：

- 占位符保持 `?`，PostgreSQL 适配按位置改写为 `$n`。
- DML 里不用 `datetime('now')`：时间由应用生成 ISO 字符串，作为参数绑定。
- `INSERT OR IGNORE` 改写为 `INSERT … ON CONFLICT DO NOTHING`（SQLite 3.24+ 与 PostgreSQL 都支持）。
- 标量 `MAX/MIN(a,b)` 改用 `CASE`，或通过方言辅助函数生成。
- 需要大小写不敏感匹配时显式写 `LOWER(x) LIKE LOWER(?)`。
- 不依赖 `rowid`，改用显式主键或自增列。
- `batch` 在两种适配里都包成一个事务，与 D1 的原子语义一致。
- PostgreSQL 的 `COUNT(*)` / `int8` 解析为 number；`meta.changes` 由适配层从 `rowCount` 填充。
- **列类型保持与 SQLite 一致**：时间存 ISO `TEXT`，布尔存 `INTEGER 0/1`。两边返回的数据完全相同，代价是用不上 PostgreSQL 的 `timestamptz` / `boolean`。

**迁移成对维护**：

- `migrations/`：SQLite / D1，现有文件，规则不变（ADR-015：只追加）。
- `migrations-pg/`：以当前 schema 为基线的 PostgreSQL 版本，之后每个新迁移都必须成对提交，编号一致。
- 两边共用 `d1_migrations` 记录表名，Node 入口启动时自动迁移；Cloudflare 仍由 wrangler 应用。
- CI 增加 schema 一致性检查：两边迁移跑完后，表、列、索引集合必须一致。
- 整套 API 路由测试分别在 SQLite 和 PostgreSQL 上各跑一遍；PostgreSQL 用 PGlite（进程内 WASM），不依赖 Docker。

**只承诺单实例部署**。选 PostgreSQL 是为了沿用已有的数据库运维与备份体系，不是为了横向扩展。多实例需要给定时任务加领导者锁（PostgreSQL advisory lock），不在本 ADR 范围内。

### 4. 对象存储：本地磁盘 + S3 兼容

> 已修订：不内置 `s3` 驱动，改为对象存储端口 + 适配器，见文末「修订：对象存储端口（2026-12-27）」。

| 驱动 | 服务端读写 | 客户端上传 / 下载 | 适用 |
|------|------------|------------------|------|
| `local` | 本地目录 | 经服务端中转（复用现有中转路由） | 单机、小团队、最快跑起来 |
| `s3` | S3 API（aws4fetch） | 预签名 URL 直传，大文件不经服务器 | AWS S3、MinIO、Backblaze B2、R2 的 S3 接口等 |
| `r2` | R2 绑定 | 预签名直传 | 仅 Cloudflare 入口 |

Cloudflare 入口原来分成两份配置：服务端读写用 R2 绑定，预签名用账号表里的凭据。Node 入口只用一份存储配置，读写和签名都从它来。

### 5. 去掉 Cloudflare 命名（一并修正）

- 表 `cloudflare_accounts` → `storage_targets`：`driver`（`r2`/`s3`/`local`）、`endpoint`、`region`、`bucket`、`prefix`、`access_key_id`、`secret_access_key`（仍经 `CONFIG_ENCRYPTION_KEY` 加密）、`upload_mode`（`direct`/`proxy`，替代 `use_worker_proxy`）、`is_default`、`status` 与时间列。迁移复制现有数据：`account_id` 换算成 R2 endpoint，`use_worker_proxy` 换算成 `upload_mode`。
- Admin API `/api/admin/cloudflare-accounts` → `/api/admin/storage-targets`；客户端配置 `defaultAccount` → `storage`（`driver`、`bucket`、`prefix`、`uploadMode`，不再下发 `accountId`）。不保留旧字段与旧路由：服务端、Desktop、Admin 同版本发布，旧客户端连新服务端时按版本不匹配处理。
- shared 类型、Admin「Cloudflare」页、Desktop 设置面板「Cloudflare（来自 API）」、中英文文案、文档统一改为「对象存储」。
- `wrangler-kit`、`cf:*` 脚本、`deploy:check` 本身就只服务 Cloudflare 部署，保留原名。
- 自建首次启动时，`MB_STORAGE_*` 环境变量只用于初始化默认存储目标（表为空时写入）；之后在 Admin 里修改，不再读环境变量，避免两处配置互相覆盖。

### 6. Admin 同源托管

Node 服务端直接托管构建好的 Admin 静态页和 `/api`，同源访问，不需要转发层。Pages Functions 只留在 Cloudflare 部署方式里。（已修订：Cloudflare 也改由 Worker 托管，见「修订：Cloudflare 也由 Worker 托管 Admin」。）

### 7. Desktop 连接自建服务器

- 登录页增加「服务器地址」，默认值是构建期固定的地址；设置面板显示当前连接的服务器。
- 用户选的地址单独保存在 Desktop 专用设置里，**不写入与 CLI 共用的 `apiBaseUrl`**。固定地址当初是为了防止 CLI 悄悄把 Desktop 的 token 带到别处，这一点保持不变。
- 切换服务器会清空本机 token 与会话；有运行中的 Browser 时，必须先停止才能切换。
- 保存前先请求新地址的 `GET /api/health` 校验：可达，且确实是本产品的服务端（health 响应增加产品标识字段）。
- 要求 `https://`。环回地址和私有网段允许 `http://`，但会给出明确警告。
- 导出包（ADR-022）绑定签发它的服务器，不受影响。CLI 的 `apiBaseUrl` 本来就可以配置，行为不变。

### 8. 其余平台差异

- **备份**：SQLite 每日用 `VACUUM INTO` 生成快照写入对象存储，沿用现有 D1 → R2 日备的保留策略；PostgreSQL 不做内置备份，文档给出 `pg_dump` 做法。
- **日志**：Node 入口输出 stdout JSON，现有落库日志（`log_persist_levels`）照常写入数据库。
- **密钥**：与 Worker secrets 同名的环境变量（`JWT_SECRET`、`CONFIG_ENCRYPTION_KEY` 等），缺失时拒绝启动。

### 9. 交付

- 多架构 Docker 镜像（amd64 / arm64）。
- `docker-compose` 示例三份：最简（SQLite + local）、S3（附 MinIO）、PostgreSQL。
- `docs/deployment.md` 改为「自建（推荐）」在前、「Cloudflare（试用 / serverless）」在后；README 同步调整。

### 10. 分期

| 期 | 内容 | 完成标准 |
|----|------|----------|
| P0 | 拆出 `app.ts`；定义端口；Node 入口用 SQLite + local 跑通 | 现有 API 测试不改即通过；Desktop 对本地 Node 服务端走通登录、同步、启动 |
| P1 | Desktop「服务器地址」 | 官方构建可以连接自建服务器；切换后旧会话清空 |
| P2 | ~~`s3` 驱动~~ 对象存储端口与契约测试（已修订）；Node 定时任务与 SQLite 备份 | ~~用 MinIO 跑存储驱动契约测试~~ 内置适配器全部通过端口契约；日备可以恢复（已完成） |
| P3 | SQL 改为两种方言通用；`migrations-pg/`；PostgreSQL 适配 | API 测试在 SQLite 与 PGlite 上都通过；schema 一致性检查进 CI（已完成） |
| P4 | 存储配置改名（表、API、shared、Admin、Desktop、文案） | 现有 Cloudflare 数据迁移后同步不受影响（已完成） |
| P5 | Docker 镜像、compose、部署文档重排 | 按文档从零 `docker compose up` 走通；Cloudflare 部署回归通过（已完成，镜像未发布，见实施记录） |

P0–P2 完成时，自建已经可以用（仅 SQLite）；PostgreSQL 放在 P3，前面阶段的改动不会被它阻塞。

**兼容策略（2026-12-27 补充）**：本次重构不为旧客户端、旧接口、旧配置名保留过渡层，以自建为主线直接改到目标形态；Cloudflare 入口只保证功能对等，不保证与旧版本接口兼容。

### 实施记录

- **P0（已完成）**：
  - `apps/api/src/index.ts` 拆成 `app.ts`（应用本体、`runScheduledTask`）和 `worker.ts`（Cloudflare 入口）。
  - 新增 `apps/server`：
    - `sqlite-d1.ts`：`node:sqlite`，开 WAL 与外键。
    - `migrate.ts`：启动时自动迁移，记录表与 wrangler 同为 `d1_migrations`。
    - `fs-bucket.ts`（P2 改名为 `fs-object-store.ts`）：`local` 驱动。条件写按 key 串行；正文写临时文件后 rename；`get` 持有文件句柄，读到的是一致快照。
    - `background.ts`：`waitUntil`，优雅退出时等待后台任务。
    - `scheduler.ts`：UTC 计时，与 wrangler crons 等价。
    - `client-ip.ts`：对端 IP 解析。
  - 生产环境缺 `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` 时拒绝启动。
  - `pnpm dev:desktop` 默认连本地 Node 服务端；`pnpm dev:api` 仍然启动 Worker。
  - 验证：
    - API 测试的唯一改动是限流用例的 IP 注入方式（原来写 `CF-Connecting-IP` 头）。
    - 用 CLI 和 core 同步对本地 Node 服务端跑通了登录、全量 / 增量上传、全量拉取和日备。
    - Desktop 实机启动浏览器尚未验证。
  - 已知问题：默认存储目标走服务端中转（`use_worker_proxy`）时，`/health` 报 degraded。这对 `local` 驱动是正常形态（P4 已修正，按入口区分，见下）。
- **P1（已完成）**：
  - `/health` 与 `/` 增加 `product: "mb-browser"`。
  - shared 新增 `checkServerUrl`（https 规则，环回 / 私有网段 / `.local` 允许 http）。
  - core：
    - `createDesktopSettingsStore` 取代原来固定构建期地址的包装：`serverUrl` 只能经 `switchServer` 写入，切换时清空会话。
    - 令牌落盘时记下签发方 `sessionApiBaseUrl`，与当前服务器不一致时不返回令牌。没有签发方记录的旧令牌视为构建期地址签发，升级后不用重新登录。
    - `probeServer` 校验 `/health` 的产品标识，不跟随跳转。
  - Desktop main：`server:info` / `server:probe` / `server:switch`。切换前主进程再探测一次；有运行中实例时拒绝；尽力撤销旧服务器上的会话；重置 runtime 和客户端配置缓存。
  - renderer：
    - `ServerAddressField` 用在登录页和设置抽屉。
    - 会话被清空（登出、切换服务器、会话过期）时，App 统一关闭设置抽屉并跳回登录页。触发这些动作的组件可能已随 `v-if` 卸载，不能靠组件事件跳转。
  - 验证：Desktop E2E `server-address.spec.ts` 覆盖切换、拒绝非本产品服务端、在新地址登录、恢复默认。
- **P2（已完成）**：
  - 对象存储端口与契约测试，见「修订：对象存储端口」。
  - 数据库备份端口 `DatabaseBackup`（`apps/api/src/ports/database-backup.ts`）：入口经 `env.DB_BACKUP` 注入，未注入时用通用的表级 JSON 导出（Cloudflare 入口即如此）。每日任务、Admin「立即备份」、健康检查、指标都只经 `lib/database-backup.ts`，「最近备份」状态在那里统一记录。
  - 自建 SQLite（`apps/server/src/sqlite-backup.ts`）：
    - `VACUUM INTO` 生成快照，在副本上清空 `D1_BACKUP_EXCLUDED` 里的表（会话、令牌等，与 D1 备份同一份清单），再 VACUUM 一次把删掉的行从文件里抹掉。
    - 完整性检查后 gzip 写入 `backups/sqlite/<时间戳>/`，manifest 带 sha256 和最后一条迁移；保留期与 D1 备份同为 30 天。
    - 资源策略：
      - 快照全程在 worker 线程里完成：独立只读连接做 VACUUM INTO（WAL 下不阻塞主连接写入），清表、完整性检查、sha256 也在 worker 里；主线程只做流式 gzip 上传。实测 48 MiB 库：同步做法让主线程卡约 750 ms，改后最大停顿约 30–110 ms，期间主连接持续写入。
      - 单飞：手动备份与计划任务撞上时共享同一次结果，不并发生成两份快照。
      - 动手前按「库 + WAL」的 1.5 倍加 64 MiB 检查临时目录所在盘的剩余空间，不够直接失败并告警。
      - 快照阶段默认 30 分钟超时，超时终止 worker、删临时文件、按失败处理。
      - 代价：快照期间有一个长读事务，WAL 在此期间不能被检查点截断，会暂时变大，结束后恢复。
  - 恢复：`main.js restore [--list | latest | <前缀>]`（`sqlite-restore.ts`）。先校验再替换，原库改名保留；靠数据目录锁（`server.lock`）确认服务已停，这把锁同时阻止两个进程共用一个数据目录。锁是操作系统文件锁（借 SQLite `locking_mode=EXCLUSIVE` 持有），不是 pid 文件：容器里主进程都是 pid 1，pid 判断在共享卷上会失效；持有进程崩溃时由内核释放。
  - 优雅关停（`shutdown.ts`）：停止接收新连接、不再排计划任务 → 等进行中的请求与计划任务（如正在上传的日备）→ 等 waitUntil 后台任务 → 最后关库；共用 `MB_SHUTDOWN_TIMEOUT_MS` 预算，超时强制断开剩余连接，仍按顺序关库。
  - `pnpm dev`（server）改由 `src/dev.ts` 设开发默认值，不再用 Windows cmd 不认的内联环境变量。
  - 旧部署本地 `wrangler.jsonc` 的 `main: src/index.ts` 由 `ensure-wrangler-config.mjs`（`pnpm install` 与部署前都会跑）就地改为 `src/worker.ts`；入口文件不存在时拒绝继续。
  - 验证：
    - 单测覆盖备份内容与状态、失败留 ok:false、保留期清理，以及「备份 → 修改 → 恢复 → 启动」演练、运行中拒绝、校验和不符不动原库、latest 跳过失败备份。
    - 资源用例：备份期间事件循环最大停顿 < 250 ms 且主连接可写、并发调用只出一份快照、超时干净失败。
    - 构建产物实跑：第二个进程被数据目录锁拒绝；Admin 立即备份；运行中 restore 被拒；停服后 `restore --list` / `restore latest`；重启后迁移无需补、`/health` 数据库检查通过。
- **P3（已完成）**：
  - SQL 改为两种方言通用（仍是手写 SQL）：
    - `datetime('now')` 全部改为应用生成、参数绑定。沿用这些列原有的 `YYYY-MM-DD HH:MM:SS`（UTC）格式（`lib/sql-time.ts`），新旧行的文本比较结果不变；会话续期的「min(now+ttl, created_at+上限)」改在应用里算，再带条件写回。
    - `INSERT OR IGNORE` / `INSERT OR REPLACE` → `ON CONFLICT … DO NOTHING / DO UPDATE`；标量 `MIN/MAX(a,b)` → `CASE`；`strftime` 时间归一化改为 `SUBSTR` / `REPLACE` 拼接；`renewed_at IS ?` 按值拆成 `IS NULL` / `= ?`；`ORDER BY rowid` 改为显式列。
    - UPSERT 的 `DO UPDATE` 里引用原行的列一律带表名（PostgreSQL 否则与 `excluded` 同名列歧义）。
    - `COALESCE(?, col)` 这类参数可能为 NULL、PostgreSQL 推断不出类型的位置写显式 `CAST(? AS TEXT/BIGINT)`。
    - 日志全文搜索写成 `LOWER(msg) LIKE LOWER(?)`（SQLite 的 LIKE 默认不区分 ASCII 大小写，PostgreSQL 区分）。
  - PostgreSQL 适配（`apps/api/src/adapters/pg-d1.ts`，经 `@mb-browser/api/pg-kit` 导出），把 PostgreSQL 包成 D1 形状，业务代码不分方言：
    - `?` / `?N` → `$N`；按 JS 值给参数补类型标注（整数 `::bigint`、小数 `::float8`、二进制 `::bytea`），否则 `? + ?` 之类表达式在 PostgreSQL 推断不出类型。
    - 大小写混写的列别名（`AS failCount`）自动加双引号：PostgreSQL 会把未加引号的标识符折成小写，结果键对不上。只改代码段，字符串、带引号的标识符和注释原样保留。
    - 结果类型解析：`int8` / `numeric` / `float` → number，`bool` → 0/1，返回的数据与 SQLite 相同。
    - 约束错误翻译成 D1 的报文（`UNIQUE constraint failed: …`），业务里按报文识别冲突的代码不用改。
    - `batch` 包在一个事务里；`meta.changes` 取自命令标签的行数。
  - 迁移：`migrations-pg/0001_schema.sql` 是与 SQLite 最终 schema 等价的基线（`0002`–`0026` 为同名占位 `SELECT 1;`，只为两边按文件名记账一致）；之后每个迁移成对提交，规则写在 `apps/api/migrations/README.md`。PostgreSQL 的 DDL 是事务性的，每个文件一个事务。
  - 自建入口：设 `MB_DATABASE_URL` 即用 PostgreSQL（node-postgres 连接池，类型解析配在本池上，不改全局默认），启动时应用 `migrations-pg/`。备份交给数据库自己的工具（`pg_dump`、托管快照或 PITR）：注入的 `DB_BACKUP` 明确返回「外部管理」，不回退到依赖 rowid 的表级导出；`restore` 子命令只处理 SQLite，PostgreSQL 下拒绝执行。
  - 测试：
    - `src/test/sqlite-d1.ts` 的 `createTestD1()` 按 `MB_TEST_DB` 选库；`pnpm --filter @mb-browser/api test:pg` 用 PGlite 把整套 API 测试再跑一遍，并接入根 `pnpm test`（CI 即覆盖）。测试 harness 是同步 API，PGlite 跑在 worker 线程里，经 `Atomics.wait` 同步调用；每个用例从已迁移的模板库克隆，不必逐个重放迁移。
    - `schema-parity.test.ts`（默认套件）比对两边迁移跑完后的表、列（名称 / 非空 / 有无默认值）、主键、唯一约束、`idx_*` 索引（列、唯一、部分索引），并检查两边迁移文件名一致。
    - `apps/server/src/runtime-pg.test.ts`：node-postgres 经线协议连到 PGlite（`@electric-sql/pglite-socket`），覆盖启动迁移与重启幂等、登录与读写、BIGINT 返回 number、备份走外部、restore 拒绝。
  - 测试里依赖插入顺序的断言改为与顺序无关：同一毫秒写入的行在两种库里都没有可靠先后。
  - 已知限制：
    - `/health` 与 Setup 的备份新鲜度检查在 PostgreSQL 下会一直显示「未备份」（备份不经本服务）。P4 已修正。
    - 排序规则：文本比较依赖库的 collation。建库用 `C`（或 `C.UTF-8`）可与 SQLite 的字节序一致；其它 locale 下中文 / 大小写混排的列表顺序可能与 SQLite 不同，功能不受影响。

- **P4（已完成）**：
  - 迁移 `0027_storage_targets.sql`（SQLite / PostgreSQL 成对）：
    - `cloudflare_accounts` → `storage_targets`：`endpoint`、`region`（默认 `auto`）、`bucket`、`prefix`、密钥（仍经 `CONFIG_ENCRYPTION_KEY` 加密）、`upload_mode`（`direct` / `proxy`）、`is_default`、`status`。复制现有数据：`account_id` 换算成 `https://<account_id>.r2.cloudflarestorage.com`（已填 `r2_endpoint` 的沿用），`use_worker_proxy` 换算成 `upload_mode`；种子行 `local-default` 改名「Local (server proxy)」。
    - `browsers.r2_prefix` → `storage_prefix`；备份状态键 `d1_backup_last_*` → `db_backup_last_*`（已有值一并改名）。
    - 迁移换算有专门测试（`src/test/migration-0027.test.ts`），两种方言各跑一遍。
  - 与 §5 原文的偏差：**不加 `driver` 列**。按「修订：对象存储端口」，服务端读写哪种存储由入口注入的 ObjectStore 端口决定；表里只描述客户端如何访问存储，`upload_mode` 足够。`direct` 模式要求 `endpoint` 与两把密钥齐全（Admin API 校验 `storage_direct_incomplete`），签名区域取 `region`，因此 R2 以外的 S3 兼容存储也能直传。
  - API / shared：`/api/admin/storage-targets`（`StorageTargetPublic` 不回传密钥，只给 `hasCredentials`）；客户端配置 `storage: { name, bucket, prefix, uploadMode }`；上传 / 下载凭证与扩展凭证的 `mode` 为 `direct` / `proxy`，`r2Prefix` → `prefix`，不再下发 `accountId`；指标字段 `lastDbBackupAt` / `lastDbBackupOk`；告警 `db_backup_fail`。不保留旧路由与旧字段。
  - 健康检查：
    - 检查项改名：`database`、`storage`、`storage_default`、`storage_upload`、`db_backup`；公开 `/health` 只含 `database` / `storage` / `migrations`。
    - 「经服务端中转」是否算降级按入口区分：Node 入口注入 `env.RUNTIME = 'node'`，中转是常规形态；Worker 上仍提示改为直传。修掉了 P0 记录的「`local-default` 让 `/health` 报 degraded」。
    - `DatabaseBackup` 端口增加 `managedExternally`；PostgreSQL 的外部备份在 Setup 里显示「由数据库自身的备份方案负责」，不再显示未备份。
  - Admin「Cloudflare」页改为「对象存储」（`/mbbrowser/storage`），表单按上传方式提示需要的字段；Desktop 设置面板改为「对象存储（来自服务器）」，去掉了「Worker 代理很慢」的警告（自建时中转是常规形态，是否需要直传由服务端 Setup 判断）。core 的 `r2-uploader.ts` 改为 `presigned-transfer.ts`。
  - 保留原名：`wrangler-kit`、`cf:*` 脚本、`pnpm test:r2`、D1 表级备份的 `backups/d1/` 前缀与 `D1_BACKUP_*` 常量（它们只描述 Cloudflare / D1 本身）。
  - 未做：§5 末条「`MB_STORAGE_*` 环境变量初始化默认存储目标」。没有内置 S3 适配器时，自建只有中转一种可用形态，`local-default` 已是正确默认值；等有部署方接入直传存储时再加。

- **P5（已完成，范围收窄）**：
  - §6 Admin 同源托管：`apps/server/src/admin-static.ts` 把 Admin 挂在 `/admin/`（API 路径不变）。Admin 用 hash 路由，不需要回退到 index.html。入口页 `no-cache`，带哈希的资源长期缓存，解码后的路径不能跳出目录。目录取 `MB_ADMIN_DIR`，没设时用打包产物旁的 `admin/`，都没有就不托管。
  - `pnpm build:selfhost` 产出 `apps/server/dist/{main.js, migrations/, migrations-pg/, admin/}`。Admin 按 `/admin/` 基路径、同源 API 构建。`dist/` 拷到别的机器即可运行，不需要 `node_modules`。
  - 根目录 `Dockerfile`：两阶段，构建阶段只装服务端与 Admin 的工作区依赖（不装 Electron），运行阶段只有 `dist/`。以 `node` 用户运行，数据卷 `/data`，`HEALTHCHECK` 走 `/health`。
  - `deploy/compose.yaml` 只有一份：默认 SQLite；PostgreSQL 用 `--profile postgres` 启用，配置在 `deploy/.env`。
  - 与 §10 原计划的偏差：
    - 不分三份 compose。S3/MinIO 那份随「修订：对象存储端口」取消，PostgreSQL 并入同一文件的 profile。
    - 不在 CI 构建和推送多架构镜像，因为发布镜像是对外动作，要另行决定。Dockerfile 不含架构相关步骤，`docker buildx --platform linux/amd64,linux/arm64` 可直接用。
    - 部署文档原本就是自建在前，这次补了 Docker 与「直接运行 Node」两节。
  - 验证：开发机没有 Docker，镜像没有实际构建。用同样的构建上下文（遵守 `.dockerignore`）在干净目录里复现了构建阶段：过滤安装与 `build:selfhost` 都通过，没有装 Electron。再只拷 `dist/` 到空目录运行：迁移、登录、`/health` healthy、Admin 页面加载与「对象存储」页都正常。**首次在有 Docker 的机器上 `docker compose up` 仍需人工走一遍。**

## 修订：Cloudflare 也由 Worker 托管 Admin（2026-12-27）

§6 原文把 Pages 与 Pages Functions 留给 Cloudflare 部署。现改为：**两种部署都由 API 服务本身同源托管 Admin，路径 `/admin/`**，Cloudflare 不再使用 Pages。

- 原因：Admin 与 API 同源后，Pages Functions 转发层没有存在的理由。去掉它的同时，只为它存在的 `PROXY_SHARED_SECRET` 也一起删掉了。那套机制靠代理透传真实客户端 IP，并在 Worker 端校验共享密钥。删掉后部署从两个 Cloudflare 项目变成一个，Admin 地址、CSP、OAuth 回跳在两种部署下形态一致。
- 实现：
  - `pnpm build:admin`（`scripts/build-admin.mjs`）按 `/admin/` 基路径、同源 API 构建，产物在 `apps/admin/dist-mounted/admin/`。
  - 自建由 `build:selfhost` 拷进服务端产物。
  - Worker 的 `wrangler.jsonc` 用 `assets.directory` 指向 `dist-mounted`；`pnpm deploy:api` 先构建 Admin 再发布。不匹配静态资源的路径照常交给 Worker。
  - 安全响应头只有一份来源：`packages/shared` 的 `ADMIN_SECURITY_HEADERS`。服务端直接用它；构建脚本据此生成 Worker 静态资源的 `_headers`。`connect-src` 去掉了 `*.workers.dev`。顺带修正：P5 的服务端托管原先没有带 CSP。
- 删除：`pnpm deploy:admin`、`wrangler-kit` 的 `deploy-admin`、`apps/admin/functions/`、`apps/admin/wrangler.toml.example`、`public/_routes.json`、`PROXY_SHARED_SECRET`（Worker / 服务端变量、`cf:put-secrets`、Setup 检查 `proxy_secret`、`X-MB-Client-IP` 头）。
- 影响：
  - 客户端 IP 只取运行入口注入的对端地址。
  - GitHub OAuth 的 `ADMIN_ORIGIN` 改为服务器自己的公开地址；Admin 回跳地址是 `<服务器>/admin/`。
  - 已部署的 Pages 项目需要手动删除。项目尚未正式上线，不做迁移。
  - （2026-12-28 更正）上句不再成立：0.2.x 已发布，官方试用环境也已部署。0.2.x → 0.3.0 的升级步骤（删除 Pages 项目、改 `ADMIN_ORIGIN` 与 OAuth Homepage URL、Desktop 与服务端一起升级）见 [upgrade.md](../upgrade.md)。
- 验证：
  - 本地 `wrangler dev` 下 `/admin` 重定向到 `/admin/`，静态资源带 CSP，同源 `/login` 正常。
  - `wrangler deploy --dry-run` 读到静态资源目录。
  - 真实部署到 Cloudflare 后需要冒烟一次。

## 修订：对象存储端口（2026-12-27）

**变更**：不自己实现 `s3` 驱动。对象存储改为「端口 + 适配器」，S3 等存储由需要的部署方按端口实现。§4 表中的 `s3` 一行与 §9 的 S3 / MinIO compose 示例取消。

**端口**：`apps/api/src/ports/object-store.ts` 的 `ObjectStore`。
- 形状只取业务实际用到的部分：`head` / `get` / `put` / `delete` / `list`（prefix、delimiter、cursor、按需返回 customMetadata）/ 分片上传。
- 条件写用端口自己的写法 `{ absent: true }` / `{ etagMatches }`，不再透出 R2 的 `R2Conditional` / `Headers`。
- 语义约定写在接口注释里：写入原子、条件写原子、`get` 读到的是快照、list 按字典序、分片上传在完成前不可见。
- 业务代码只经 `env.STORAGE` 使用它，lib 与路由中不再出现任何 R2 类型。`BROWSERS_BUCKET` 只在 `worker.ts` 出现。

**内置适配器**：
- `r2ObjectStore`（`apps/api/src/adapters/`）：Cloudflare 入口用，只做形状翻译。`absent` 映射为 `If-None-Match: *`，因为 R2 没有承诺 `R2Conditional` 里的 `*` 是通配。
- `createFsObjectStore`（`apps/server/src/fs-object-store.ts`）：本地目录。
  - 布局（2026-12-28 为 Windows 生产调整）：每个 key 一个目录，正文存成不可变的 `.mbdata-<version>`，`.mbobj` 只是指向当前版本的小指针。
  - 原因：Windows 不允许替换或删除打开中的文件。旧布局「一个对象一个文件、rename 覆盖」在对象正被下载时会写入失败。
  - 现在覆盖或删除只替换指针，读者占用的正文不受影响。指针撞上读者时短暂重试。删不掉的旧正文留给下次写同一 key 或启动时的 `sweep()`。

**契约测试**：`apps/api/src/ports/object-store.contract.ts`，经 `@mb-browser/api/object-store-contract` 导出。
- 内存 mock 和本地目录适配器都跑同一套用例，覆盖读写、各种正文类型、空对象、覆盖、互为前缀的 key、快照读、条件写及其并发、list 的各项选项、分片上传。
- 第三方适配器调用 `describeObjectStoreContract(name, factory)` 并全部通过，就算接入完成。
- 真实 S3 / R2 要求非末片至少 5 MiB，用 `multipartPartBytes` 调整分片大小。

**不变**：
- 客户端直传（预签名 URL，`r2-presign.ts`（现为 `apps/api/src/lib/presign.ts`）+ aws4fetch）仍按存储目标配置工作。它属于「存储目标」的能力，不属于端口，P4 改存储目标表时一并整理。
- 数据库端口仍沿用 D1 形状，P3 引入 PostgreSQL 时再按同样方式抽象。

## 修订：客户端协议版本（2026-12-28）

§5 写了「旧客户端连新服务端时按版本不匹配处理」，但当时没有任何机制能识别旧客户端：0.2.x Desktop 连 0.3.0 服务端只会在各个接口上以不同形状失败。0.3.0 不做兼容层，直接放弃 0.2.x，因此需要一道明确的门禁。

- **协议头**：客户端每个请求带 `X-MB-Protocol: <n>`。常量在 `packages/shared/src/api.ts`：`API_PROTOCOL_HEADER`、`API_PROTOCOL_VERSION`（当前 2）、`MIN_CLIENT_PROTOCOL_VERSION`（当前 2）。
- **只检查 `client` audience**（Desktop / CLI）：登录、refresh、OAuth exchange 与已登录请求缺头或版本低于下限时返回 426 `client_upgrade_required`。`admin` audience 不检查，因为 Admin 随服务端一起构建发布，不会出现版本错配。
- **例外**：`/api/auth/logout` 不检查，旧客户端也能登出、撤销自己的会话。
- **OAuth exchange 先检查再消费登录码**：先只读地查登录码属于哪个 audience，版本不够就拒绝，登录码不被消费；用户升级后不必重走 GitHub 授权。与 `/login` 一致：版本检查先于任何有副作用的步骤。
- **Desktop**：收到 426 时显示常驻「需要升级」横幅（构建配置了 Release 仓库时带下载按钮）；切换服务器后横幅撤销。
- **规则**：客户端与服务端之间有破坏性变更时把 `API_PROTOCOL_VERSION` 加一；需要切断旧客户端时再把 `MIN_CLIENT_PROTOCOL_VERSION` 提到同一值。只加新字段、旧客户端能正常工作的变更不动版本号。
- **后果**：Desktop 0.3.0 与服务端必须一起升级，不兼容 0.2.x；服务端升到 0.3.0 之后也不能回滚到 0.2.x（迁移 `0027` 已改表名）。升级步骤见 [upgrade.md](../upgrade.md)。

## 修订：Node 服务端的防护（2026-12-28）

Cloudflare 在边缘替 Worker 挡掉了超大请求、慢连接和伪造来源 IP，也由 R2 / D1 负责持久性。自建 Node 入口没有这一层，要自己补上：

- **请求体上限**（`apps/server/src/body-limit.ts`）：同步 / 扩展 / 诊断包上传走 `MB_MAX_UPLOAD_BYTES`（默认 4 GiB），其余请求固定 16 MiB，超限 413 `payload_too_large`。分块传输边读边计数。否则几个超大请求就能占满内存或磁盘。
- **请求时限**：`MB_REQUEST_TIMEOUT_MS`（默认 1 小时，0 = 不限）。Node 默认 300 秒会掐断慢速上行的大包上传，完全不限又会被慢连接拖住。
- **受信代理**（`apps/server/src/client-ip.ts`）：只有 socket 对端在 `MB_TRUSTED_PROXIES` 里（默认回环、私有网段、链路本地、100.64/10；`any` = 全信）时才采信 `X-Forwarded-For`。否则直连的客户端可以伪造来源 IP，绕过登录限流。
- **local 模式只监听回环**（`apps/server/src/config.ts`）：`ENVIRONMENT=local` 用的是仓库公开的开发密钥和默认 admin 口令，`MB_HOST` 不是回环地址时拒绝启动。
- **对象存储持久性**（`apps/server/src/fs-object-store.ts`）：正文与指针都 fsync 后再 rename，非 Windows 再 fsync 目录；读取时核对正文长度，截断的正文报错而不是返回残缺数据；启动时 `sweep()` 清理中断写入留下的过期临时文件与分片。断电后要么是旧对象，要么是完整的新对象。
- **本地存储不支持直传**：Node 入口注入 `env.STORAGE_LOCAL`，保存 `direct` 存储目标返回 400 `storage_direct_unsupported`，Setup 的 `storage_upload` 检查报错。本地目录没有可供客户端直连的 S3 接口，直传配置只会让同步失败。
- **备份保留最新一份完成的**（`apps/api/src/lib/backup-prefix.ts`）：按 30 天清理时始终保留最新一份 `manifest.json` 为 `ok: true` 的备份。日备连续失败超过保留期时，单纯按时间清理会把所有可用备份删光。

## 后果

### 正面

- 不用 Cloudflare 也能完整部署，数据库和对象存储都可以放在自己手里。
- 官方 Desktop 构建可以直接连接自建服务器，自建方不必自己打包客户端。
- 业务代码与运行时解耦，测试运行的环境和自建生产环境是同一套。
- 存储命名不再暗示只能用 Cloudflare。

### 负面

- 迁移要成对维护，每次改 schema 都要写两份，CI 时间大约翻倍（API 测试跑两遍）。
- 写 SQL 多了一条约束：只能用两种方言的公共子集，评审时要留意。
- PostgreSQL 列类型为了和 SQLite 保持一致，牺牲了原生的时间与布尔类型。
- `local` 驱动的上传下载流量全部经过服务器，带宽与磁盘由部署方自己负责。
- 只支持单实例，没有高可用方案。
- 两种部署方式之间存在行为漂移风险，Cloudflare 入口需要保留独立的回归测试。
- 不做接口兼容：旧版 Desktop / Admin / CLI 不能连新服务端，升级时三端必须一起更新。已有部署的数据仍由迁移保留。

## 曾考虑的替代方案

- **改用 Kysely / Drizzle 等查询构建器**：方言问题由库处理，也有 D1 适配。但要重写 328 条 SQL，几乎改动每个路由，风险和工作量都远超手工统一约 80 处方言写法。等 SQL 规模再大一些可以重新评估。
- **运行时自动翻译整套 SQLite 方言到 PostgreSQL**：只靠正则改写，遇到边界情况很脆弱，出错也难排查。只保留占位符改写这一项机械转换。
- **只支持 SQLite**：实现最简单，但部署方明确需要 PostgreSQL，以便复用已有的数据库与备份体系。
- **在自建机器上运行 workerd / miniflare**：D1 / R2 的本地模拟不是为生产设计的，也接不上 PostgreSQL。
- **Desktop 保持固定地址，自建方自己打包**：实现最省事，但自建门槛太高，与「自建优先」的定位矛盾。
- **维护两套服务端代码**：没有必要，现有耦合点都可以收进端口。

## 参考

- [ADR-004](./004-master-cf-direct-r2.md) 主 CF + 直连 R2 · [ADR-008](./008-browser-metadata-single-r2.md) 单一存储账号 · [ADR-012](./012-d1-schema-squash.md) / [ADR-015](./015-d1-incremental-after-squash.md) 迁移规则 · [ADR-017](./017-per-device-sessions.md) 会话 · [ADR-022](./022-portable-package-license.md) 导出包
- 现状实现：`apps/api/src/app.ts`、`apps/api/src/worker.ts`、`apps/server/src/`、`apps/api/src/test/sqlite-d1.ts`、`apps/api/src/lib/presign.ts`、`apps/api/src/lib/storage-targets.ts`、`apps/server/src/admin-static.ts`、`Dockerfile`、`deploy/compose.yaml`、`packages/shared/src/api.ts`（客户端协议版本）、`apps/server/src/body-limit.ts`、`apps/server/src/client-ip.ts`
- [deployment.md](../deployment.md)、`ARCHITECTURE.md`（实施时同步更新）
