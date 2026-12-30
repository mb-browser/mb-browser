# Cloudflare：R2 预签名直传配置

> **适用**：Cloudflare（Worker + D1 + R2）。自建版对象存储是本机目录，只能用 `proxy`（经服务器中转）上传模式：保存 `direct` 存储目标会返回 `400 storage_direct_unsupported`，Setup 的 `storage_upload` 也会报错。自建不需要本文，见 [self-host.md](../self-host.md)。

本文说明 Cloudflare 部署**上线后一次性**在 Admin 配置平台 R2 直连凭证的步骤。  
适用对象：运维、平台管理员。

> **不是日常 Browser 管理。** Admin → 对象存储 录入的是**全平台共用的 master R2**（见 [ADR-008](../adr/008-browser-metadata-single-r2.md)），与单个 Browser 无关。

相关文档：[deployment.md](../deployment.md) · [secrets.md](../secrets.md) · [product.md](../product.md) · [admin-guide.md](../admin-guide.md#对象存储)

---

## 1. 两层「Cloudflare 账号」

mb-browser 中 Cloudflare 账号有两层含义，**通常指向同一个主账号**，但配置位置不同：

| 层级 | 做什么 | 在哪里配置 |
|------|--------|------------|
| **部署层** | 创建 Worker、D1、R2 桶；Wrangler 部署 | 终端：`wrangler login`、`pnpm cf:bootstrap`、`pnpm deploy:api` |
| **运维层（本文）** | 客户端 **直连 R2 上传** 用的 S3 兼容凭证（一条存储目标） | Admin → **MB Browser → 对象存储** |

```text
部署（Wrangler）                    运维（Admin 一次性）
     │                                      │
     ▼                                      ▼
  同一主 CF 账号 ──► Worker + D1 + R2 桶 ──► D1 storage_targets
                                                    │
                                                    ▼
                              Desktop/CLI 经 presigned URL 直连 R2 上传
```

**不需要**再注册第二个 Cloudflare 账号。部署时用哪个账号创建 `mb-browsers` 桶，Admin 里就按该账号的 ID 填 Endpoint，并填 R2 API 凭证。

账户 ID 不写进仓库：部署命令从环境变量 `CLOUDFLARE_ACCOUNT_ID` 读取（`wrangler whoami` 可查），见 [deployment.md](../deployment.md) §1。

---

## 2. 前置条件（必须先完成）

在 Admin 录入 R2 凭证**之前**，按顺序完成部署链路：

| 步骤 | 命令 / 操作 | 说明 |
|------|-------------|------|
| 1 | `source ~/.config/mb-browser/cloudflare.env`（或 `wrangler login` 后 `export CLOUDFLARE_ACCOUNT_ID=<account-id>`） | 提供凭据并指定拥有 D1/R2 的账号（ID、Token 不入库，见 [deployment.md](../deployment.md#运维凭据api-token)） |
| 2 | `pnpm cf:bootstrap` | 创建 D1 `mb-browser-db`、R2 `mb-browsers`（若不存在），并把 D1 `database_id` 写入被忽略的 `apps/api/wrangler.jsonc` |
| 3 | `pnpm deploy:check` | 确认 `database_id` 已配置、本地配置与 example 一致、账号可访问 |
| 4 | `pnpm migrate:remote` | 应用 D1 迁移（含 `storage_targets` 表） |
| 5 | `pnpm deploy:api` | 构建 Admin 并部署 Worker，Admin 随 Worker 发布在 `https://<worker>.workers.dev/admin/`（`wrangler.jsonc` **不含** JWT/CONFIG 的 `vars`） |
| 6 | `pnpm cf:put-secrets` | 上传生产密钥（见 [secrets.md](../secrets.md)） |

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

### 3.3 R2 Endpoint

R2 的 S3 endpoint：

```text
https://<account_id>.r2.cloudflarestorage.com
```

Admin 表单的 **Endpoint** 填这个地址（预签名直传必填，不再按 Account ID 自动推导）。须为 http(s)，不带查询串、片段或凭据。

---

## 4. 在 Admin 配置生产存储目标

1. 打开 Admin（`https://<worker>.workers.dev/admin/`，或本地 `pnpm dev:admin` 指向生产 API）。
2. 使用 `admin` 与部署时设置的 `INITIAL_ADMIN_PASSWORD` 登录（生产无默认口令），按需修改密码。
3. 进入 **MB Browser → 对象存储**。

### 4.1 推荐：新增生产条目（勿改本地种子）

迁移种子会预置 **`Local (server proxy)`**（id `local-default`，上传方式「经服务器中转」），仅供本地开发。

生产环境请点击 **新增存储目标**，填写：

| 字段 | 生产值 | 说明 |
|------|--------|------|
| **名称** | 如 `Production (Direct R2)` | 显示名称 |
| **上传方式** | **预签名直传** | 生产必须直连 R2 |
| **Bucket** | `mb-browsers` | bootstrap 创建的桶；**必须是 Worker `STORAGE` 绑定的那个桶**（`wrangler.jsonc` 的 `r2_buckets`），服务端无法自动校验，填错时直传成功但服务端读不到 |
| **前缀** | `browsers/` | 固定值，不可修改：服务端只在 `browsers/<id>/` 下读写 |
| **Endpoint** | `https://<account_id>.r2.cloudflarestorage.com` | 见 §3.3；Account ID 与 `wrangler.jsonc` 一致 |
| **区域** | `auto` | 默认值 |
| **Access Key ID** | §3.2 创建的 ID | |
| **Secret Access Key** | §3.2 创建的 Secret | |
| **默认** | ✅ 勾选 | 全平台唯一默认存储目标 |
| **状态** | `active` | |

保存后，将旧的 **Local (server proxy)** 取消默认，或删除/停用，避免误用中转模式。

### 4.2 本地开发 vs 生产对比

| 项目 | 本地开发 | 生产 |
|------|----------|------|
| 默认条目 | `Local (server proxy)` | 新建预签名直传条目 |
| Endpoint | 空 | `https://<account_id>.r2.cloudflarestorage.com` |
| R2 Access Key | 不需要 | 必须填写 |
| 上传方式 | **经服务器中转**（`proxy`） | **预签名直传**（`direct`） |
| 上传路径 | 经 Worker 中转 | 客户端 presigned URL 直连 R2 |

---

## 5. 验证配置

### 5.1 Admin Setup 检查清单

**MB Browser → Setup** 中关键项应通过：

| 检查项 | 期望 |
|--------|------|
| 数据库（`database`） | OK |
| 数据库迁移（`migrations`） | OK |
| 对象存储（`storage`） | OK |
| 默认存储目标（`storage_default`） | 显示你的生产条目名称 |
| 客户端上传通道（`storage_upload`） | OK（显示「通过「…」预签名直传」，而非「当前经 Worker 中转」） |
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

脚本会登录、创建临时 Browser、持锁后经预签名 URL 直传 `storage-state.json`，再**经服务端读回并比对内容**，最后释放锁、删除临时 Browser。通过即表示 D1 里的凭证、`CONFIG_ENCRYPTION_KEY`、R2 Token 都可用，且直传的桶就是 Worker 读取的桶；读回 404 说明存储目标的 Bucket 不是 Worker `STORAGE` 绑定的桶。对非本机地址必须显式提供 `API_PASSWORD`（不会回退到开发默认口令）。

### 5.4 Desktop 客户端

**方式 A — Desktop 界面（推荐）**

1. 在登录页或 Desktop **设置 → 服务器地址** 填 `https://<your-worker>.workers.dev` → **检查** → **切换到此服务器**（构建时已内置该地址则跳过）
2. 登录（若尚未登录）
3. **设置 → 对象存储（来自服务器）** 点 **刷新**，上传模式应显示 **直传对象存储**

**方式 B — CLI**（未全局安装时用 `pnpm cli`，见 [development.md §CLI 调用方式](../development.md#cli-调用方式)）

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl https://<your-worker>.workers.dev
API_PASSWORD=<password> pnpm cli login <username>
```

CLI 的服务器地址存在 `~/.mb-browser/settings.json` 的 `apiBaseUrl`；Desktop 不读这个字段，两者的服务器地址各自设置。

---

## 6. 常见问题

### Setup 显示「当前经 Worker 中转」

默认存储目标仍是 `Local (server proxy)`。新增上传方式为**预签名直传**的生产条目并设为**默认**。

### 客户端上传通道失败：缺少 Endpoint 或 Access Key

默认存储目标未填 Endpoint 或 R2 凭证。重新编辑并保存（API 对缺项的预签名直传条目返回 `400 storage_direct_incomplete`）。

### 保存 R2 凭证后 presign 失败 / 解密错误

常见原因：先用 dev `CONFIG_ENCRYPTION_KEY` 加密入库，后更换生产密钥。

**处理：** 在 Admin → 对象存储 **重新保存**各生产条目的 Access Key / Secret（触发重新加密）。详见 [secrets.md §CONFIG_ENCRYPTION_KEY 轮换](../secrets.md#轮换-config_encryption_key)。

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
[ ] 对象存储 → 新增生产存储目标（预签名直传，填 Endpoint，默认）
[ ] 取消 Local (server proxy) 的默认 / 停用它
[ ] Setup 全部关键项通过

验证
[ ] curl /health → healthy
[ ] pnpm test:r2 成功
[ ] Desktop 显示直传对象存储
```

---

## 8. 相关代码与 ADR

| 资源 | 位置 |
|------|------|
| D1 表结构 + 本地种子 | `apps/api/migrations/0001_schema.sql`、`0027_storage_targets.sql` |
| Admin CRUD API | `GET/POST/PUT/DELETE /api/admin/storage-targets`（`apps/api/src/routes/storage-targets.ts`） |
| 凭证加密 | `apps/api/src/lib/secret-crypto.ts` |
| direct / proxy 分支 | `apps/api/src/routes/browser-credentials.ts` |
| Setup 健康检查 | `apps/api/src/lib/health-check.ts` |
| ADR-004 主 CF + 直连 R2 | [docs/adr/004-master-cf-direct-r2.md](../adr/004-master-cf-direct-r2.md) |
| ADR-008 单一 master R2 | [docs/adr/008-browser-metadata-single-r2.md](../adr/008-browser-metadata-single-r2.md) |
