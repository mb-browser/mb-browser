# Worker 生产密钥说明

本文说明 Cloudflare Worker API 的两个生产环境密钥：`JWT_SECRET` 与 `CONFIG_ENCRYPTION_KEY`。导出包许可的三份 secret 见 [runbooks/standalone-package.md](./runbooks/standalone-package.md)，上传脚本的通用规则见下文「上传脚本的行为」。二者均通过 Wrangler 写入，**仅存在于 Worker 运行时**，不会出现在 Admin 前端、Desktop 或 CLI 配置中。

本地开发默认值见 `apps/api/.dev.vars`（模板：`.dev.vars.example`）。**切勿将生产值提交到 Git。**

相关文档：[setup-guide.md](./setup-guide.md) · [deployment.md](./deployment.md) · [security.md](./security.md) · [ADR-005](./adr/005-jwt-only-auth.md)

---

## 一览

| Secret | 作用 | 谁使用 | Setup 检查项 |
|--------|------|--------|--------------|
| `JWT_SECRET` | 签发与校验用户登录 JWT | Admin、CLI、Desktop（登录后） | （生产应替换 dev 占位符） |
| `CONFIG_ENCRYPTION_KEY` | 加密 D1 中的 R2 API 凭证 | 仅 Worker 内部 | `CONFIG_ENCRYPTION_KEY` |
| `LICENSE_KEK` / `LICENSE_KEY_PEPPER` / `LICENSE_SIGNING_PRIVATE_KEY` | ADR-022 导出包许可：包装 DEK / license key 摘要 / 启动令牌签名 | 仅 Worker 内部 | — |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`（可选） | ADR-023 GitHub 登录：GitHub OAuth App 凭据，两项都配才启用 | 仅 Worker 内部 | — |

```text
用户登录 ──► JWT_SECRET 签发 JWT ──► 访问 /api/*
Admin 配 R2 ──► CONFIG_ENCRYPTION_KEY 加密 ──► 存入 D1 ──► 生成 presigned URL 时解密
```

与已移除的全局 `API_TOKEN` 无关：鉴权统一为用户 JWT（见 ADR-005）。未来可为普通用户单独创建**个人 API Token**，那是另一套机制。

## 上传脚本的行为

`pnpm cf:put-secrets` 与 `pnpm cf:put-license-secrets` 遵循同一套规则：

1. **先查现状**：用 `wrangler secret list` 读取 Worker 已有的 secret 名称；查询失败直接退出，不做任何上传。
2. **已存在默认跳过**：重跑脚本不会轮换任何 secret（旧版本重跑会生成新 `JWT_SECRET` 让全体掉线、生成新 KEK 让导出包全部失效）。
3. **显式轮换**：`--rotate <NAME>`（可重复，或逗号分隔）才覆盖。覆盖 `LICENSE_KEK` / `LICENSE_KEY_PEPPER` / `CONFIG_ENCRYPTION_KEY` 时会打印后果并要求输入 `ROTATE`；非交互环境（CI、管道）必须加 `--yes`，否则拒绝。
4. **不走 argv**：`CONFIG_ENCRYPTION_KEY` 从同名环境变量或 stdin 读取。交互终端会不回显地提示输入；管道时读到 EOF（`pnpm cf:put-secrets < key.txt`）。只有远端缺失或要轮换时才会读。旧写法 `pnpm cf:put-secrets "<key>"` 会报错并提示迁移；如果以前这样用过，请清理 shell 历史。
5. **生成的值不打印**：`cf:put-license-secrets` 自动生成的 KEK / pepper / 签名私钥（以及对应公钥）**先**写入仓库外的 `~/.mb-browser/secrets/<worker>-<UTC时间>.env`（目录 0700、文件 0600），**再**上传。上传中途失败时，值仍可从该文件找回。转存到密码管理器后删除该文件。`JWT_SECRET` 自动生成但不落盘，因为轮换只会让用户重新登录，无需备份。
6. **许可三件套要么全给、要么全不给**：`LICENSE_KEK`、`LICENSE_KEY_PEPPER`、`LICENSE_SIGNING_PRIVATE_KEY` + `MB_PACKAGE_LICENSE_PUBLIC_KEY` 四个环境变量必须一起提供，或一个都不提供（此时只为远端缺失的项生成新值）。

```bash
pnpm cf:put-secrets                                   # 首次：交互输入 CONFIG_ENCRYPTION_KEY
pnpm cf:put-secrets                                   # 重跑：全部跳过
pnpm cf:put-secrets --rotate JWT_SECRET               # 只轮换 JWT（全体重新登录）
pnpm cf:put-license-secrets                           # 首次：生成三件套，写 ~/.mb-browser/secrets/*.env
pnpm cf:put-license-secrets --rotate LICENSE_KEK --yes   # 非交互轮换 KEK（导出包全部失效，慎用）
PROXY_SHARED_SECRET=... pnpm cf:put-secrets           # 可选：Admin 代理透传真实客户端 IP（见下文）
```

轮换 `LICENSE_SIGNING_PRIVATE_KEY` 同样需要确认：已发布的壳内置的是旧公钥，轮换后所有已发出的导出包验签失败，必须用新公钥重新构建并分发。

---

> **缺失时 fail-closed**：生产（`ENVIRONMENT` 未设置或非 `local`）缺 `JWT_SECRET` → 登录与鉴权接口 503 `server_misconfigured`；缺 `CONFIG_ENCRYPTION_KEY` → 写入加密字段 503，不再存明文。另有可选 secret `INITIAL_ADMIN_PASSWORD`：空库时用于创建首个 `admin`，`INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets` 上传；至少 12 位，过短时脚本拒绝上传、Worker 也不会用它创建管理员。

## PROXY_SHARED_SECRET

可选。Admin 默认经 Pages Functions 同源代理访问 Worker；Worker 在这条路径上看到的 `CF-Connecting-IP` 可能不是用户的真实地址。配置后，Pages Function 把真实客户端 IP 放进 `X-MB-Client-IP` 并附上这个 secret，Worker 核对一致才采信，用作登录限流键。

- **两端必须是同一个值**：Worker secret 与 Pages 项目 secret 各存一份。Worker secret 无法读回，所以值由你生成并保管，两条命令传同一个：

  ```bash
  export PROXY_SHARED_SECRET="$(openssl rand -base64 32)"   # 至少 24 个字符；存进密码管理器
  pnpm cf:put-secrets                                        # 写入 Worker（已存在则跳过，--rotate PROXY_SHARED_SECRET 覆盖）
  pnpm deploy:admin "https://<your-worker>.<your-subdomain>.workers.dev"   # 写入 Pages 项目并重新部署 Admin
  ```

- **未配置**：行为与之前相同，登录不受影响；只是经 Admin 登录的人可能共用一个限流桶。Admin → Setup 会显示 `proxy_secret` 提示项（不阻断）。
- **泄露的后果**：持有者可以直连 Worker 并伪造任意客户端 IP，从而绕过按 IP 的登录限流与 (用户名, IP) 锁定。不涉及数据访问权限。泄露后两端一起轮换。
- **轮换**：`PROXY_SHARED_SECRET=<新值> pnpm cf:put-secrets --rotate PROXY_SHARED_SECRET`，随后用同一个值重跑 `pnpm deploy:admin`。两步之间 Worker 会忽略代理透传的 IP（退回原逻辑），不会拒绝请求。

## GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET（可选，ADR-023）

启用 GitHub 登录与试用申请。两项**都**配置时 `GET /api/auth/oauth/providers` 才返回 `github`，客户端才显示 GitHub 登录按钮；缺任一项时 OAuth 接口返回 `oauth_disabled`，行为与只用密码登录的部署完全一样。

- **准备 OAuth App**：GitHub → Settings → Developer settings → OAuth Apps → New。Authorization callback URL 填 `https://<your-worker>.<your-subdomain>.workers.dev/api/auth/oauth/github/callback`（Worker 自己的地址，不是 Admin 地址）。不需要申请任何 scope。
- **上传**：两项都是普通 Worker secret，`pnpm cf:put-secrets` 不管它们，直接用 Wrangler：

  ```bash
  pnpm --filter @mb-browser/api exec wrangler secret put GITHUB_CLIENT_ID
  pnpm --filter @mb-browser/api exec wrangler secret put GITHUB_CLIENT_SECRET
  ```

- **Admin 回跳来源**：Admin 端的 GitHub 登录还需要 Worker 变量 `ADMIN_ORIGIN`（不是 secret，写在 `wrangler.jsonc` 的 `vars`，逗号分隔多个来源，例如 `https://admin.example.com`）。未配置时只有 Desktop 能用 GitHub 登录；`ENVIRONMENT=local` 时额外允许 `http://localhost:*` / `http://127.0.0.1:*`。
- **泄露的后果**：持有 client secret 的人可以冒充本部署向 GitHub 换取授权码对应的 token，但授权码只发给登记的回调地址（Worker）。不涉及本系统的账号或数据。泄露后在 GitHub 上重新生成 secret 并重新上传。
- **GitHub 返回的 access token 不落库**：Worker 用它读一次用户资料后即丢弃。

## JWT_SECRET

### 做什么？

1. 用户通过 `POST /login` 提交用户名与密码（`audience: admin` 或 `client`）。
2. Worker 使用 `JWT_SECRET` 对 access / refresh token 做 **HMAC-SHA256 签名**（见 `apps/api/src/lib/jwt.ts`）。
3. 客户端在后续请求中携带 `Authorization: Bearer <JWT>`。
4. `auth` 中间件用同一密钥验证签名、过期时间，并校验 `sessions` 行（JWT `sid`，ADR-017）。

涉及接口：登录、刷新 token、以及所有受保护的 `/api/*`。

### 谁接触得到？

| 组件 | 是否持有 JWT_SECRET |
|------|---------------------|
| Worker | ✅ `env.JWT_SECRET` |
| Admin 浏览器 | ❌ 只保存登录后的 JWT |
| Desktop / CLI | ❌ 只保存 `accessToken` / `refreshToken` |
| 最终用户 | ❌ |

### 本地 vs 生产

| 环境 | 配置方式 | 默认值 |
|------|----------|--------|
| 本地 | `apps/api/.dev.vars`（见 `.dev.vars.example`） | `dev-jwt-secret-change-me` |
| 生产 | `pnpm cf:put-secrets` / `wrangler secret put` | 自行生成强随机串 |

**勿**在 `wrangler.jsonc` 的 `vars` 中配置这两个 key 后再 `secret put`——远程 Worker 会报 `Binding name already in use`（code 10053）。若已部署过带 `vars` 的版本，先 `pnpm deploy:api` 清掉 plain binding，再上传 secret。

### 如何设置（生产）

推荐用项目脚本（`JWT_SECRET` 自动生成；`CONFIG_ENCRYPTION_KEY` 交互输入或从 stdin / 环境变量读，见上文「上传脚本的行为」）：

```bash
# 1. 生成并写入密码管理器（脚本不会保存此值）
openssl rand -base64 32

# 2. 上传两个 secret（提示时粘贴上一步输出，不回显；已存在的 secret 自动跳过）
pnpm cf:put-secrets
```

手动方式（交互粘贴）：

```bash
cd apps/api

openssl rand -base64 32

pnpm exec wrangler secret put JWT_SECRET
pnpm exec wrangler secret put CONFIG_ENCRYPTION_KEY
```

### 泄露后果

攻击者可伪造任意用户（含 admin）的 JWT，冒充身份调用 API。

### 轮换注意

更换 `JWT_SECRET` 后，**所有已签发的 JWT 立即失效**，所有用户需重新登录。无需改 D1 数据。脚本方式：`pnpm cf:put-secrets --rotate JWT_SECRET`（重跑脚本本身不会轮换）。

---

## CONFIG_ENCRYPTION_KEY

### 做什么？

在 Admin → **Cloudflare** 保存 R2 账户时，Access Key ID 与 Secret Access Key 不以明文存入 D1，而是：

1. Worker 收到 Admin 提交的明文凭证（HTTPS）。
2. 使用 `CONFIG_ENCRYPTION_KEY` 做 **AES-GCM** 加密（见 `apps/api/src/lib/secret-crypto.ts`）。
3. 密文以 `enc:v1:...` 格式写入 `cloudflare_accounts` 表。
4. 客户端请求直连 R2（presigned URL）时，Worker 解密后再签名上传/下载。

### 谁接触得到？

| 组件 | 是否持有 CONFIG_ENCRYPTION_KEY |
|------|-------------------------------|
| Worker | ✅ `env.CONFIG_ENCRYPTION_KEY` |
| Admin | ❌ 仅提交一次明文，不保存加密密钥 |
| Desktop / CLI | ❌ 不接触 R2 Secret，也不接触此密钥 |
| D1 数据库 | 仅存密文 |

### 本地 vs 生产

| 环境 | 配置方式 | 默认值 |
|------|----------|--------|
| 本地 | `apps/api/.dev.vars` | `dev-config-encryption-key-change-me` |
| 生产 | `wrangler secret put CONFIG_ENCRYPTION_KEY` | 自行生成强随机串 |

Setup 页若显示 **CONFIG_ENCRYPTION_KEY FAIL**，表示仍为 `change-me` 占位符；**本地开发可继续使用**，上线前必须更换。

### 如何设置（生产）

**必须在 Admin 录入 R2 凭证之前**设置好此密钥。

推荐（与 JWT 一并上传；值交互输入或从 stdin / 环境变量读，不走 argv）：

```bash
openssl rand -base64 32   # 生成后自行保管
pnpm cf:put-secrets
```

手动方式：

```bash
cd apps/api

openssl rand -base64 32

pnpm exec wrangler secret put CONFIG_ENCRYPTION_KEY
```

**建议**：在 Admin 录入生产 R2 凭证**之前**先设置好此密钥，避免先用 dev 密钥加密、后再换密钥导致无法解密。

### 泄露后果

若 D1 数据泄露，攻击者可用此密钥解密出 **R2 完整读写凭证**，直接访问对象存储。

### 轮换注意

仅更换 secret **不够**。旧密文无法用新密钥解密。脚本轮换需 `pnpm cf:put-secrets --rotate CONFIG_ENCRYPTION_KEY`，并输入 `ROTATE` 确认（或加 `--yes`）。轮换后必须在 Admin → Cloudflare **逐个重新保存**各账户的 R2 凭证（触发重新加密）。详见 [setup-guide.md §14](./setup-guide.md#轮换-config_encryption_key-后-presign-失败)。

**恶意篡改 / 怀疑泄露**（须撤销 R2 Token、轮换 `JWT_SECRET`、按入侵流程处理）：见 [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md)。

---

## 部署顺序建议

```bash
# 1. 迁移
pnpm migrate:remote

# 2. 部署 Worker（wrangler.jsonc 不含 JWT/CONFIG vars）
pnpm deploy:api

# 3. 上传 secrets（deploy 之后）
openssl rand -base64 32   # 保管 CONFIG_ENCRYPTION_KEY
pnpm cf:put-secrets

# 4. Admin
#    - 登录并修改默认 admin 密码
#    - Cloudflare 页录入 R2 凭证（此时用生产 CONFIG_ENCRYPTION_KEY 加密）
#    - Setup 确认 CONFIG_ENCRYPTION_KEY 为 OK
```

验证：

```bash
curl -s https://<your-worker>.workers.dev/health | jq
curl -s https://<your-worker>.workers.dev/api/setup/status \
  -H "Authorization: Bearer <admin-jwt>"
```

---

## 常见问题

### 和登录密码、R2 Token 有什么区别？

| 名称 | 类型 | 说明 |
|------|------|------|
| Admin 用户密码 | 用户凭证 | 存 D1 `users.password_hash`，仅用于登录 |
| JWT（accessToken） | 会话令牌 | 由 JWT_SECRET 签名，短期有效 |
| R2 API Token | Cloudflare 凭证 | 由 CONFIG_ENCRYPTION_KEY 加密后存 D1 |
| JWT_SECRET / CONFIG_ENCRYPTION_KEY | Worker 主密钥 | 运维在 Wrangler 配置，用户不可见 |

### 能否只配其中一个？

不能。缺 `JWT_SECRET` 无法登录与鉴权；缺 `CONFIG_ENCRYPTION_KEY` 无法安全存储 R2 凭证，直连 R2（presign）链路会失败。

### 能否与 JWT_SECRET 共用同一个随机串？

技术上可以，但**不建议**。职责不同，分开便于独立轮换与权限隔离。

### 客户端要配置这两个 secret 吗？

**不要。** CLI / Desktop 只需 Worker URL + 用户登录 JWT。CLI 在仓库根目录用 `pnpm cli`（见 [development.md §CLI 调用方式](./development.md#cli-调用方式)）；或在 Desktop **Settings** 配置：

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl https://<your-worker>.workers.dev
API_PASSWORD=<password> pnpm cli login <username>
```
