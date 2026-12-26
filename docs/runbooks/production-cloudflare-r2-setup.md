# 生产环境：主 Cloudflare 账号 R2 配置指引

本文说明 mb-browser **上线后一次性**在 Admin 配置平台 R2 直连凭证的步骤。  
适用对象：运维、平台管理员。

> **不是日常 Browser 管理。** Admin → Cloudflare 录入的是**全平台共用的 master R2**（见 [ADR-008](../adr/008-browser-metadata-single-r2.md)），与单个 Browser 无关。

相关文档：[deployment.md](../deployment.md) · [secrets.md](../secrets.md) · [product.md](../product.md) · [setup-guide.md §8.2](../setup-guide.md#82-cloudflare平台-r2--生产就绪一次性)

---

## 1. 两层「Cloudflare 账号」

mb-browser 中 Cloudflare 账号有两层含义，**通常指向同一个主账号**，但配置位置不同：

| 层级 | 做什么 | 在哪里配置 |
|------|--------|------------|
| **部署层** | 创建 Worker、D1、R2 桶；Wrangler 部署 | 终端：`wrangler login`、`pnpm cf:bootstrap`、`pnpm deploy:api` |
| **运维层（本文）** | 客户端 **直连 R2 上传** 用的 S3 兼容凭证 | Admin → **MB Browser → Cloudflare** |

```text
部署（Wrangler）                    运维（Admin 一次性）
     │                                      │
     ▼                                      ▼
  同一主 CF 账号 ──► Worker + D1 + R2 桶 ──► D1 cloudflare_accounts
                                                    │
                                                    ▼
                              Desktop/CLI 经 presigned URL 直连 R2 上传
```

**不需要**再注册第二个 Cloudflare 账号。部署时用哪个账号创建 `mb-browsers` 桶，Admin 里就填该账号的 ID 与 R2 API 凭证。

账户 ID 不写进仓库：部署命令从环境变量 `CLOUDFLARE_ACCOUNT_ID` 读取（`wrangler whoami` 可查），见 [deployment.md](../deployment.md) §1。

---

## 2. 前置条件（必须先完成）

在 Admin 录入 R2 凭证**之前**，按顺序完成部署链路：

| 步骤 | 命令 / 操作 | 说明 |
|------|-------------|------|
| 1 | `wrangler login`；`export CLOUDFLARE_ACCOUNT_ID=<account-id>` | 登录并指定拥有 D1/R2 的账号（ID 不入库） |
| 2 | `pnpm cf:bootstrap` | 创建 D1 `mb-browser-db`、R2 `mb-browsers`（若不存在），并把 D1 `database_id` 写入被忽略的 `apps/api/wrangler.jsonc` |
| 3 | `pnpm deploy:check` | 确认 `database_id` 已配置、本地配置与 example 一致、账号可访问 |
| 4 | `pnpm migrate:remote` | 应用 D1 迁移（含 `cloudflare_accounts` 表） |
| 5 | `pnpm deploy:api` | 部署 Worker（`wrangler.jsonc` **不含** JWT/CONFIG 的 `vars`） |
| 6 | `pnpm cf:put-secrets` | 上传生产密钥（见 [secrets.md](../secrets.md)） |
| 7 | `pnpm deploy:admin "https://<worker>.workers.dev" "<pages-project>"` | 部署 Admin Pages（可选，本地 Admin 连生产 API 亦可） |

**关键顺序：** 必须先 `deploy:api` + `cf:put-secrets`，**再**在 Admin 保存 R2 凭证。否则：

- 未设置 `CONFIG_ENCRYPTION_KEY` 时，凭证会用 dev 占位密钥加密，后续换密钥会导致无法解密。
- 未 deploy Worker 时，`wrangler secret put` 可能失败。

生成 `CONFIG_ENCRYPTION_KEY`（自行保管，脚本不会保存）：

```bash
openssl rand -base64 32
pnpm cf:put-secrets   # 交互输入 CONFIG_ENCRYPTION_KEY（不回显）；也可 `pnpm cf:put-secrets < key.txt`
```

> 脚本不再接受 argv 传密钥；远端已存在的 secret 默认跳过，重跑安全。覆盖需 `--rotate <NAME>`。

---

## 3. 在 Cloudflare Dashboard 创建 R2 API Token

Admin 表单需要的是 **R2 S3 兼容 API 凭证**（Access Key ID + Secret Access Key），不是 Workers 的 API Token，也不是 `wrangler login` 的 OAuth。

### 3.1 确认 Account ID 与 Bucket

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 右上角或 **Workers & Pages → Overview** 查看 **Account ID**。
2. 进入 **R2 Object Storage** → 确认桶 **`mb-browsers`** 存在（由 `pnpm cf:bootstrap` 创建）。

Account ID 应与部署时的环境变量 `CLOUDFLARE_ACCOUNT_ID` 一致。

### 3.2 创建 R2 API Token（S3 兼容）

1. **R2 Object Storage** → **Manage R2 API Tokens**（或 **Account API tokens** 下的 R2 专用入口）。
2. **Create API token**。
3. 权限建议（最小化）：
   - **Object Read & Write**，范围限定 bucket **`mb-browsers`**
   - 若控制台仅支持账号级 Token，至少确保仅用于 mb-browser，并单独命名便于轮换（如 `mb-browser-production-r2`）。
4. 创建后**立即复制**：
   - **Access Key ID**
   - **Secret Access Key**（只显示一次）

将 Secret 存入密码管理器；Admin 提交后 Worker 会以 AES-GCM 加密写入 D1，Admin 前端不再显示明文。

### 3.3 R2 Endpoint（可选）

默认 endpoint：

```text
https://<account_id>.r2.cloudflarestorage.com
```

Admin 表单的 **R2 Endpoint** 可留空，API 会按 Account ID 自动推导。仅在自定义域名或特殊 endpoint 时填写。

---

## 4. 在 Admin 配置生产账号

1. 打开 Admin（Pages URL 或本地 `pnpm dev:admin` 指向生产 API）。
2. 使用 `admin` 与部署时设置的 `INITIAL_ADMIN_PASSWORD` 登录（生产无默认口令），按需修改密码。
3. 进入 **MB Browser → Cloudflare**。

### 4.1 推荐：新增生产条目（勿改 Local Dev）

迁移种子会预置 **`Local Dev (Worker proxy)`**（`account_id = local`，Worker 代理模式），仅供本地开发。

生产环境请点击 **添加账号**，填写：

| 字段 | 生产值 | 说明 |
|------|--------|------|
| **Name** | 如 `Production (Direct R2)` | 显示名称 |
| **Account ID** | 真实 Cloudflare Account ID | 与 `wrangler.jsonc` 一致 |
| **R2 Bucket** | `mb-browsers` | bootstrap 创建的桶 |
| **R2 Endpoint** | 留空或完整 S3 endpoint | 见 §3.3 |
| **R2 Prefix** | `browsers/` | 默认值，一般不改 |
| **Access Key ID** | §3.2 创建的 ID | |
| **Secret Access Key** | §3.2 创建的 Secret | |
| **Default** | ✅ 勾选 | 全平台唯一默认账号 |
| **Worker Proxy** | ❌ **关闭** | 生产必须直连 R2 |
| **Status** | `active` | |

保存后，将旧的 **Local Dev (Worker proxy)** 取消 Default，或删除/停用，避免误用代理模式。

### 4.2 本地开发 vs 生产对比

| 项目 | 本地开发 | 生产 |
|------|----------|------|
| 默认条目 | `Local Dev (Worker proxy)` | 新建 Direct R2 条目 |
| Account ID | `local`（占位） | 真实 Account ID |
| R2 Access Key | 不需要 | 必须填写 |
| Worker Proxy | **开启** | **关闭** |
| 上传路径 | 经 Worker 代理 | 客户端 presigned URL 直连 R2 |

---

## 5. 验证配置

### 5.1 Admin Setup 检查清单

**MB Browser → Setup** 中关键项应通过：

| 检查项 | 期望 |
|--------|------|
| D1 database | OK |
| D1 migrations | OK |
| R2 binding (Worker) | OK |
| Default Cloudflare account | 显示你的生产条目名称 |
| Direct R2 upload ready | OK（非 “Using Worker proxy”） |
| CONFIG_ENCRYPTION_KEY | OK（非 dev 占位符） |

全部关键项通过即 `ready: true`。

### 5.2 API Health

```bash
curl -s https://<your-worker>.workers.dev/health | jq
```

生产配置完成后期望 `status: "healthy"`（若仅缺 R2 直连凭证可能为 `degraded`）。

### 5.3 直连 R2 端到端测试

```bash
API_BASE_URL=https://<your-worker>.workers.dev \
API_PASSWORD=<admin-password> \
pnpm test:r2
```

脚本会登录、创建测试 Browser、经 presigned URL 上传并校验。成功即表示 D1 凭证 + `CONFIG_ENCRYPTION_KEY` + R2 Token 链路正常。

### 5.4 Desktop 客户端

**方式 A — Desktop 界面（推荐）**

1. 打开 Desktop → **Settings**
2. **Worker URL** 填 `https://<your-worker>.workers.dev` → **Save**
3. 登录（若尚未登录）
4. **Cloudflare (from API)** 点 **Refresh**，应显示 **Direct R2**

**方式 B — CLI**（未全局安装时用 `pnpm cli`，见 [development.md §CLI 调用方式](../development.md#cli-调用方式)）

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl https://<your-worker>.workers.dev
API_PASSWORD=<password> pnpm cli login <username>
```

CLI 与 Desktop 共用 `~/.mb-browser/settings.json`。

---

## 6. 常见问题

### Setup 显示「Using Worker proxy (local dev mode)」

默认账号仍是 `Local Dev (Worker proxy)`。新增生产条目并设为 **Default**，且 **关闭 Worker Proxy**。

### Direct R2 upload ready 失败：缺少 Access Key

生产账号未填 R2 凭证，或 Worker Proxy 已关但未保存 Key/Secret。重新编辑并保存。

### 保存 R2 凭证后 presign 失败 / 解密错误

常见原因：先用 dev `CONFIG_ENCRYPTION_KEY` 加密入库，后更换生产密钥。

**处理：** 在 Admin → Cloudflare **重新保存**各生产条目的 Access Key / Secret（触发重新加密）。详见 [setup-guide §14](../setup-guide.md#轮换-config_encryption_key-后-presign-失败)。

### 是否可以用 Workers API Token 代替 R2 Access Key？

不可以。Admin 需要的是 **R2 S3 兼容** Access Key ID + Secret Access Key（§3.2）。

### 是否需要为每个 Browser 配置 Cloudflare？

不需要。所有 Browser 共享平台默认 R2（[ADR-008](../adr/008-browser-metadata-single-r2.md)）。运营备注写在 Browser **notes**，不是 CF 绑定。

### 密钥泄露或轮换

- 轮换 `CONFIG_ENCRYPTION_KEY`：重新 deploy secret 后，在 Admin **逐个重新保存** R2 凭证。
- 怀疑 R2 Token 泄露：在 Cloudflare 撤销旧 Token → 新建 → Admin 重新录入。
- 恶意篡改：见 [config-encryption-key-compromise.md](./config-encryption-key-compromise.md)。

---

## 7. 操作检查清单（可打印）

```text
部署
[ ] wrangler login（主账号）
[ ] pnpm cf:bootstrap
[ ] pnpm migrate:remote
[ ] pnpm deploy:api
[ ] pnpm cf:put-secrets（CONFIG_ENCRYPTION_KEY 已生成并保管）

Cloudflare Dashboard
[ ] 确认 Account ID 与 wrangler.jsonc 一致
[ ] 确认 R2 桶 mb-browsers 存在
[ ] 创建 R2 S3 API Token（Access Key + Secret）
[ ] Secret 已存入密码管理器

Admin
[ ] 登录并修改默认 admin 密码
[ ] Cloudflare → 添加生产账号（Direct R2，Worker Proxy 关闭，Default）
[ ] 取消 Local Dev 的 Default / 停用 Local Dev
[ ] Setup 全部关键项通过

验证
[ ] curl /health → healthy
[ ] pnpm test:r2 成功
[ ] Desktop 显示 Direct R2
```

---

## 8. 相关代码与 ADR

| 资源 | 位置 |
|------|------|
| D1 表结构 + Local Dev 种子 | `apps/api/migrations/0001_schema.sql` |
| Admin CRUD API | `GET/POST/PUT/DELETE /api/admin/cloudflare-accounts` |
| 凭证加密 | `apps/api/src/lib/secret-crypto.ts` |
| presign / worker_proxy 分支 | `apps/api/src/routes/browser-credentials.ts` |
| Setup 健康检查 | `apps/api/src/lib/health-check.ts` |
| ADR-004 主 CF + 直连 R2 | [docs/adr/004-master-cf-direct-r2.md](../adr/004-master-cf-direct-r2.md) |
| ADR-008 单一 master R2 | [docs/adr/008-browser-metadata-single-r2.md](../adr/008-browser-metadata-single-r2.md) |
