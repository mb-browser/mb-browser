# 服务端密钥

本文是服务端密钥的**唯一说明来源**：每个密钥做什么、自建与 Cloudflare 两种部署形态下怎么设置、泄露与轮换的后果。其他文档只链接到这里，不重复密钥表格。

两种部署形态的设置方式：

| 形态 | 怎么设置 | 生效 |
|------|----------|------|
| **自建**（`apps/server`，推荐） | 进程环境变量。Docker Compose 写在 `deploy/.env`（模板 `deploy/.env.example`，经 `env_file` 注入）；systemd / Windows 服务等写在各自的环境配置里 | 重启服务端 |
| **Cloudflare**（Worker） | Worker secret：`pnpm cf:put-secrets` / `pnpm cf:put-license-secrets`，或 `wrangler secret put <NAME>` | 上传后新请求即用新值 |

密钥只在服务端进程（自建 Node 服务端或 Worker）里，Admin 前端、Desktop、CLI 都不持有。**切勿将生产值提交到 Git**：`deploy/.env` 与 `apps/api/.dev.vars` 都被 git 忽略。

自建服务端的完整环境变量表（含 `MB_*` 服务端参数）见 [self-host.md §3 环境变量](./self-host.md#3-环境变量)；Cloudflare 部署流程见 [deployment.md](./deployment.md)。

相关文档：[self-host.md](./self-host.md) · [deployment.md](./deployment.md) · [security.md](./security.md) · [ADR-005](./adr/005-jwt-only-auth.md)

---

## 一览

| 名称 | 作用 | 必需 | 自建 | Cloudflare | Setup 检查项 |
|------|------|------|------|------------|--------------|
| `JWT_SECRET` | 签发与校验用户登录 JWT | 是 | 环境变量；生产缺失**拒绝启动** | `pnpm cf:put-secrets`（自动生成） | `jwt_secret` |
| `CONFIG_ENCRYPTION_KEY` | 加密库里的存储目标凭证、代理口令与代理档案 | 是 | 环境变量；生产缺失**拒绝启动** | `pnpm cf:put-secrets`（交互输入） | `encryption_key` |
| `INITIAL_ADMIN_PASSWORD` | 空库时创建首个 `admin` 的口令（至少 12 位） | 首次部署 | 环境变量；建好管理员后可删除 | `INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets` | `admin_user` |
| `LICENSE_KEK` / `LICENSE_KEY_PEPPER` / `LICENSE_SIGNING_PRIVATE_KEY` | ADR-022 导出包许可：包装 DEK / license key 摘要 / 启动令牌签名 | 仅用导出包时 | 环境变量 | `pnpm cf:put-license-secrets` | `license_secrets` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | ADR-023 GitHub 登录：OAuth App 凭据，两项都配才启用 | 可选 | 环境变量 | `wrangler secret put` | — |
| `ALERT_WEBHOOK_URL` | 备份失败、错误率、登录攻击等告警的 webhook（URL 里常带 token，按密钥对待） | 可选 | 环境变量 | `wrangler secret put` | — |

自建服务端只把一组固定名字透传给 API（`apps/server/src/config.ts` 的 `PASSTHROUGH_VARS`）：上表各项，加上非密钥的 `ENVIRONMENT`、`ADMIN_ORIGIN`、`ERROR_RATE_ALERT_THRESHOLD`、`LOG_PERSIST_LEVELS`、`EXTENSION_POLICY`、`EXTENSION_ALLOWLIST`。不在这个列表里的变量 API 读不到。

```text
用户登录 ──► JWT_SECRET 签发 JWT ──► 访问 /api/*
Admin 保存存储目标 / 代理 ──► CONFIG_ENCRYPTION_KEY 加密 ──► 存入数据库 ──► 使用时解密
```

与已移除的全局 `API_TOKEN` 无关：鉴权统一为用户 JWT（见 ADR-005）。

### 生成随机值

```bash
openssl rand -base64 32
```

`JWT_SECRET` 与 `CONFIG_ENCRYPTION_KEY` 各生成一份，不要共用（职责不同，分开便于独立轮换）。生成后先存入密码管理器：`CONFIG_ENCRYPTION_KEY` 丢失后，库里已加密的凭证无法解密。

---

## 缺失时的行为（fail-closed）

只有显式 `ENVIRONMENT=local` 才算本地开发；未设置或其他值一律按生产处理。

| 情况 | 自建 Node 服务端 | Cloudflare Worker |
|------|------------------|-------------------|
| 生产缺 `JWT_SECRET` 或 `CONFIG_ENCRYPTION_KEY` | 启动即失败：`missing required environment variables: …` | 缺 `JWT_SECRET` → 登录与鉴权接口 503 `server_misconfigured`；缺 `CONFIG_ENCRYPTION_KEY` → 写入加密字段 503，不存明文 |
| 生产缺 `INITIAL_ADMIN_PASSWORD`（空库） | 不创建任何账号，Setup `admin_user` 报 `admin_user_no_initial_password` | 同左 |
| `INITIAL_ADMIN_PASSWORD` 不足 12 位 | 不创建，Setup 报 `admin_user_initial_password_too_short` | 同左；`cf:put-secrets` 上传前即拒绝 |
| 缺许可三件套 | 许可接口 fail-closed，Setup `license_secrets` 未就绪 | 同左 |

### `ENVIRONMENT=local`：只用于本机开发

`ENVIRONMENT=local` 时缺失的密钥回退到**仓库里公开的开发默认值**（`dev-jwt-secret-change-me`、`dev-config-encryption-key-change-me`，首个管理员口令 `IgNDM84KjGxrcWyT`）。任何人都知道这些值，所以：

- 自建服务端在 `ENVIRONMENT=local` 下**只允许监听回环地址**（默认 `127.0.0.1`；把 `MB_HOST` 设成非回环地址会拒绝启动）。`pnpm dev:server` / `pnpm dev:desktop` 默认就是 local。
- Worker 本地开发由 `pnpm dev:api` 通过 `--var ENVIRONMENT:local` 注入；`apps/api/.dev.vars`（模板 `.dev.vars.example`）里的值也只用于本地。
- 生产部署**不要**设置 `ENVIRONMENT=local`；Setup 的 `jwt_secret` / `encryption_key` 检查会把含 `change-me` 的值标为未就绪。

---

## 自建：设置方式

### Docker Compose

```bash
cp deploy/.env.example deploy/.env
openssl rand -base64 32   # 填入 JWT_SECRET
openssl rand -base64 32   # 填入 CONFIG_ENCRYPTION_KEY
# 编辑 deploy/.env：JWT_SECRET=… CONFIG_ENCRYPTION_KEY=… INITIAL_ADMIN_PASSWORD=…（至少 12 位）
docker compose -f deploy/compose.yaml up -d
```

`deploy/.env` 每行一个 `NAME=value`，值不需要加引号。改了值之后 `docker compose -f deploy/compose.yaml up -d` 会重建容器并生效（仅 `restart` 不会重读 `env_file`）。

### 直接运行（systemd / Windows 服务 / 手动）

把同样的变量放进进程环境，例如 systemd 的 `EnvironmentFile=`（文件权限 0600，属主为服务账号）。改完重启服务。

### 注意

- 环境变量对能读进程环境的人可见（同机 root、`docker inspect`）。限制宿主机与 Docker 守护进程的访问权限，`deploy/.env` 设为 0600。
- `INITIAL_ADMIN_PASSWORD` 只在 `users` 表为空时使用；首个管理员建好后可以从环境里删掉。

---

## Cloudflare：上传脚本的行为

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
INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets        # 同时上传首个管理员口令（从环境变量读）
pnpm cf:put-license-secrets                           # 首次：生成三件套，写 ~/.mb-browser/secrets/*.env
pnpm cf:put-license-secrets --rotate LICENSE_KEK --yes   # 非交互轮换 KEK（导出包全部失效，慎用）
```

轮换 `LICENSE_SIGNING_PRIVATE_KEY` 同样需要确认：已发布的壳内置的是旧公钥，轮换后所有已发出的导出包验签失败，必须用新公钥重新构建并分发。

**勿**在 `wrangler.jsonc` 的 `vars` 中配置 `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` 后再 `secret put`——远程 Worker 会报 `Binding name already in use`（code 10053）。若已部署过带 `vars` 的版本，先 `pnpm deploy:api` 清掉 plain binding，再上传 secret。

### Cloudflare 部署顺序

```bash
pnpm migrate:remote          # 1. 迁移
pnpm deploy:api              # 2. 部署 Worker（wrangler.jsonc 不含 JWT/CONFIG vars）
openssl rand -base64 32      # 3. 生成并保管 CONFIG_ENCRYPTION_KEY
INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets   #    上传 secret（deploy 之后）
# 4. Admin：登录并按需改密；保存存储目标；Setup 确认 encryption_key 为 OK
```

完整流程见 [deployment.md](./deployment.md)。

---

## JWT_SECRET

### 做什么？

1. 用户通过 `POST /login` 提交用户名与密码（`audience: admin` 或 `client`）。
2. 服务端使用 `JWT_SECRET` 对 access / refresh token 做 **HMAC-SHA256 签名**（见 `apps/api/src/lib/jwt.ts`）。
3. 客户端在后续请求中携带 `Authorization: Bearer <JWT>`。
4. `auth` 中间件用同一密钥验证签名、过期时间，并校验 `sessions` 行（JWT `sid`，ADR-017）。

涉及接口：登录、刷新 token、以及所有受保护的 `/api/*`。

### 谁接触得到？

| 组件 | 是否持有 JWT_SECRET |
|------|---------------------|
| 服务端（Node 服务端 / Worker） | ✅ |
| Admin 浏览器 | ❌ 只保存登录后的 JWT |
| Desktop / CLI | ❌ 只保存 `accessToken` / `refreshToken` |
| 最终用户 | ❌ |

### 如何设置

| 环境 | 方式 |
|------|------|
| 自建 | `deploy/.env` 或进程环境变量 `JWT_SECRET=<openssl rand -base64 32 的输出>`，重启 |
| Cloudflare | `pnpm cf:put-secrets`（自动生成，不落盘）；手动：`pnpm --filter @mb-browser/api exec wrangler secret put JWT_SECRET` |
| 本地开发 | 不设置即用开发默认值（仅 `ENVIRONMENT=local`） |

### 泄露后果

攻击者可伪造任意用户（含 admin）的 JWT，冒充身份调用 API。

### 轮换 JWT_SECRET

更换 `JWT_SECRET` 后，**所有已签发的 JWT 立即失效**，所有用户需重新登录。无需改数据库。

- 自建：改环境变量后重启。
- Cloudflare：`pnpm cf:put-secrets --rotate JWT_SECRET`（重跑脚本本身不会轮换）。

---

## CONFIG_ENCRYPTION_KEY

### 做什么？

以下字段不以明文存库，而是用 `CONFIG_ENCRYPTION_KEY` 做 **AES-GCM** 加密（`apps/api/src/lib/secret-crypto.ts`，密文前缀 `enc:v1:`）：

| 数据 | 表 / 列 | 写入入口 |
|------|---------|----------|
| 存储目标的 Access Key ID / Secret Access Key | `storage_targets` | Admin → 对象存储 |
| Browser 的代理口令（旧式单独代理字段） | `browsers.proxy_password_enc` | Admin / Desktop → Browser 配置 |
| 代理档案配置（UUID、Reality key、口令等） | `proxy_profiles.config_json_enc` | Admin → 代理档案 |

存储目标凭证只在 `direct`（预签名直传）模式下需要。自建版对象存储是本机目录，只能用 `proxy` 模式，通常不填存储凭证，这时该密钥实际保护的是代理口令与代理档案。

### 谁接触得到？

| 组件 | 是否持有 CONFIG_ENCRYPTION_KEY |
|------|-------------------------------|
| 服务端（Node 服务端 / Worker） | ✅ |
| Admin | ❌ 仅提交一次明文，不保存加密密钥 |
| Desktop / CLI | ❌ |
| 数据库（SQLite / PostgreSQL / D1）及其备份 | 仅存密文 |

### 如何设置

**必须在 Admin 录入任何凭证之前**设置好。先用开发密钥加密、后再换密钥，旧密文就解不开了。

| 环境 | 方式 |
|------|------|
| 自建 | `deploy/.env` 或进程环境变量 `CONFIG_ENCRYPTION_KEY=<openssl rand -base64 32 的输出>`，重启 |
| Cloudflare | `pnpm cf:put-secrets`（交互输入，或 `< key.txt`）；手动：`pnpm --filter @mb-browser/api exec wrangler secret put CONFIG_ENCRYPTION_KEY` |
| 本地开发 | 不设置即用开发默认值（仅 `ENVIRONMENT=local`）；Setup `encryption_key` 会显示占位符未就绪，本地可忽略 |

### 泄露后果

拿到数据库（或其备份）的人可以用此密钥解出存储凭证与代理节点凭据。

### 轮换 CONFIG_ENCRYPTION_KEY

仅更换密钥**不够**：旧密文无法用新密钥解密，也没有批量重加密工具。

1. 自建：改环境变量后重启；Cloudflare：`pnpm cf:put-secrets --rotate CONFIG_ENCRYPTION_KEY`，输入 `ROTATE` 确认（或加 `--yes`）。
2. 在 Admin → 对象存储 **逐个重新保存**存储目标的凭证（如有）。
3. 重新保存含代理口令的 Browser 配置。
4. 代理档案的更新会先解密旧配置，换密钥后会失败：**删除旧档案 → 新建 → 重新绑定 Browser**（细节见 [data-recovery-drill.md §4](./runbooks/data-recovery-drill.md)）。

旧备份里的密文属于旧密钥，用旧备份恢复时需要旧密钥，或恢复后重新录入。

**恶意篡改 / 怀疑泄露**：见 [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md)。

---

## INITIAL_ADMIN_PASSWORD

- 只在 `users` 表**为空**时于首次 `POST /login` 创建 `admin`；删除或改名 `admin` 后不会复活。
- 至少 12 位；值会先 `trim`（去掉粘贴带进来的换行）再校验。
- 自建：写进 `deploy/.env` / 环境变量，首个管理员建好后可删除。Cloudflare：`INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets`（从环境变量读，不走 argv）。
- 生产没有默认口令；只有 `ENVIRONMENT=local` 未配置时回退到开发口令。
- 建好之后再改这个值不会改口令。忘记口令用 `node main.js reset-password admin`（自建）或 `pnpm cf:reset-password admin`（Cloudflare），见 [admin-guide.md §忘记口令](./admin-guide.md#忘记口令)。

规则细节见 [security.md §首个管理员种子](./security.md)。

---

## 导出包许可：LICENSE_KEK / LICENSE_KEY_PEPPER / LICENSE_SIGNING_PRIVATE_KEY

只有使用 ADR-022「导出为本地应用」时才需要。生成方法、构建壳时用到的公钥 `MB_PACKAGE_LICENSE_PUBLIC_KEY` 见 [runbooks/standalone-package.md](./runbooks/standalone-package.md)。

| 环境 | 方式 |
|------|------|
| 自建 | 三个值写进 `deploy/.env` / 环境变量（均为单行 base64 / hex），重启 |
| Cloudflare | `pnpm cf:put-license-secrets`（见上文「上传脚本的行为」） |

轮换 `LICENSE_KEY_PEPPER` 会使已有 license key 失效；轮换 `LICENSE_KEK` 会使已有 DEK 无法解包；轮换签名私钥需要用新公钥重建壳。当前都不支持热轮换。

---

## GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET（可选，ADR-023）

启用 GitHub 登录与试用申请。两项**都**配置时 `GET /api/auth/oauth/providers` 才返回 `github`，客户端才显示 GitHub 登录按钮；缺任一项时 OAuth 接口返回 `oauth_disabled`，行为与只用密码登录的部署完全一样。

- **准备 OAuth App**：GitHub → Settings → Developer settings → OAuth Apps → New。Authorization callback URL 填**服务端自己的公开地址** + `/api/auth/oauth/github/callback`，例如自建 `https://mb.example.com/api/auth/oauth/github/callback`、Cloudflare `https://<your-worker>.workers.dev/api/auth/oauth/github/callback`。不需要申请任何 scope。
- **设置**：自建写进 `deploy/.env` / 环境变量后重启；Cloudflare 用 Wrangler（`pnpm cf:put-secrets` 不管这两项）：

  ```bash
  pnpm --filter @mb-browser/api exec wrangler secret put GITHUB_CLIENT_ID
  pnpm --filter @mb-browser/api exec wrangler secret put GITHUB_CLIENT_SECRET
  ```

- **Admin 回跳来源 `ADMIN_ORIGIN`**（不是密钥）：Admin 端的 GitHub 登录还需要它。Admin 与 API 同源，值就是服务端自己的公开来源（如 `https://mb.example.com` 或 `https://<your-worker>.workers.dev`，逗号分隔多个），Admin 回跳地址为 `<服务端>/admin/`。自建设为环境变量；Cloudflare 写在 `wrangler.jsonc` 的 `vars`。未配置时只有 Desktop 能用 GitHub 登录；`ENVIRONMENT=local` 时额外允许 `http://localhost:*` / `http://127.0.0.1:*`。
- **泄露的后果**：持有 client secret 的人可以冒充本部署向 GitHub 换取授权码对应的 token，但授权码只发给登记的回调地址。不涉及本系统的账号或数据。泄露后在 GitHub 上重新生成 secret 并重新设置。
- **GitHub 返回的 access token 不落库**：服务端用它读一次用户资料后即丢弃。

---

## 验证

```bash
curl -s https://mb.example.com/health | jq          # 只给总体状态
curl -s https://mb.example.com/api/setup/status \
  -H "Authorization: Bearer <admin-jwt>" | jq '.checks[] | select(.id | test("jwt_secret|encryption_key|admin_user|license_secrets"))'
```

Cloudflare 把地址换成 `https://<your-worker>.workers.dev`。Admin → Setup 页显示同样的检查项。

---

## 常见问题

### 和登录密码、存储凭证有什么区别？

| 名称 | 类型 | 说明 |
|------|------|------|
| Admin 用户密码 | 用户凭证 | 存 `users.password_hash`，仅用于登录 |
| JWT（accessToken） | 会话令牌 | 由 `JWT_SECRET` 签名，短期有效 |
| 存储目标凭证（如 R2 API Token） | 对象存储凭证 | 由 `CONFIG_ENCRYPTION_KEY` 加密后存库 |
| `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` | 服务端主密钥 | 运维通过环境变量或 Wrangler 配置，用户不可见 |

### 能否只配其中一个？

不能。自建生产缺任一个都不会启动；Worker 缺 `JWT_SECRET` 无法登录与鉴权，缺 `CONFIG_ENCRYPTION_KEY` 无法保存任何加密字段。

### 客户端要配置这些密钥吗？

**不要。** Desktop / CLI 只需服务端地址 + 用户登录。Desktop 在登录页或 设置 →「服务器地址」填写；CLI 见 [development.md §CLI 调用方式](./development.md#cli-调用方式)：

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl https://mb.example.com
API_PASSWORD=<password> pnpm cli login <username>
```
