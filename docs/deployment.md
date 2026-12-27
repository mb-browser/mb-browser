# 生产部署

mb-browser API 部署与客户端配置清单。

部署形态（[ADR-025](./adr/025-self-host-first-deployment.md)）：**自建 Node 服务端为首选**，Cloudflare Workers 为次选（官方试用环境使用）。下面先说明自建，之后的编号章节都属于 Cloudflare 部署。

## 自建（Node 服务端）

当前能力：SQLite（默认）或 PostgreSQL 数据库，存储用本地目录，单实例运行。服务端同源托管 Admin（`/admin/`），不需要另外部署。对象存储是可替换的端口：需要 S3 等存储时，按 `ObjectStore` 接口实现适配器并通过契约测试（见 ADR-025「修订：对象存储端口」）。

### 自建：Docker（推荐）

```bash
cp deploy/.env.example deploy/.env      # 填 JWT_SECRET、CONFIG_ENCRYPTION_KEY、INITIAL_ADMIN_PASSWORD
docker compose -f deploy/compose.yaml up -d --build
```

- Admin：`http://<主机>:8787/admin/`；Desktop / CLI 的服务器地址填 `http://<主机>:8787`。
- 数据（SQLite 数据库、`storage/`、备份）都在卷 `mb-data`（容器内 `/data`）里，备份时整卷一起备份。
- 改用 PostgreSQL：在 `deploy/.env` 里填 `POSTGRES_PASSWORD` 和 `MB_DATABASE_URL`（示例在 `.env.example`），再加 `--profile postgres` 启动。
- 对外服务请在前面放 HTTPS 反向代理，并设 `MB_TRUST_PROXY=1`。
- 容器内运行恢复命令：先 `docker compose -f deploy/compose.yaml stop server`，再 `docker compose -f deploy/compose.yaml run --rm server node main.js restore latest`。
- 镜像只构建、不发布；多架构用 `docker buildx build --platform linux/amd64,linux/arm64 .`。

### 自建：直接运行 Node

```bash
pnpm install
pnpm build:selfhost                # 产物：apps/server/dist/{main.js, migrations/, migrations-pg/, admin/}
JWT_SECRET=… CONFIG_ENCRYPTION_KEY=… INITIAL_ADMIN_PASSWORD=… \
MB_DATA_DIR=/srv/mb-browser node apps/server/dist/main.js
```

`dist/` 可以整个拷到目标机器运行，不需要 `node_modules`（Node ≥ 22.23）。只要 API、不要 Admin 时用 `pnpm build:server`。

| 变量 | 默认 | 说明 |
|------|------|------|
| `JWT_SECRET`、`CONFIG_ENCRYPTION_KEY` | — | 生产必填；缺失时拒绝启动（`ENVIRONMENT=local` 时使用开发默认值） |
| `INITIAL_ADMIN_PASSWORD` | — | 首次启动、用户表为空时创建 `admin` |
| `MB_DATA_DIR` | `./data` | 数据根目录：数据库 `mb-browser.sqlite` 和存储目录 `storage/` 都放在这里 |
| `MB_DATABASE_PATH`、`MB_STORAGE_DIR` | 见上 | 相对 `MB_DATA_DIR` 解析，也可写绝对路径 |
| `MB_DATABASE_URL` | — | 设了即改用 PostgreSQL（`postgres://user:pass@host:5432/db`），与 `MB_DATABASE_PATH` 互斥；见下文「自建：PostgreSQL」 |
| `MB_DATABASE_POOL_MAX` | `10` | PostgreSQL 连接池上限 |
| `MB_HOST`、`MB_PORT`（或 `PORT`） | `0.0.0.0`、`8787` | 监听地址 |
| `MB_TRUST_PROXY` | 关 | 部署在反向代理后面时设为代理层数（`true` 等于 1），限流按 `X-Forwarded-For` 倒数第 n 项取客户端 IP；不经代理时不要打开 |
| `MB_SCHEDULER` | 开 | 进程内计划任务：每 15 分钟检查错误率，每天 03:00 UTC 维护和备份 |
| `MB_SHUTDOWN_TIMEOUT_MS` | `25000` | 收到 SIGTERM 后，等待后台任务完成的上限 |
| `MB_ADMIN_DIR` | `dist/admin` | 托管的 Admin 目录；默认用打包产物旁的 `admin/`，没有则不托管（日志里 `admin: null`） |

其余业务变量（`ALERT_WEBHOOK_URL`、`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`、`ADMIN_ORIGIN`、许可相关密钥等）与 Worker 同名同义，原样透传。

- 每次启动都会自动应用未执行的迁移。
- 日志以 JSON 行输出到 stdout。
- 本地开发用 `pnpm dev:server`，数据放在 `apps/server/.data`；`pnpm dev:desktop` 默认也连它。
- 同一数据目录只能跑一个服务端进程（操作系统文件锁 `MB_DATA_DIR/server.lock`，进程崩溃时自动释放；共享同一卷的多个容器同样互斥），第二个进程会拒绝启动。数据目录不要放在 NFS 等网络文件系统上，那里的文件锁不可靠。
- 收到 SIGTERM 后先等进行中的请求与计划任务（含正在上传的备份）结束，再等后台任务，最后关闭数据库；总时长受 `MB_SHUTDOWN_TIMEOUT_MS` 限制。
- 默认存储目标 `local-default` 经服务端中转上传，这是自建的正常形态，不影响 `/health`。

### 自建：PostgreSQL

适合已有 PostgreSQL 运维与备份体系的场合；仍是单实例，选它不是为了横向扩展。

```bash
createdb --locale=C.UTF-8 --template=template0 mb_browser   # 排序规则见下
MB_DATABASE_URL=postgres://mb:…@db.internal:5432/mb_browser \
JWT_SECRET=… CONFIG_ENCRYPTION_KEY=… INITIAL_ADMIN_PASSWORD=… \
MB_DATA_DIR=/srv/mb-browser node apps/server/dist/main.js
```

- 需要 PostgreSQL 13+；账号要能在目标库里建表。启动时自动应用 `migrations-pg/`，记录表同为 `d1_migrations`。
- `MB_DATA_DIR` 仍然需要：存放本地存储目录和数据目录锁。
- 排序规则：建议用 `C` / `C.UTF-8` 建库，列表排序与 SQLite 一致；其它 locale 功能不受影响，只是带中文或大小写混排的排序可能不同。
- **备份不由服务端负责**：用 `pg_dump`、托管服务的快照或 PITR。服务端的日备任务会记录「外部管理」并跳过，Setup 的 `db_backup` 检查显示「外部管理」，`restore` 子命令只处理 SQLite。
- 日志里只记录库的主机与库名，不输出连接串里的口令。

### 自建：备份与恢复（SQLite）

每天 03:00 UTC（或 Admin → 设置 → 立即备份）对 SQLite 做 `VACUUM INTO` 整库快照，写入对象存储 `backups/sqlite/<时间戳>/`，保留 30 天：

- `mb-browser.sqlite.gz`：gzip 压缩的数据库文件。快照里会话、令牌、限流计数、实例心跳、热日志等表只保留结构、不留数据（清单同 D1 备份的排除表）。
- `manifest.json`：sha256、大小、各表行数、最后一条迁移；最后写入，`ok: true` 才可恢复。
- 快照在独立线程里做，不影响在线请求；需要临时目录（`MB_DATA_DIR/tmp`）所在盘有约「数据库大小 × 1.5 + 64 MiB」的剩余空间，不够时本次备份失败并告警。

恢复（服务端必须先停止，运行中会拒绝）：

```bash
node apps/server/dist/main.js restore --list            # 列出备份：前缀、状态、大小、迁移版本
node apps/server/dist/main.js restore latest            # 恢复最新的成功备份
node apps/server/dist/main.js restore backups/sqlite/<时间戳>/
```

- 恢复命令读取与服务端相同的环境变量（`MB_DATA_DIR` 等）。
- 先在数据库旁解压并校验 sha256 和 `integrity_check`，任何一步失败都不动原库。
- 原库（连同 `-wal` / `-shm`）改名为 `mb-browser.sqlite.pre-restore-<时间戳>` 保留，确认无误后再手动删除。
- 恢复后照常启动；快照之后新增的迁移会在启动时补上。所有用户需要重新登录。
- 备份和数据放在同一块盘上并不安全：应把 `MB_STORAGE_DIR`（至少 `backups/`）同步到另一台机器或离线介质。

## 前置条件（Cloudflare）

- 已启用 Workers、D1、R2 的 Cloudflare 账号
- 运维机器上执行 `wrangler login`
- Node.js ≥ 22.23，pnpm ≥ 9

## 生产顺序（摘要）

```bash
# 0. 指定账户（不写进仓库；所有 cf:* / deploy:* / migrate:remote 都需要）
export CLOUDFLARE_ACCOUNT_ID=<account-id>

# 1. 首次引导 Cloudflare 资源（D1 database_id 自动写入被忽略的 apps/api/wrangler.jsonc）
pnpm cf:bootstrap

# 2. 确认 apps/api/wrangler.jsonc 已有真实 database_id 且与 example 一致
pnpm deploy:check

# 3. 应用远程 D1 迁移
pnpm migrate:remote

# 4. 构建 Admin 并部署 Worker（Admin 作为 Worker 静态资源一起发布；wrangler.jsonc 不含 JWT/CONFIG vars）
pnpm deploy:api

# 5. 上传生产密钥（CONFIG_ENCRYPTION_KEY 交互输入或从 stdin / 环境变量读；已存在的 secret 自动跳过）
pnpm cf:put-secrets

# 6. 打开 https://<your-worker>.workers.dev/admin/：Setup + 对象存储（平台 R2 凭证）
```

各步细节见下文 §1–§9。

## 1. 引导 Cloudflare 资源（首次）

```bash
pnpm cf:bootstrap
```

账户 ID 不写进仓库，所有 `cf:*` / `deploy:*` / `migrate:remote` 命令都从环境变量读取，未设置时直接报错退出：

```bash
export CLOUDFLARE_ACCOUNT_ID=<拥有 D1/R2 的账户 ID>   # `wrangler whoami` 可查
```

`apps/api/wrangler.jsonc` 被 git 忽略，仓库只跟踪 `apps/api/wrangler.jsonc.example`（无 `account_id`，D1 `database_id` 为占位符 `00000000-…`）：

- `pnpm install` 时若缺少 `wrangler.jsonc`，会从 example 复制一份，本地开发（`pnpm dev:api`、E2E）直接可用；
- `pnpm cf:bootstrap` 会把远端 D1 的真实 `database_id` 写入本地 `wrangler.jsonc`（已有不同的真实 ID 时不覆盖，只提示）；
- `pnpm deploy:api` 与 `pnpm migrate:remote` 前会检查：本地文件存在、`database_id` 不是占位符、`CLOUDFLARE_ACCOUNT_ID` 已设置；
- 修改绑定 / cron / vars 时同时改 example 与本地文件；`pnpm deploy:check` 会报告两者除标识外的差异。

若不存在则创建（以下为 `wrangler.jsonc.example` 中的默认名，可在 wrangler 配置中修改）：

- D1 数据库 `mb-browser-db`
- R2 桶 `mb-browsers`
- 应用**本地**迁移

`cf:bootstrap` 创建 D1 后会用 `wrangler d1 list --json` 查到它的 ID，写入本地 `apps/api/wrangler.jsonc`。查不到或已有不同 ID 时只提示，需要手动编辑该文件（它不进 git）。

## 2. 应用 D1 迁移

`0001_schema.sql` 为冻结基线；**之后增量 apply**（[ADR-015](./adr/015-d1-incremental-after-squash.md)）。生产常规升级禁止 delete/recreate D1。

**本地开发：**

```bash
pnpm migrate:local
```

**生产：**

```bash
pnpm migrate:remote
```

## 3. 部署 Worker

**首次部署前**确认 `wrangler.jsonc` **不含** `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` 的 `vars`（本地开发用 `apps/api/.dev.vars`，见 `.dev.vars.example`）。若曾用 `vars` 部署过，也必须先重新 deploy 清掉远程 plain binding，之后才能 `secret put`。

```bash
pnpm deploy:api
```

会先构建 Admin（`scripts/build-admin.mjs` → `apps/admin/dist-mounted`），再由 Wrangler bundle 并部署 Worker（入口 `apps/api/src/worker.ts`，应用本体 `app.ts`）；`wrangler.jsonc` 的 `assets.directory` 指向该目录，Admin 随 Worker 一起发布在 `/admin/`。

旧部署本地 `wrangler.jsonc` 里的 `"main": "src/index.ts"` 会在 `pnpm install` / `pnpm deploy:api` 时自动改成 `src/worker.ts`。

Worker 必须先存在；`wrangler secret put` 才能绑定到该脚本。

## 4. 设置生产密钥

生产需要两个 Wrangler secret（全局 `API_TOKEN` 已移除 — 见 [ADR-005](./adr/005-jwt-only-auth.md)）。

详情：**[secrets.md](./secrets.md)**。

在 **`pnpm deploy:api` 成功之后**执行（顺序不可颠倒，否则可能报 `Binding name already in use`）：

```bash
# 生成并自行保管 CONFIG_ENCRYPTION_KEY（脚本不会保存）
openssl rand -base64 32

# INITIAL_ADMIN_PASSWORD 可选但首次部署强烈建议：空库时用它创建 admin（从环境变量读，不进 shell 参数）
INITIAL_ADMIN_PASSWORD='<strong-password>' pnpm cf:put-secrets
```

| Secret | 用途 | 设置方式 |
|--------|------|----------|
| `JWT_SECRET` | 签发与校验用户 JWT（Admin + CLI + Desktop 登录后） | `pnpm cf:put-secrets` 自动生成 |
| `CONFIG_ENCRYPTION_KEY` | AES-GCM 加密 D1 中存储的 R2 凭证 | 运维手动生成；`pnpm cf:put-secrets` 交互输入（不回显）或从 stdin / 同名环境变量读，**不接受 argv** |
| `INITIAL_ADMIN_PASSWORD` | 空库时首个 `admin` 的口令；未设置则生产不创建管理员；至少 12 位，过短时脚本拒绝上传 | `pnpm cf:put-secrets` 从同名环境变量读取 |
| `LICENSE_KEK` / `LICENSE_KEY_PEPPER` / `LICENSE_SIGNING_PRIVATE_KEY` | ADR-022 导出包许可 | `pnpm cf:put-license-secrets`，见 [standalone-package runbook](./runbooks/standalone-package.md) |
| `ALERT_WEBHOOK_URL`（可选） | 备份失败 / stale 心跳等 webhook 告警 | `wrangler secret put ALERT_WEBHOOK_URL`（未设置则跳过告警） |

> **重跑安全**：`cf:put-secrets` / `cf:put-license-secrets` 先用 `wrangler secret list` 查看现状，已存在的 secret 默认**跳过**，不会因重跑生成新 `JWT_SECRET`（全体掉线）或新 KEK（导出包全部失效）。确需轮换时用 `--rotate <NAME>`；覆盖 `LICENSE_KEK` / `LICENSE_KEY_PEPPER` / `LICENSE_SIGNING_PRIVATE_KEY` / `CONFIG_ENCRYPTION_KEY` 会打印后果并要求输入 `ROTATE` 确认，非交互环境需加 `--yes`。

## 5. 验证 API

```bash
curl -s https://<your-worker>.workers.dev/health | jq
```

期望 `status: "healthy"`（secrets 已设置、但默认存储目标仍为经服务器中转时为 `"degraded"`）。

### Cron：D1 → R2 日备

`apps/api/wrangler.jsonc` 已配置：

```jsonc
"triggers": {
  "crons": ["0 3 * * *", "*/15 * * * *"]
}
```

每天 03:00 UTC 导出白名单元数据表到 R2 前缀 `backups/d1/{timestamp}/`，并清理超过 30 天的旧备份。部署 Worker 后 Cron 自动生效。**恢复只使用带 `manifest.json` 且 `ok: true` 的前缀**；失败备份会留下 `ok: false` 并尽量清理不完整表文件。

每 15 分钟执行错误率检查：窗口内 `error` 总数 ≥ `ERROR_RATE_ALERT_THRESHOLD`（默认 3，`0` 关闭）时通过 `ALERT_WEBHOOK_URL` 告警，发送成功后 1 小时冷却。未配置 webhook 或投递失败时不写冷却标记，下个窗口重试。

每日 Cron 的各子任务（备份、备份修剪、日志归档 / 修剪、诊断包清理、孤儿前缀、bundle staging、扩展 GC、运行时表清理、stale 告警）逐项隔离执行：某一步抛错只记 `cron.step.fail` 日志并发 `cron_step_fail` 告警，后续步骤照常执行。

同一 Cron 还处理 **Worker 应用日志**（`app_logs`）：

| 项 | 说明 |
|----|------|
| 热库 | D1 `app_logs`，约 **45 天**；每次 Cron 修剪过期行，但**只删已归档月份**（`app_settings.app_logs_archived_through` 水位线之前），归档失败的月份不会被修剪 |
| 冷归档 | 每天检查所有已结束、尚未归档的 UTC 自然月，按月导出到 R2 `backups/logs/{YYYY-MM}.jsonl.gz`（按 2000 行分页读取、流式 gzip），成功后删已归档 D1 行并推进水位线；失败的月份次日重试 |
| 冷保留 | **12 个自然月**；更旧对象每次 Cron 删除 |
| Admin | `/mbbrowser/logs` 查热库；Archives 列表/下载；`POST /api/admin/logs/archives/run` 可立即补归档所有未归档的已结束月份 |
| 诊断包 | R2 `client-logs/`（用户显式同意后上传），保留 **30 天**，每次 Cron 清理 |

运行时表清理（每日 Cron）：

| 表 | 规则 |
|----|------|
| `instances` | 心跳超过 **24 小时**仍为 running 的实例置为 `stopped`；已停止超过 **30 天**的行删除。Admin 快照 / 恢复 / 克隆的「仍有运行实例」检查也只认心跳未 stale（2 分钟内）的实例 |
| `sync_log` / `takeover_requests` | 按 `app_settings.runtime_retention_days` 保留（默认 **180** 天，范围 7–3650） |
| 各 `*_audit` 表 | 默认不删，保留期由运营方决定 |

手动触发（admin JWT）：

```bash
curl -s -X POST https://<your-worker>.workers.dev/api/admin/ops/d1-backup \
  -H "Authorization: Bearer <admin-jwt>" | jq
```

Admin → Setup 也可点「Run backup now」。新鲜度出现在 Setup 检查项 `db_backup`（>48h 或失败则 not ok），**不会**单独把公开 `/health` 打成 503。

可选告警：设置 `ALERT_WEBHOOK_URL` 后，Cron/手动备份失败、日志月归档失败（`log_archive_fail`）、每日维护某一步抛错（`cron_step_fail`）、Cron 检测到 stale heartbeat（聚合一条）、以及 15 分钟错误率超阈值会 POST JSON 到该 URL。未设置时仅跳过告警（不影响备份/归档）。

## 6. Admin

Admin 不单独部署：`pnpm deploy:api` 先以 base `/admin/`、空 `VITE_API_BASE_URL`（同源）构建 Admin 到 `apps/admin/dist-mounted/admin/`，再作为 Worker 静态资源发布，访问 `https://<your-worker>.workers.dev/admin/`。API 路径不变（`/api/*`、`/login`、`/refresh-token`、`/health`），Admin 用 hash 路由。安全响应头由构建写入 `dist-mounted/_headers`（见 [security.md](./security.md#响应头)）。

只构建不部署用 `pnpm build:admin`。本地开发仍用 `pnpm dev:admin` + Vite 代理，无需设置 `VITE_API_BASE_URL`。

### 只开放 GitHub 登录的托管环境

公开试用环境可以只保留 GitHub 登录（ADR-023），并在登录页提供客户端下载：

1. 管理员先用口令登录 Admin，在 **登录方式** 里绑定 GitHub。
2. 构建 Admin 时设置构建变量（`build:admin` 透传 shell 环境变量）：

   ```bash
   VITE_PASSWORD_LOGIN=false VITE_RELEASES_REPO=<owner>/<repo> \
     pnpm deploy:api    # 自建用 pnpm build:selfhost
   ```

3. Desktop 安装包同样设置 `VITE_PASSWORD_LOGIN=false`（CI 从仓库变量读取，见 §10）。
4. `VITE_PASSWORD_LOGIN` 只隐藏界面；要让管理员账号也无法用口令登录，在 D1 把它的 `password_hash` 设为 `!oauth-only`（与 GitHub 首次登录建出的账号相同），并删除不再需要的 `INITIAL_ADMIN_PASSWORD` secret：

   ```bash
   pnpm --filter @mb-browser/api exec wrangler d1 execute mb-browser-db --remote \
     --command "UPDATE users SET password_hash='!oauth-only' WHERE username='admin' AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=users.id)"
   pnpm --filter @mb-browser/api exec wrangler secret delete INITIAL_ADMIN_PASSWORD
   ```

   GitHub 授权出问题时，用同样方式给管理员写一个新的口令哈希即可恢复。

## 7. 配置 Admin（生产就绪）

1. 打开 `https://<your-worker>.workers.dev/admin/`，用 `admin` / `INITIAL_ADMIN_PASSWORD` 登录（生产没有默认口令；缺 `JWT_SECRET` 时登录返回 503）
2. **MB Browser → Setup** — 关键检查项通过
3. **MB Browser → 对象存储** — **平台级** R2 直连凭证（一次性，非 per-Browser）：
   - 新增存储目标：上传方式选**预签名直传**，Endpoint 填 `https://<account_id>.r2.cloudflarestorage.com`，填 bucket 与 R2 API token
   - 设为**默认**

   分步说明（Dashboard 创建 R2 Token、Admin 字段、验证与排错）：**[runbooks/production-cloudflare-r2-setup.md](./runbooks/production-cloudflare-r2-setup.md)**。

产品边界见 [product.md](./product.md)（部署 vs 运维）。

## 8. 配置客户端

Desktop / CLI 设置（CLI 未全局安装时用 `pnpm cli`，见 [development.md §CLI 调用方式](./development.md#cli-调用方式)）：

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl https://<your-worker>.workers.dev
API_PASSWORD=<password> pnpm cli login <username>
```

或在 Desktop **Settings** 填写 Worker URL 并登录（与 CLI 共用 `~/.mb-browser/settings.json`）。  
**Settings → 对象存储（来自服务器）** 上传模式应显示直传对象存储。

## 9. 验证直连 R2 上传

API 运行且已配置生产 CF 账号时：

```bash
API_BASE_URL=https://<worker> API_PASSWORD=<password> pnpm test:r2
```

## 10. Desktop 打包（可选：代理内核）

生产包的内置 API 地址来自构建期 `VITE_API_BASE_URL`：本地打包复制 `apps/desktop/.env.production.example` 为 `.env.production` 并填写；CI `pack` job 从仓库变量 `VITE_API_BASE_URL` 注入，并设置 `MB_BROWSER_REQUIRE_API_BASE_URL=1`，变量缺失时构建失败，不会产出指向 `127.0.0.1:8787` 的安装包。CI workflow 声明最小 `permissions: contents: read`，第三方 action 固定到 commit SHA（注释标注对应版本）。

可选构建变量 `VITE_PASSWORD_LOGIN=false`：登录页隐藏账号密码表单，只保留 GitHub 登录（托管试用版）；CI 从同名仓库变量读取，不设置则保留密码登录。

### 发布到 GitHub Release

推送与 `apps/desktop/package.json` 版本一致的 tag（如 `0.2.0`，不带 `v`）会触发 `.github/workflows/release.yml`：

1. 先建草稿 Release；
2. macOS（arm64 `dmg`）、Windows（x64 安装器）、Linux（x64 `AppImage` / `deb`）各自打包上传，每个文件另传一份不带版本号的固定名副本（如 `MB-Browser-macOS-arm64.dmg`），供 Admin 登录页的下载按钮使用；
3. 全部成功后补上 `SHA256SUMS.txt` 并转为正式发布。任何平台失败只留下草稿。

需要仓库变量 `VITE_API_BASE_URL`（必填）与 `VITE_PASSWORD_LOGIN`（可选）。

**新版本提示**：打包时 `VITE_RELEASES_REPO` 默认取当前仓库（可用同名仓库变量覆盖）。安装后的 Desktop 启动 30 秒后、之后每 6 小时查一次该仓库的 `releases/latest`，有更新版本时在界面顶部提示，「下载」在系统浏览器打开 Release 页面，「忽略此版本」写入本机 `settings.json` 的 `dismissedUpdateVersion`。请求失败静默跳过；不自动下载安装。未设置该变量（自建、开发构建）时不检查。

安装包暂未签名，签名与公证见 [desktop-release-hardening.md](./runbooks/desktop-release-hardening.md)。私有仓库的 Release 访客无法下载，登录页的下载链接在仓库公开后才可用。

`pnpm pack:win` / `pack:mac` / `pack:linux` 会**先自动取回并校验**对应平台的 mihomo（约 22MB），再打包；也可手动执行：

```bash
node scripts/fetch-proxy-core.mjs                 # 当前平台
node scripts/fetch-proxy-core.mjs --platform win32 --arch x64
node scripts/fetch-proxy-core.mjs --all           # 三端全量（各自目录，不互相覆盖）
```

下载按平台 / 架构分目录保存到 `apps/desktop/vendor/proxy-core/<platform>-<arch>/`；单目标模式再把该目标「激活」到 `apps/desktop/vendor/proxy-core/mihomo(.exe)`（`--all` 只激活与本机匹配的目标）。激活的二进制会被 electron-builder 复制到 `resources/proxy-core/`（子目录不入包）；运行时也可用 `MB_PROXY_CORE_BIN` 覆盖。**没有内核时，绑定 `core` 档案的 Browser 启动会失败（fail-closed），不会直连。**

## 11. 上线门槛（ADR-020/021）

**发布顺序固定：** D1 `0010`/`0011`/`0012`/`0013` → Worker → Admin → Desktop。新 Desktop 依赖 `proxy_profile_id` / 扩展权限列等，不能先于 API 发布。

上线前至少通过：

```bash
pnpm typecheck
pnpm test
pnpm check:binaries
pnpm check:cloak-webrtc
```

供应链：mihomo 启动前按同目录 `proxy-core.lock.json` 校验解包后 sha256；CloakBrowser 启动前按 `resources/binaries.lock.json` 校验关键可执行文件 sha256/size；`check:binaries` 同步检查两组 lock。生产禁止 `MB_PROXY_CORE_BIN` / `CLOAKBROWSER_BINARY_PATH` 覆盖。打包/签名/公证/更新清单见 [desktop-release-hardening.md](./runbooks/desktop-release-hardening.md)。

真实链路（可选，节点配置只在本地忽略文件）：

```bash
E2E_PROXY_NODE_JSON=/abs/path/node.json \
E2E_PROXY_EXPECT_COUNTRY=US \
E2E_PROXY_EXPECT_TIMEZONE=America/Los_Angeles \
pnpm --filter @mb-browser/desktop exec playwright test e2e/proxy-profile-real-node.spec.ts
```

该用例覆盖：Admin API 建单节点档案 → 绑定 Browser → 上传 MV3 扩展 → Desktop 真实启动 → 扩展注入 + 出口 IP + geo → Stop。没有节点配置时自动 skip，不会把密钥带进仓库。

发布前数据与回滚门槛：

- [data-recovery-drill.md](./runbooks/data-recovery-drill.md)：当前 schema 的 D1 备份/恢复（白名单内各表、`restoreOrder`）与密钥轮换流程。
- [linux-packaging.md](./runbooks/linux-packaging.md)：AppImage + deb；deb 目标需要 `ar`/binutils。

### 发布检查清单

1. 确认工作树干净且与发布提交一致；`pnpm typecheck && pnpm test`。
2. 迁移前触发一次 D1 备份（Admin → Setup → Run backup now，或 `POST /api/admin/ops/d1-backup`），确认 manifest `ok: true`，记录 prefix 与表数。
3. 只读核对远端迁移状态：`pnpm exec wrangler d1 migrations list <d1-name> --remote --config wrangler.jsonc`（在 `apps/api` 下执行）。
4. `pnpm migrate:remote`，再用 `SELECT name FROM pragma_table_info('<table>')` 抽查新增列。
5. `pnpm deploy:api`（含 Admin），**轮询** `/health` 直到 200（不要只看一次）。
6. 新 Worker 上线后再触发一次备份，确认 manifest 覆盖当前 schema 的全部白名单表。
7. 记录当前 Worker 版本（`wrangler deployments list`），作为回滚目标（Admin 随 Worker 版本一起回滚）。
8. Desktop 安装包完成签名/公证后再分发。

**部署后冒烟：** 建一个扩展 + core 档案并绑定 → 启动一次 → 确认出口/geo → Stop；确认端口/PID/配置目录/mihomo 均回收，再观察 `/health`、Admin Metrics/Logs 和备份。

**扩展信任：** 默认 `EXTENSION_POLICY=open`（兼容）；生产建议 `EXTENSION_POLICY=allowlist` + `EXTENSION_ALLOWLIST=<sha256 或规范化名称,...>`。allowlist 为空会拒绝所有扩展；上传被拒会清理 staging 并记录 `browser.extension.policy_deny`。

**回滚：** D1 增量只向前；`0010`/`0011`/`0013` 为新增表/列，回滚 Worker/Admin/Desktop 时不要删除扩展或代理档案数据。生产密钥轮换见 [secrets.md](./secrets.md)。

## 部署前脚本

```bash
pnpm deploy:check
```

运行 `wrangler whoami` 并打印迁移/密钥提醒。

## 回滚

- Worker：`wrangler deployments list` 找到上一稳定版本，`wrangler rollback <version-id> -m "rollback: <reason>" -y`（在 `apps/api` 下带 `--config wrangler.jsonc`）。rollback 报成功不等于立即可用，可能短暂返回 `error code: 1101`；**回滚后必须轮询 `/health` 直到 200 或超时**（例如 12 次 × 5s）。超时不要连续叠加 rollback，改为 fresh deploy 已知良好提交。rollback 不回滚 secrets。
- D1：迁移仅向前，无 down migration；数据事故按 [data-recovery-drill.md](./runbooks/data-recovery-drill.md) 恢复到新 D1 / 新 bucket，校验后再切换绑定，不要直接 delete/recreate 生产库。
- Admin：作为 Worker 静态资源随 Worker 版本一起回滚，无需单独处理。
- Desktop：重新分发上一稳定安装包；不要删除用户数据目录。
- 轮换 `CONFIG_ENCRYPTION_KEY`：在 Admin → 对象存储 **重新保存**平台 R2 凭证。见 [secrets.md](./secrets.md)。
- 密钥被恶意篡改 / 泄露：见 [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md)。
