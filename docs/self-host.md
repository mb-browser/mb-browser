# 自建部署

MB Browser 的首选部署形态（[ADR-025](./adr/025-self-host-first-deployment.md)）：一个 Node 进程同时提供 API 与 Admin（`/admin/`），数据库用 SQLite（默认）或 PostgreSQL，对象存储用本机目录。Cloudflare 部署见 [deployment.md](./deployment.md)；从 0.2.x 升级见 [upgrade.md](./upgrade.md)。

- 单实例运行：同一数据目录只能有一个服务端进程。
- 官方不发布服务端镜像或二进制产物（GitHub Release 只有 Desktop 安装包），从源码构建。
- Desktop 与服务端的协议版本必须匹配：服务端升级后，旧版 Desktop 会提示「需要升级」（[api.md](./api.md#客户端协议版本)）。

## 1. Docker（推荐）

```bash
cp deploy/.env.example deploy/.env      # 填 JWT_SECRET、CONFIG_ENCRYPTION_KEY、INITIAL_ADMIN_PASSWORD
docker compose -f deploy/compose.yaml up -d --build
```

- Admin：`http://<主机>:8787/admin/`，用 `admin` / `INITIAL_ADMIN_PASSWORD` 登录。Desktop / CLI 的服务器地址填 `http://<主机>:8787`。
- 数据（SQLite 数据库、`storage/`、备份）都在卷 `mb-data`（容器内 `/data`）里。
- 改用 PostgreSQL：在 `deploy/.env` 里填 `POSTGRES_PASSWORD` 和 `MB_DATABASE_URL`（示例在 `.env.example`），启动时加 `--profile postgres`。
- 日志：`docker compose -f deploy/compose.yaml logs -f server`（JSON 行）。
- 镜像只在本机构建；多架构用 `docker buildx build --platform linux/amd64,linux/arm64 .`。
- 放在同机的反向代理后面时，把端口只发布到本机：`deploy/.env` 里设 `MB_PUBLISH_PORT=127.0.0.1:8787`（见 §4）。

密钥的生成与含义见 [secrets.md](./secrets.md)。

## 2. 直接运行 Node（Linux / macOS / Windows）

```bash
pnpm install
pnpm build:selfhost                # 产物：apps/server/dist/{main.js, migrations/, migrations-pg/, admin/}
JWT_SECRET=… CONFIG_ENCRYPTION_KEY=… INITIAL_ADMIN_PASSWORD=… \
MB_DATA_DIR=/srv/mb-browser node apps/server/dist/main.js
```

`dist/` 可以整个拷到目标机器运行，不需要 `node_modules`（Node ≥ 22.23）。只要 API、不要 Admin 时用 `pnpm build:server`。

- 每次启动自动应用未执行的迁移。
- 日志以 JSON 行输出到 stdout，由 systemd / Docker / 服务管理器收集。
- 同一数据目录只能跑一个进程（操作系统文件锁 `MB_DATA_DIR/server.lock`，进程崩溃时自动释放；共享同一卷的多个容器同样互斥），第二个进程拒绝启动。数据目录不要放在 NFS 等网络文件系统上，那里的文件锁不可靠。
- 收到 SIGTERM / SIGINT 后先等进行中的请求与计划任务（含正在上传的备份）结束，再等后台任务，最后关闭数据库；总时长受 `MB_SHUTDOWN_TIMEOUT_MS` 限制。

### systemd 示例

```ini
# /etc/systemd/system/mb-browser.service
[Unit]
Description=MB Browser server
After=network-online.target

[Service]
User=mbbrowser
EnvironmentFile=/etc/mb-browser.env
WorkingDirectory=/opt/mb-browser
ExecStart=/usr/bin/node /opt/mb-browser/main.js
Restart=on-failure
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

`/etc/mb-browser.env` 放第 3 节的变量，权限 `600`。

### Windows

Windows 可以直接用于生产（对象存储布局专门照顾了 Windows 的文件占用规则，见 [ADR-025](./adr/025-self-host-first-deployment.md)）。

```powershell
$env:JWT_SECRET = '…'; $env:CONFIG_ENCRYPTION_KEY = '…'; $env:INITIAL_ADMIN_PASSWORD = '…'
$env:MB_DATA_DIR = 'D:\mb-browser\data'
node D:\mb-browser\main.js
```

- 注册为服务：用 [NSSM](https://nssm.cc/) 或 WinSW 包装 `node main.js`，在服务配置里设置环境变量。停止时让服务管理器先发送 Ctrl+C（NSSM 默认如此），服务端按 SIGINT 优雅退出；直接结束进程会跳过等待。
- 杀毒软件 / 索引服务：把数据目录加入排除列表。它们打开文件会让替换短暂失败；服务端会重试，但排除后更稳定。
- 磁盘占用可能暂时偏高：正被下载的旧正文 Windows 不允许删除，留到下次写同一对象或下次启动时清理。
- 恢复备份同样先停服务，再运行 `node main.js restore …`（§6）。

## 3. 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `JWT_SECRET`、`CONFIG_ENCRYPTION_KEY` | — | 生产必填；缺失时拒绝启动 |
| `INITIAL_ADMIN_PASSWORD` | — | 首次启动、用户表为空时创建 `admin`（至少 12 位） |
| `MB_DATA_DIR` | `./data` | 数据根目录：数据库 `mb-browser.sqlite`、存储目录 `storage/`、临时目录都在这里 |
| `MB_DATABASE_PATH`、`MB_STORAGE_DIR` | 见上 | 相对 `MB_DATA_DIR` 解析，也可写绝对路径 |
| `MB_DATABASE_URL` | — | 设了即改用 PostgreSQL（`postgres://user:pass@host:5432/db`），与 `MB_DATABASE_PATH` 互斥 |
| `MB_DATABASE_POOL_MAX` | `10` | PostgreSQL 连接池上限 |
| `MB_HOST`、`MB_PORT`（或 `PORT`） | `0.0.0.0`、`8787` | 监听地址（Docker 镜像默认 `0.0.0.0`，容器内必须如此） |
| `MB_TRUST_PROXY` | 关 | 反向代理层数（`true` 等于 1）：按 `X-Forwarded-For` 倒数第 n 项取客户端 IP。不经代理时不要打开 |
| `MB_TRUSTED_PROXIES` | 回环 + 私有网段 | 只有来自这些地址（IP / CIDR，逗号分隔）的连接才采信 `X-Forwarded-For`；代理在公网（如 CDN）时改成它的地址段；`any` 表示全部采信 |
| `MB_MAX_UPLOAD_BYTES` | `4294967296`（4 GiB） | 同步 / 扩展 / 诊断包上传的请求体上限；其他请求固定 16 MiB。超限返回 413 |
| `MB_REQUEST_TIMEOUT_MS` | `3600000`（1 小时） | 单个请求的处理时限，`0` 为不限；慢速上行的大包上传需要足够长 |
| `MB_SCHEDULER` | 开 | 进程内计划任务：每 15 分钟检查错误率，每天 03:00 UTC 维护和备份 |
| `MB_SHUTDOWN_TIMEOUT_MS` | `25000` | 优雅退出时等待后台任务的上限 |
| `MB_ADMIN_DIR` | `dist/admin` | 托管的 Admin 目录；没有则不托管（日志里 `admin: null`） |
| `ENVIRONMENT` | `production` | `local` 只用于开发：缺密钥时使用仓库里公开的开发值和默认管理员口令，因此只允许监听回环地址 |

其余业务变量与 Cloudflare 部署同名同义，原样透传：`ADMIN_ORIGIN`、`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`、`ALERT_WEBHOOK_URL`、`ERROR_RATE_ALERT_THRESHOLD`、`LOG_PERSIST_LEVELS`、`EXTENSION_POLICY`、`EXTENSION_ALLOWLIST`、`LICENSE_KEY_PEPPER` / `LICENSE_SIGNING_PRIVATE_KEY` / `LICENSE_KEK`。含义见 [secrets.md](./secrets.md) 与 [deployment.md](./deployment.md)。

## 4. HTTPS 与反向代理

对外服务必须在前面放 HTTPS 反向代理，并设 `MB_TRUST_PROXY=1`。服务端只监听本机（`MB_HOST=127.0.0.1`，或 Docker 的 `MB_PUBLISH_PORT=127.0.0.1:8787`），避免绕过代理直连。

代理需要放开请求体大小和超时：全量同步包经服务端中转上传，可达数 GB。

**Caddy**（默认不限请求体）：

```caddyfile
mb.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

**nginx**：

```nginx
server {
  listen 443 ssl;
  server_name mb.example.com;
  # ssl_certificate …

  client_max_body_size 4g;          # 与 MB_MAX_UPLOAD_BYTES 一致；nginx 默认 1m 会让同步失败
  proxy_request_buffering off;      # 边收边转，不在代理上先落盘
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

用了 GitHub 登录时，`ADMIN_ORIGIN` 设为对外地址（如 `https://mb.example.com`），GitHub OAuth App 的回调地址为 `https://mb.example.com/api/auth/oauth/github/callback`（见 [secrets.md](./secrets.md)）。

## 5. 首次配置

1. 打开 `/admin/`，用 `admin` / `INITIAL_ADMIN_PASSWORD` 登录。
2. **Setup**：各检查项应通过。默认存储目标 `local-default` 经服务端中转上传（`proxy`），这是自建的正常形态。
3. 把服务器地址（如 `https://mb.example.com`）发给用户：Desktop 在登录页或 **设置 → 服务器** 填写，CLI 用 `pnpm cli settings set apiBaseUrl …`。
4. 按需建用户、代理档案、标签分组，见 [admin-guide.md](./admin-guide.md)；用户端见 [desktop-guide.md](./desktop-guide.md)。

**存储模式**：自建只能用 `proxy`。对象存在服务端本机目录，客户端无法直传，所以 Admin 拒绝把存储目标保存为 direct（`storage_direct_unsupported`），Setup 的 `storage_upload` 也会报错。direct（预签名直传）用于 Cloudflare R2 等外部存储。

## 6. 数据与备份

### 数据目录

```
<MB_DATA_DIR>/
  mb-browser.sqlite (+ -wal / -shm)   SQLite 数据库（PostgreSQL 部署没有）
  storage/
    objects/<key 各段>/                 每个对象一个目录：.mbdata-<version> 正文 + .mbobj 指针
    backups/…                          日备（也是对象）
  tmp/                                 快照临时文件
  server.lock                          数据目录锁
```

`storage/` 不是普通文件树：正文文件不可变、按版本命名，指针决定当前版本。不要手工改动或从中挑选文件恢复，**整个数据目录一起备份**（停服务后拷贝，或用文件系统快照）。写入顺序是正文 fsync → rename → 指针 fsync → rename，断电后要么是旧对象、要么是完整的新对象；读到被截断的正文会报错而不是返回残缺数据。

### SQLite 日备

每天 03:00 UTC（或 Admin → Setup →「立即备份」）对 SQLite 做 `VACUUM INTO` 整库快照，写入 `backups/sqlite/<时间戳>/`：

- `mb-browser.sqlite.gz`：压缩后的数据库。会话、令牌、限流计数、实例心跳、热日志等表只保留结构。
- `manifest.json`：sha256、大小、各表行数、最后一条迁移；最后写入，`ok: true` 才可恢复。
- 保留 30 天，但始终保留最新一份完成的备份（备份连续失败时不会把可用备份删光）。
- 快照在独立线程里做，不影响在线请求；需要 `MB_DATA_DIR/tmp` 所在盘有约「数据库大小 × 1.5 + 64 MiB」的剩余空间，不够时本次失败并告警。
- 日备和数据在同一块盘上：至少把 `storage/backups/` 同步到另一台机器或离线介质。

恢复（服务端必须先停止，运行中会拒绝）：

```bash
node main.js restore --list            # 列出备份：前缀、状态、大小、迁移版本
node main.js restore latest            # 恢复最新的成功备份
node main.js restore backups/sqlite/<时间戳>/
# Docker：先 stop server，再 docker compose -f deploy/compose.yaml run --rm server node main.js restore latest
```

- 恢复命令读取与服务端相同的环境变量（`MB_DATA_DIR` 等）。
- 先在数据库旁解压并校验 sha256 和 `integrity_check`，任何一步失败都不动原库。
- 原库（连同 `-wal` / `-shm`）改名为 `mb-browser.sqlite.pre-restore-<时间戳>` 保留，确认无误后再手动删除。
- 恢复后照常启动，快照之后新增的迁移会自动补上。所有用户需要重新登录。

### PostgreSQL

适合已有 PostgreSQL 运维与备份体系的场合；仍是单实例，选它不是为了横向扩展。

```bash
createdb --locale=C.UTF-8 --template=template0 mb_browser
MB_DATABASE_URL=postgres://mb:…@db.internal:5432/mb_browser \
JWT_SECRET=… CONFIG_ENCRYPTION_KEY=… MB_DATA_DIR=/srv/mb-browser node main.js
```

- 需要 PostgreSQL 13+，账号要能在目标库里建表。启动时自动应用 `migrations-pg/`。
- `MB_DATA_DIR` 仍然需要：存放对象存储和数据目录锁。
- 建议用 `C` / `C.UTF-8` 建库，列表排序与 SQLite 一致。
- **数据库备份不由服务端负责**：用 `pg_dump`、托管快照或 PITR。日备任务记录「外部管理」并跳过，`restore` 子命令只处理 SQLite。对象存储（`MB_DATA_DIR/storage`）仍需自行备份。

## 7. 升级

1. 备份数据目录（或至少确认最近一次日备 `ok: true`）。
2. 拉取新版本，`pnpm install && pnpm build:selfhost`（Docker：`docker compose … up -d --build`）。
3. 重启服务端，迁移自动应用；看 `/health` 和 Admin → Setup。
4. 版本说明里标了协议变化时，Desktop 需要同时升级，见 [upgrade.md](./upgrade.md)。

## 8. 排障

| 现象 | 原因与处理 |
|------|-----------|
| 启动报 `missing required environment variables` | 生产必须设 `JWT_SECRET` 与 `CONFIG_ENCRYPTION_KEY` |
| 启动报 `ENVIRONMENT=local … loopback` | 开发模式只能监听本机；对外服务去掉 `ENVIRONMENT=local` 并配置真实密钥 |
| 启动报数据目录已被占用 | 已有服务端进程在用同一 `MB_DATA_DIR` |
| 同步上传失败、代理返回 413 | 代理的请求体上限太小（nginx `client_max_body_size`），或超过 `MB_MAX_UPLOAD_BYTES` |
| 大包上传到一半断开 | 代理超时（`proxy_read_timeout`）或 `MB_REQUEST_TIMEOUT_MS` 太短 |
| 所有用户共用一个限流桶 / 登录锁定波及所有人 | 在代理后面但没设 `MB_TRUST_PROXY`；代理不在内网时还要设 `MB_TRUSTED_PROXIES` |
| Setup 的 `storage_upload` 报 direct 不可用 | 默认存储目标被设成了 direct，改回经服务器中转 |
| 读取对象报 `corrupted object` | 磁盘上的正文或指针损坏（断电、手工改动），从备份恢复数据目录 |
| 忘记管理员口令 | `node main.js reset-password admin`（Docker：`docker compose -f deploy/compose.yaml exec server node main.js reset-password admin`），见 [admin-guide.md §忘记口令](./admin-guide.md#忘记口令) |
| Desktop 显示「需要升级」 | 服务端协议版本高于该 Desktop，按提示升级 Desktop |
