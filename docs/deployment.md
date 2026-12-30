# Cloudflare 部署与发版

Cloudflare Workers + D1 + R2 部署（官方试用环境使用），以及 Desktop 发版流程。

部署形态见 [ADR-025](./adr/025-self-host-first-deployment.md)：**自建 Node 服务端为首选**，见 [self-host.md](./self-host.md)；本文是次选的 Cloudflare 形态。版本升级（含 0.2.x → 0.3.0 切换清单）见 [upgrade.md](./upgrade.md)，密钥见 [secrets.md](./secrets.md)。

## 前置条件（Cloudflare）

- 已启用 Workers、D1、R2 的 Cloudflare 账号
- 运维机器上配置 Cloudflare 凭据：推荐账户 API Token（见下文「运维凭据」）；临时操作也可以 `wrangler login`
- Node.js ≥ 22.23，pnpm ≥ 9

## 运维凭据（API Token）

日常部署推荐用账户 API Token，不依赖浏览器登录，权限也可以收窄到这一个账户。账户 ID 和 Token 写进仓库外的一个文件，只给自己读写：

```bash
mkdir -p ~/.config/mb-browser && chmod 700 ~/.config/mb-browser
$EDITOR ~/.config/mb-browser/cloudflare.env   # 在编辑器里写，不要贴进 shell 历史或聊天记录
chmod 600 ~/.config/mb-browser/cloudflare.env
```

```bash
# ~/.config/mb-browser/cloudflare.env
export CLOUDFLARE_ACCOUNT_ID=<账户 ID>
export CLOUDFLARE_API_TOKEN=<API Token>
```

需要时在当前 shell 里加载，不写进 `~/.zshrc`（那样每个程序都拿得到）：

```bash
source ~/.config/mb-browser/cloudflare.env && pnpm deploy:check
```

Wrangler 读到 `CLOUDFLARE_API_TOKEN` 就不再需要 `wrangler login`；`wrangler whoami` 会显示「logged in with an Account API Token」。

在 Cloudflare 控制台 → My Profile → API Tokens → Create Token，从「Edit Cloudflare Workers」模板开始，Account Resources 只选这一个账户，建议设置过期时间：

| 权限 | 用途 |
|------|------|
| Account · Workers Scripts · Edit | `deploy:api`（Worker 与 Admin 静态资源）、`wrangler secret` |
| Account · D1 · Edit | `migrate:remote`、`d1 execute`、`d1 export` |
| Account · Account Settings · Read | 让 Wrangler 确认账户 |
| Account · Workers R2 Storage · Edit | 可选：`cf:bootstrap` 建桶、检查 R2 时需要；日常部署用不到 |

这个 Token 只给运维命令用。Admin「对象存储」表单要的是 R2 的 S3 兼容访问密钥，另行创建，见 [cloudflare-r2-direct-upload.md](./runbooks/cloudflare-r2-direct-upload.md)。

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

忘记管理员口令：`pnpm cf:reset-password admin`（直接改线上 D1，新口令不回显输入），见 [admin-guide.md §忘记口令](./admin-guide.md#忘记口令)。

### 只开放 GitHub 登录的托管环境

公开试用环境可以只保留 GitHub 登录（ADR-023）。登录页默认就有客户端下载（上游仓库的最新 Release），fork 用 `VITE_RELEASES_REPO=<owner>/<repo>` 换成自己的仓库，`VITE_RELEASES_REPO=off` 关闭：

1. 管理员先用口令登录 Admin，在 **登录方式** 里绑定 GitHub。
2. 构建 Admin 时设置构建变量（`build:admin` 透传 shell 环境变量）：

   ```bash
   VITE_PASSWORD_LOGIN=false pnpm deploy:api    # 自建用 pnpm build:selfhost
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

   分步说明（Dashboard 创建 R2 Token、Admin 字段、验证与排错）：**[runbooks/cloudflare-r2-direct-upload.md](./runbooks/cloudflare-r2-direct-upload.md)**。

产品边界见 [product.md](./product.md)（部署 vs 运维）。

## 8. 配置客户端

Desktop / CLI 设置（CLI 未全局安装时用 `pnpm cli`，见 [development.md §CLI 调用方式](./development.md#cli-调用方式)）：

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl https://<your-worker>.workers.dev
API_PASSWORD=<password> pnpm cli login <username>
```

Desktop 在登录页或 **设置 → 服务器** 填写 Worker 地址（Desktop 不读 CLI 的 `apiBaseUrl`，见 [desktop-guide.md](./desktop-guide.md)）。  
**设置 → 对象存储（来自服务器）** 上传模式应显示直传对象存储。

## 9. 验证直连 R2 上传

API 运行且默认存储目标为预签名直传时：

```bash
API_BASE_URL=https://<worker> API_PASSWORD=<password> pnpm test:r2
```

## 10. Desktop 打包（可选：代理内核）

生产包的内置 API 地址来自构建期 `VITE_API_BASE_URL`：本地打包复制 `apps/desktop/.env.production.example` 为 `.env.production` 并填写；CI `pack` job 从仓库变量 `VITE_API_BASE_URL` 注入，并设置 `MB_BROWSER_REQUIRE_API_BASE_URL=1`，变量缺失时构建失败，不会产出指向 `127.0.0.1:8787` 的安装包。CI workflow 声明最小 `permissions: contents: read`，第三方 action 固定到 commit SHA（注释标注对应版本）。

可选构建变量 `VITE_PASSWORD_LOGIN=false`：登录页隐藏账号密码表单，只保留 GitHub 登录（托管试用版）；CI 从同名仓库变量读取，不设置则保留密码登录。

### 发布到 GitHub Release

推送与 `apps/desktop/package.json` 版本一致的 tag（如 `0.3.0`，不带 `v`）会触发 `.github/workflows/release.yml`：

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

**发布顺序：** 先迁移数据库并发布服务端（Admin 随服务端一起发布），再发布 Desktop。新 Desktop 依赖新的接口与表结构，不能先于服务端发布。版本提高了客户端协议（`MIN_CLIENT_PROTOCOL_VERSION`）时，旧 Desktop 在服务端升级后立即被要求升级，两者要紧挨着发布，按 [upgrade.md](./upgrade.md) 对应版本的清单操作。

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

**回滚：** D1 增量只向前；回滚 Worker 前确认旧版本能读当前 schema。`0027` 改了表名，0.3.0 之后不能回滚到 0.2.x Worker。生产密钥轮换见 [secrets.md](./secrets.md)。

## 部署前脚本

```bash
pnpm deploy:check
```

检查：`CLOUDFLARE_ACCOUNT_ID` 已设置、本地 `wrangler.jsonc` 存在且 D1 `database_id` 不是占位符、与 `wrangler.jsonc.example` 除标识外一致、`vars.ADMIN_ORIGIN` 没有遗留在 Cloudflare Pages、Wrangler 已登录且能访问该账户；最后打印发布步骤提醒。

## 回滚

- Worker：`wrangler deployments list` 找到上一稳定版本，`wrangler rollback <version-id> -m "rollback: <reason>" -y`（在 `apps/api` 下带 `--config wrangler.jsonc`）。rollback 报成功不等于立即可用，可能短暂返回 `error code: 1101`；**回滚后必须轮询 `/health` 直到 200 或超时**（例如 12 次 × 5s）。超时不要连续叠加 rollback，改为 fresh deploy 已知良好提交。rollback 不回滚 secrets。
- D1：迁移仅向前，无 down migration；数据事故按 [data-recovery-drill.md](./runbooks/data-recovery-drill.md) 恢复到新 D1 / 新 bucket，校验后再切换绑定，不要直接 delete/recreate 生产库。
- Admin：作为 Worker 静态资源随 Worker 版本一起回滚，无需单独处理。
- Desktop：重新分发上一稳定安装包；不要删除用户数据目录。
- 轮换 `CONFIG_ENCRYPTION_KEY`：在 Admin → 对象存储 **重新保存**平台 R2 凭证。见 [secrets.md](./secrets.md)。
- 密钥被恶意篡改 / 泄露：见 [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md)。
