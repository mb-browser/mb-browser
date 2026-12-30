# 服务端 API

自建 Node 服务端（`apps/server`）与 Cloudflare Worker 跑同一个 Hono 应用（`apps/api`），接口一致。

基础 URL：本地 `http://127.0.0.1:8787`（`pnpm dev:server` / `pnpm dev:desktop` 起的 Node 服务端；`pnpm dev:api` 的 wrangler dev 也用这个端口），生产为自建服务器地址（如 `https://mb.example.com`）或 Worker URL（`https://<your-worker>.workers.dev`）。

路由常量：`@mb-browser/shared` → `API_ROUTES`。

## 鉴权

**仅 JWT**（[ADR-005](./adr/005-jwt-only-auth.md)；登录入口见 [ADR-003](./adr/003-admin-user-auth.md)）。除下方列出的公开入口外，`/api/*` 一律要求 Bearer JWT，本地开发也不例外：

| 客户端 | 请求头 | 说明 |
|--------|--------|------|
| Admin / CLI / desktop | `Authorization: Bearer <JWT>` | `POST /login` 之后 |
| Admin（pure-admin-thin） | `Authorization: Bearer <JWT>` | `POST /login` 之后 |

公开（无需先验令牌）：`GET /health`、`POST /login`、`POST /refresh-token`、`POST /api/package-licenses/activate`（license key 自证），以及 GitHub 登录的 `GET /api/auth/oauth/providers`、`GET /api/auth/oauth/:provider/start`、`GET /api/auth/oauth/:provider/callback`、`POST /api/auth/oauth/exchange`（见下文「第三方登录」）。

### 客户端协议版本

Desktop / CLI（core 的 API 客户端）每个请求都带 `X-MB-Protocol: <n>`（`API_PROTOCOL_VERSION`，当前为 2）。0.2.x 不发送该头，视为 1。

- `client` audience 的 `POST /login`、`POST /refresh-token`、`POST /api/auth/oauth/exchange`，以及 `client` 会话的所有已登录请求，要求不低于 `MIN_CLIENT_PROTOCOL_VERSION`（当前为 2）；否则返回 `426 client_upgrade_required`，消息提示升级到 0.3.0 或更高版本。登录时这项检查先于账号密码校验，不计入密码失败次数。
- `admin` audience 不检查：Admin 与服务端同一份产物发布。
- `POST /api/auth/logout` 不检查，旧客户端也能登出。
- 自己写脚本时：`/login` 不传 `audience` 即为 `client`，所以登录、refresh 与之后的每个请求都要带这个头；用 `audience: 'admin'` 登录（要求 admin 角色）的脚本不需要。
- 不兼容的接口变化时，两个常量一起加 1。旧客户端会收到明确的升级提示；新的 Desktop 会显示常驻提示条（构建配置了 Release 仓库时带下载按钮），切换服务器后撤销。

```bash
curl -s http://127.0.0.1:8787/login \
  -H 'Content-Type: application/json' -H 'X-MB-Protocol: 2' \
  -d '{"username":"alice","password":"…","clientType":"api"}'
curl -s http://127.0.0.1:8787/api/browsers \
  -H "Authorization: Bearer $TOKEN" -H 'X-MB-Protocol: 2'
```

426 响应体：
- `POST /login`、`POST /refresh-token`、`POST /api/auth/oauth/exchange`：`{ success: false, message, code: 'client_upgrade_required', data: null }`（OAuth exchange 在消费登录码之前检查，登录码不会被烧掉）。
- 已登录请求：`{ error, code: 'client_upgrade_required' }`。

`POST /login` 请求体：`{ username, password, audience, clientType?, machineId? }`。

- `clientType`：`desktop | cli | admin | api`；缺省时 admin 登录为 `admin`，其它为 `api`。
- `machineId`：客户端稳定 id；同一 `clientType:machineId` 重新登录只替换旧会话。
- 限流与锁定：每 IP 超限或 (用户名, IP) 连续失败被锁 → `429 rate_limited`，带 `Retry-After`。同一账号跨 IP 在 30 分钟内失败 20 次只告警并把该账号的单 IP 阈值从 10 收紧到 3，**不再拒绝正确密码**（`account_locked` 错误码保留在类型里但服务端不再返回）。用户名上限 128 个字符。详见 [security.md](./security.md#登录--刷新限流)。
- `POST /refresh-token` / `POST /logout` 绑定当前 session；登出不影响其它端（ADR-017）。
- `POST /refresh-token`：
  - 先验签，再按会话限流 30 次/分钟，超出返回 `429 rate_limited`。
  - refresh token 一次性，轮换是带条件的单条 `UPDATE ... RETURNING`，并发两次只有一次成功。
  - 同一 token 在轮换后 10 秒内再次使用（上一次响应丢失后的重试，或客户端并发）：为同一会话再签发一对 token，返回 200。超过 10 秒或库中已无该 token，视为重放：撤销会话，返回 `401 session_expired`。
  - 会话 / audience / 用户状态校验在消费 token 之前；被这些校验拒绝（401 / 403）的请求不消费 token。
  - 成功时会话 `expires_at` 滑动到 `now + tokenTtl`，但不超过 `created_at + sessionMaxAgeSeconds`；已超过上限返回 `401 session_expired`。
- `POST /api/auth/logout`：凭 `Authorization` 撤销当前会话，body 不再需要 `refreshToken`（旧客户端带上也忽略）；无 token 返回 401。
- `PUT /api/admin/settings/auth`：可选 `sessionMaxAgeSeconds`（限幅 1–365 天，默认 30 天）；`GET` 返回 `sessionMaxAgeSeconds` / `defaultSessionMaxAgeSeconds`。
- 账号状态（登录、refresh、OAuth exchange 共用）：`pending` → `403 account_pending`；`disabled` → `403 account_disabled`；试用已到期 → `403 trial_expired`。已登录请求在 `authMiddleware` 里同样判断试用到期，返回 `403 { error, code: 'trial_expired' }`（`POST /api/auth/logout` 除外）。`GET /api/auth/me` 多返回 `trialExpiresAt`。

### 第三方登录与试用账号（[ADR-023](./adr/023-github-oauth-and-trial-accounts.md)）

部署同时配置 `GITHUB_CLIENT_ID` 与 `GITHUB_CLIENT_SECRET` 才启用（见 [secrets.md](./secrets.md)）；未启用时下列 provider 相关接口返回 `404 oauth_disabled`。共享类型见 `@mb-browser/shared` 的 `oauth.ts`（含 `computePkceChallenge` / `generateOAuthRandom`）。

登录流程（客户端视角）：

1. 生成 `state` 与 PKCE `code_verifier`，`code_challenge = BASE64URL(SHA-256(code_verifier))`（只支持 S256）。
2. 浏览器打开 `GET /api/auth/oauth/github/start?client=desktop|admin&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256`。
   - `redirect_uri`：desktop 只允许 `http://127.0.0.1:<端口>/…`（必须显式端口）；admin 只允许服务端变量 `ADMIN_ORIGIN` 中的来源（逗号分隔；`ENVIRONMENT=local` 额外允许 `http://localhost:*` / `http://127.0.0.1:*`）。都拒绝 userinfo 与 `#fragment`。不合规 → `400 oauth_invalid_redirect`。
   - `state` 为 8–512 个可见 ASCII 字符，原样回传。
   - 成功 → `302` 到 GitHub 授权页。服务端另生成发给 GitHub 的 state（数据库 `oauth_flows`，10 分钟）以及与 GitHub 之间的 PKCE。
3. GitHub 回调 `GET /api/auth/oauth/github/callback`（OAuth App 里登记这个地址：API 自己的 origin + 该路径）。state 无效 / 过期 / 已用 → `400 oauth_state_invalid`，**不重定向**。否则 `302` 回 `redirect_uri`：
   - 成功：`?code=<一次性登录码>&state=<客户端 state>`。登录码 60 秒有效、只能用一次、绑定第 1 步的 `code_challenge`。
   - 失败：`?error=<code>&state=…`，`code` 为 `oauth_access_denied`（用户取消）、`oauth_provider_error`（与 GitHub 通信失败）、`trial_closed`（待审批账号已达 `trial.max_pending`）、`oauth_account_too_new`（GitHub 账号注册不满 `trial.min_github_account_age_days`）。
   - 首次登录的 GitHub 账号自动建本地账号：用户名 `gh-<login>`（小写，冲突时追加 4 位随机后缀），`role='user'`、`status='pending'`，口令为不可验证的占位值（只能 GitHub 登录，直到 Admin 设置口令）。**不按邮箱合并**已有账号。
4. 客户端核对 `state` 后 `POST /api/auth/oauth/exchange`，body `{ code, codeVerifier, machineId? }`。响应与 `POST /login` 同结构（`{ success, data }` / `{ success: false, message, code, data: null }`）：
   - `client=desktop` 建 `clientType='desktop'`、`audience='client'` 会话；`client=admin` 建 `clientType='admin'`、`audience='admin'` 会话，且要求 `role='admin'`，否则 `403 admin_only`。
   - 登录码无效 / 过期 / 已用 / verifier 不匹配 → `400 oauth_code_invalid`（verifier 错误不会烧掉登录码）；账号状态错误见上文（`account_pending` 时不建会话）。

已登录用户绑定 GitHub（浏览器跳转带不了 Bearer，所以绑定入口是 JSON 接口）：

- `POST /api/auth/oauth/github/link`（Bearer）：body `{ client, redirectUri, state, codeChallenge }`，校验同 start，返回 `{ authorizeUrl }`；客户端用浏览器打开。回调成功时同样带 `code` + `state` 回跳；该 GitHub 身份已属于别的账号 → `error=oauth_identity_in_use`，当前账号已绑定另一个 GitHub 身份 → `error=oauth_identity_exists`。
- `POST /api/auth/oauth/link/complete`（Bearer）：body `{ code, codeVerifier }`，登录码必须由同一用户发起，返回 `{ identity }`。绑定码不能用于 exchange，登录码也不能用于 link/complete。
- `GET /api/auth/oauth/identities`（Bearer）：当前用户已绑定的身份。
- `DELETE /api/auth/oauth/identities/:provider`（Bearer）：解绑；账号没有可用口令时 `409 oauth_unlink_forbidden`，未绑定 `404 oauth_identity_not_found`。

限流：start / callback / exchange / link 各自按 IP 每分钟 20 次（link/complete 与 exchange 共用一个桶），超出 `429 rate_limited`。

试用账号（`users.trial_expires_at` 非空）：

- Admin `POST /api/admin/users/:id/approve` 放行 pending 账号（body `{ trial?: boolean }`，默认 `true`：试用期从现在起 `trial.duration_days` 天；`false` 直接转正式账号）；`POST /api/admin/users/:id/reject` 转为 `disabled`。非 pending → `409 user_not_pending`。
- `PUT /api/admin/users/:id/trial`：`{ trialExpiresAt: ISO | null }`（设置 / 清空 = 转正式账号）或 `{ extendDays }`（从 max(当前到期, 现在) 起延长），二选一。
- 配额按 Browser **owner** 计（ADR-018），共享池不受限：
  - 新建 / 克隆 / 转交 / Admin 改 owner 到试用账号时，名下 Browser 数 ≥ `trial.max_browsers` → `403 quota_exceeded`（附 `quota: 'browsers'`、`limit`、`used`）。
  - 同步提交（`POST /api/browsers/:id/sync/push`）、克隆、转入时按对象存储记录的对象大小计算存储量，超过 `trial.max_storage_bytes` → `403 quota_exceeded`（`quota: 'storage'`），提交被拒时删除本版本暂存。统计口径与缺口见 [security.md](./security.md#试用配额)。
  - 导出包许可签发（`POST /api/browsers/:id/package-licenses`）与设置新代理（`PUT /api/browsers/:id/browser-config` 改 `proxy.server` 或换 `proxyProfileId`；Admin 给试用账号分配代理档案）默认 `403 trial_feature_disabled`，由 `trial.allow_package_export` / `trial.allow_proxy_profiles` 打开。
- `GET/PUT /api/admin/settings/trial`：`{ maxBrowsers, maxStorageBytes, durationDays, allowPackageExport, allowProxyProfiles, maxPending, minGithubAccountAgeDays }`，默认 `2 / 200 MiB / 7 / false / false / 50 / 0`；PUT 可只传部分字段，类型错误 `400 invalid_body`，数值超范围夹紧。

## 请求关联（traceId）

- `/api/*`、`/login`、`/refresh-token` 响应头返回 `X-Request-Id`。
- 客户端可传合法 UUID 的 `X-Request-Id`；非法/缺失时服务端生成。Desktop/CLI 的 `ApiClient` 会自动带当前 traceId。
- 未捕获 500 的响应体包含 `{ error, code: 'internal_error', traceId }`；其它错误体可能带 `traceId`。
- `JWT_SECRET` 缺失（且非 `ENVIRONMENT=local`）时，需要签发 / 校验 JWT 的请求返回 `503 { error, code: 'server_misconfigured', traceId }`，不降级运行（见 [security.md](./security.md)）。
- 客户端侧错误码（不经 HTTP 返回）：`sync_pull_failed`（启动拉取失败，见 [incremental-sync.md](./incremental-sync.md)）、`instances_running`（Desktop 有运行中实例时拒绝登出）。
- 自建服务端请求体超限返回 `413 { error, code: 'payload_too_large' }`：上传类请求（同步对象 / 暂存、扩展暂存、诊断包）上限为 `MB_MAX_UPLOAD_BYTES`（默认 4 GiB），其余请求固定 16 MiB。Cloudflare 由边缘限制请求体（100 MB）。
- 排障时优先用 `traceId` 在 Admin Logs / 服务端日志（自建 stdout，Cloudflare `wrangler tail`）中检索；日志模型见 [ADR-019](./adr/019-logging-and-diagnostics.md)。

## 端点

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 公开健康检查（`healthy` / `degraded` / `unhealthy`）；带产品标识 `product: "mb-browser"`，Desktop 切换服务器时据此确认对端；`checks` 只含 `database` / `storage` / `migrations`，各密钥与管理员的明细只在 `/api/setup/status` |
| GET | `/api/setup/status` | 完整搭建检查清单（仅 admin；含 `db_backup` 新鲜度） |
| POST | `/api/admin/ops/d1-backup` | 手动数据库备份到对象存储（仅 admin；SQLite 整库快照 / D1 表级 JSON；PostgreSQL 由外部工具负责）。路径名沿用旧称 |
| GET | `/api/admin/ops/d1-backup/status` | 最近备份时间与成败（仅 admin） |
| GET | `/api/admin/metrics` | 运行指标聚合（仅 admin；活跃实例 / stale 心跳 / sync fail / 备份 / 24h error / Top error events / 同步会话 p50/p95） |
| GET | `/api/admin/logs` | 热库 `app_logs` 查询（仅 admin；`level/event/traceId/userId/browserId/q/from/to`） |
| GET | `/api/admin/logs/archives` | 列出对象存储里的月归档（仅 admin） |
| GET | `/api/admin/logs/archives/:yyyyMm` | 下载月归档 gzip（仅 admin） |
| POST | `/api/admin/logs/archives/run` | 立即补归档所有已结束、尚未归档的 UTC 月并推进水位线；已归档月份出现迟到行时与原归档合并，不覆盖（仅 admin）|
| GET | `/api/admin/client-logs` | Desktop 诊断包列表（仅 admin；对象存储 `client-logs/`，保留 30 天） |
| GET | `/api/admin/client-logs/download?key=` | 下载诊断包（仅 admin；key 限定 `client-logs/*.zip`） |
| GET/PUT | `/api/admin/settings/auth` | Token TTL（仅 admin） |
| GET/PUT | `/api/admin/settings/snapshot` | History 每 Browser 快照上限（仅 admin；默认 20，夹紧 5–100） |
| GET/PUT | `/api/admin/settings/trial` | 试用配额与防滥用配置（仅 admin；ADR-023） |
| GET | `/api/auth/oauth/providers` | 已启用的第三方登录提供方（公开） |
| GET | `/api/auth/oauth/:provider/start` | 发起第三方登录，302 到提供方（公开） |
| GET | `/api/auth/oauth/:provider/callback` | 提供方回调，302 回客户端并附一次性登录码（公开） |
| POST | `/api/auth/oauth/exchange` | 登录码 + PKCE verifier 换会话（公开，响应同 `/login`） |
| POST | `/api/auth/oauth/:provider/link` | 已登录用户发起绑定，返回 `authorizeUrl`（JWT） |
| POST | `/api/auth/oauth/link/complete` | 完成绑定（JWT） |
| GET | `/api/auth/oauth/identities` | 当前用户已绑定的身份（JWT） |
| DELETE | `/api/auth/oauth/identities/:provider` | 解绑（JWT；无可用口令时拒绝） |
| POST | `/login` | Admin 登录（`success` + `data` pure-admin 格式） |
| POST | `/refresh-token` | 刷新 JWT 对 |
| GET | `/api/auth/me` | 当前用户（JWT） |
| POST | `/api/auth/logout` | 撤销当前会话（凭 access token） |
| GET/PATCH | `/api/me/preferences` | 当前用户 UI 偏好（`themeMode` / `primaryColor` / `locale`，JWT） |
| GET/POST | `/api/browsers` | 列表 / 创建；列表 query：`groupId`、`tagId`、`ungrouped=1`、`scope`（ADR-018）。创建与 `PUT /api/browsers/:id` 的请求体做运行时校验——须为 JSON 对象，`name` 为去首尾空白后 1–200 字符的字符串（创建必填，更新不可为 null），`userAgent` ≤1024、`fingerprintSeed` ≤200 字符（更新时可为 null 表示清空），否则 `400 invalid_body` |
| PUT | `/api/admin/browsers/:id/owner` | 分配 / 收回 owner（仅 admin；`ownerUserId: string \| null`） |
| POST | `/api/browsers/:id/transfer` | Owner / Admin 按完整登录账号转交 |
| GET/POST | `/api/browsers/:id/shares` | 分享列表 / 新增分享（owner / admin；使用级） |
| DELETE | `/api/browsers/:id/shares/:userId` | 取消分享（owner / admin） |
| POST | `/api/browsers/:id/messages` | 给 Admin 留言（有 use 权限即可） |
| GET | `/api/browsers/:id/extensions` | 扩展登记列表（use 权限；ADR-020） |
| POST | `/api/browsers/:id/extensions/upload-credentials` | 申请 staging 上传凭证（manage；`{ originalSha256, sizeBytes }`，≤32 MiB；`mode` 为 `direct` 或 `proxy`） |
| PUT | `/api/browsers/:id/extensions/staging/:originalSha256` | proxy 模式（经服务端中转）上传 zip 字节（manage） |
| POST | `/api/browsers/:id/extensions/commit` | 规范化登记（manage；`{ originalSha256 }`）：MV3 校验、key 注入、写 `extensions/<sha256>.zip`、数据库登记，幂等 |
| POST | `/api/browsers/:id/extensions/download-credentials` | 下载凭证（use；`{ sha256s }`，仅限该 Browser 已登记包） |
| GET | `/api/browsers/:id/extensions/content/:sha256` | proxy 模式（经服务端中转）读取扩展包字节（use） |
| DELETE | `/api/browsers/:id/extensions/:extensionId` | 删除登记（manage；存储对象保留给清理任务） |
| GET | `/api/proxy-profiles` | 代理档案列表（ADR-021 脱敏视图，不含密钥；带 `ownerUserId` / `ownerUsername`，团队档案为 `null`）。admin 得到全部；其他用户得到**分配给自己的团队档案 + 自己的私有档案** |
| POST | `/api/proxy-profiles` | 新建代理档案（`endpoint` 或 `core`，配置加密落库）。可选 `scope`：`team`（仅 admin，admin 缺省值）建**团队档案**；`private`（非 admin 缺省值、Desktop 总是传它）建调用者自己的**私有档案**（非 admin 传 `team` 为 `403 forbidden`；每人最多 50 个，超出 `409 proxy_profile_limit`；试用账号受 `trial.allow_proxy_profiles` 约束）。`core` 的 `config` 为 `{ protocol, link }` 或 `{ protocol, node }`，协议 `vless` / `vmess` / `trojan` / `ss` / `hysteria2`，链接与节点字段由 shared `proxy-nodes.ts` 校验 |
| GET | `/api/proxy-profiles/:id` | 代理档案详情（admin，或私有档案的本人；解密完整配置，供编辑；响应体不得落地日志）。对非 admin 不存在与无权同为 `404` |
| PUT/DELETE | `/api/proxy-profiles/:id` | 更新/删除代理档案（admin，或私有档案的本人；对非 admin 不存在与无权同为 `404`；删除后绑定自动置空，分配记录一并删除） |
| GET | `/api/proxy-profiles/:id/grants` | 档案的分配名单（仅 admin）。返回 `ProxyProfileGrant[]`：`{ profileId, userId, username, nickname, createdAt, createdByUserId, createdByUsername }` |
| PUT | `/api/proxy-profiles/:id/grants/:userId` | 把档案分配给用户（仅 admin；无请求体；幂等，重复分配返回原记录）。返回 `{ ok: true, grant }`。档案不存在 `404 proxy_profile_not_found`；用户不存在 `404 user_not_found`；目标是 admin `400 invalid_target`；私有档案 `400 proxy_profile_private` |
| DELETE | `/api/proxy-profiles/:id/grants/:userId` | 撤销分配（仅 admin）。返回 `{ ok: true, removed }`。已绑定该档案的 Browser 不受影响 |
| PUT | `/api/browsers/:id/browser-config` | `proxyProfileId`：绑定/解绑代理档案（manage；ADR-021）。把它改成**另一个**档案时，非 admin 必须已被分配该团队档案或是该私有档案的本人，否则 `403 proxy_profile_not_granted`（档案不存在时同一结果）；原值不变或置 `null` 不校验分配 |
| GET | `/api/browsers/:id/proxy-profile` | 启动链读取绑定档案的**完整配置**（use；含 VLESS 链接/凭据，响应体不得落地日志）。不要求调用方被分配该档案；每次成功返回写一条 `proxy_credentials_read` 审计。可选 `?purpose=test`（Desktop「测试代理档案」）只写进审计 `details.purpose`，缺省或未知值记 `launch`，不影响权限 |
| GET | `/api/browsers/:id/launch-secrets` | 启动链读取自定义代理口令 `{ browserId, proxyPassword }`（use）。`proxyPassword` 非空时写一条 `proxy_credentials_read` 审计；可选 `?purpose=test`（Desktop 测试自定义代理）同上只进审计 |
| POST | `/api/package-licenses/activate` | 导出包启动授权（**公开**；license key 自证；返回签名令牌 + 机器包装 DEK；ADR-022）。可选 `legacyMachineHashes: string[]`（≤ 4）：绑定值命中其中之一时改绑到 `machineHash`（指纹迁移）。许可密钥缺失或不可用时 503 `server_misconfigured`，不绑定机器、不扣次数；扣次之后服务端自身出错会退回本次扣减 |
| POST | `/api/browsers/:id/package-licenses` | owner/admin 为自己可管理的 Browser 签发导出许可（响应一次性包含 `licenseKey` 与 `dek`，不得落地日志；许可密钥未配置时 503 `server_misconfigured`） |
| POST | `/api/browsers/:id/package-licenses/:licenseId/abandon` | 导出组包失败后撤销刚签发的许可（manage 权限；仅对**从未激活**、本人签发或 admin 的许可生效；返回 `{ ok, changed }`，不满足条件时 `changed=false`；许可不属于该 Browser 时 404 `package_license_not_found`） |
| POST | `/api/admin/package-licenses` | 签发导出许可（仅 admin；响应一次性包含 `licenseKey` 与 `dek`，不得落地日志） |
| GET | `/api/admin/package-licenses` | 许可列表（仅 admin；`browserId`、`limit`） |
| GET | `/api/admin/package-licenses/:id` | 许可详情（仅 admin） |
| POST | `/api/admin/package-licenses/:id/revoke` | 吊销许可（仅 admin） |
| POST | `/api/admin/package-licenses/:id/reset-machine` | 重置机器绑定（仅 admin；可指定 `activationId` / `machineHash`，省略=全部。指定的目标不属于该许可时 404 `package_license_not_found`、不做修改；只有目标是当前绑定的机器才清空绑定） |
| GET | `/api/admin/package-licenses/:id/activations` | 机器激活记录（仅 admin） |
| GET | `/api/admin/package-licenses/:id/launches` | 启动授权记录（仅 admin） |
| POST | `/api/client/logs` | Desktop 崩溃诊断包上传（JWT；multipart `file`，≤20 MB，5 次/24h，仅用户开启自动上传后） |
| GET | `/api/me/inbox` | 当前用户收件箱（自己提交的线程 + Admin 回复 + `unread`） |
| GET | `/api/me/inbox/unread-count` | 未读回复数（Desktop 30s 轮询） |
| POST | `/api/me/inbox/read-all` | 打开收件箱后标记所有未读回复已读 |
| POST | `/api/admin/messages/:id/reply` | Admin 回复留言（`{ body }`；回复后置 resolved） |
| GET | `/api/browsers/:id/access-audit` | 单 Browser 归属操作日志（owner / admin；`limit`） |
| GET | `/api/admin/audit` | 全局操作日志：归属 + 元数据 + 配置 + 同步 / 锁 / 接管（仅 admin；`source=access\|metadata\|config\|sync\|all`、`action`、`browserId`、`limit`（1–200，默认 100）、`before`）。筛选在各表 SQL 里执行（不再是每表取 200 条后筛）；按时间倒序分页，响应体仍是数组，还有更早记录时带响应头 `X-Next-Cursor`，把它（等于最后一条的 `createdAt\|id`）作为下一页的 `before`；游标格式不对 → `400 bad_request`。`createdAt` 一律为 ISO-8601 UTC |
| GET | `/api/admin/messages` | 留言收件箱（仅 admin；`status` 过滤） |
| PUT | `/api/admin/messages/:id` | 标记已读 / 已解决（仅 admin） |
| POST | `/api/browsers/batch` | 批量标签/分组（user JWT；逐项结果） |
| POST | `/api/admin/browsers/batch` | 批量标签/分组/删除/克隆（admin JWT）。单次至多 100 个 id；`clone` 至多 10 个（超出 → `400 batch_too_large`） |
| GET/PUT/DELETE | `/api/browsers/:id` | CRUD |
| POST | `/api/instances/heartbeat` | 实例心跳；实例行绑定调用者与 Browser，已存在的行用户不同或换 Browser → `403 forbidden`（旧行 `user_id` 为空时由下一次心跳认领）。`instanceId` 正持有该 Browser 未过期的锁时，实例行只属于锁上绑定的用户——其他人用它发心跳 → `403`，已被别人占用的行由持锁者拿回。请求体做运行时校验，`status` 须为 `starting\|running\|stopping\|syncing\|stopped\|error`（否则 `400 invalid_status`），`instanceId` / `browserId` / `machineId` 为 1–200 字符的字符串、`platform` 为 `darwin\|win32\|linux`、`pid` 为非负整数或 null（否则 `400 invalid_body`） |
| GET | `/api/instances` | 实例列表，按心跳倒序；`?limit=`（默认 200，上限 500）与 `?offset=` 分页，响应仍为数组|
| POST | `/api/sync/lock/acquire` | 获取同步锁；`renewOnly: true` 仅续期（锁行不存在、或不属本实例 / 本用户 → `409 lock_lost`，不抢占；行还在且持有者仍是调用方时，即使 `expires_at` 已过也续期成功——没有人接管过它）。单条原子语句，并发只有一个成功；锁绑定 JWT 用户（同实例换用户不能重入）；`ttlSeconds` 限幅 `[30, 3600]`，非数字用 600；stale 抢占优先看 `renewed_at`（> 90 秒）；缺 `browserId` / `instanceId` → `400 invalid_body` |
| POST | `/api/sync/lock/release` | 释放锁：需「使用」权限，只能释放本实例且本用户的锁（他人 → 403）；无锁返回 `{ ok: true, released: false }` |
| GET | `/api/sync/lock/:browserId` | 锁状态 |
| POST | `/api/sync/lock/force-release` | Admin 强制释放（仅 admin） |
| GET | `/api/admin/locks` | 全部云端锁 + 持有者心跳/stale（仅 admin） |
| POST | `/api/browsers/:id/takeover` | B 端请求接管；无线程锁时 `code: no_lock` |
| GET | `/api/browsers/:id/takeover/pending?instanceId=` | 锁持有者轮询未决请求 |
| GET | `/api/browsers/:id/takeover/latest?fromInstanceId=` | 发起方轮询结果（含 `holderStale`） |
| POST | `/api/browsers/:id/takeover/:requestId/decision` | 持有者决定（原子；approve 后同 Browser 其他 requested 立即 expired；A 端自行关闭上传）。`decision` 只接受 `approved` / `declined`（否则 400）；非 Admin 须是锁绑定的用户，只知道持有者 instanceId → 403 |
| POST | `/api/browsers/:id/takeover/:requestId/force` | 强制接管：发起方 + 持有者 stale，或 Admin |
| POST | `/api/browsers/:id/sync/push?force=1` | 冲突处置「保留本机」：仅 full，跳过 parent 校验并记 `conflict_overwrite`；仍需持锁、仍走 head CAS |
| GET/PUT | `/api/browsers/:id/storage-state` | 对象存储里的 storage state。`PUT` 立即生效、不随版本走，用于运行期间的周期抓取，**只接受当前持锁者**（`X-Instance-Id` 持有未过期锁且锁用户为调用者，否则 `409 lock_not_held`；不隐式获取锁——丢锁后的迟到写入正是要挡住的）；Stop 时随 push 一起提交的那一份走 `PUT sync/storage-state-staging/:versionId` |
| GET | `/api/browsers/:id/bundle` | 下载 Browser 数据包（gzip，proxy 模式）。响应头 `x-amz-meta-syncversion` 是这份 bundle 对应的同步版本（direct 模式下预签名 GET 由存储 以同名头返回 `customMetadata.syncVersion`）。**`PUT` / `POST` 已删除**：正式 bundle 只由服务端写入（提升 push 的暂存、物化、恢复、克隆），且只在 head 仍是该版本时才写 |
| GET/PUT | `/api/browsers/:id/manifest` | Manifest 元数据 |
| GET | `/api/client/config` | 客户端元数据（无密钥）：`{ version, storage: { name, bucket, prefix, uploadMode } \| null }` |
| POST | `/api/client/crash` | Desktop 崩溃上报（JWT；写 `app_logs`，按用户限流） |
| GET/POST/PUT/DELETE | `/api/admin/storage-targets` | 对象存储目标（仅 JWT admin）。字段 `name`、`bucket`、`endpoint`、`region`、`prefix`、`uploadMode`（`direct` / `proxy`）、`accessKeyId`、`secretAccessKey`、`isDefault`、`status`；响应不回传密钥，只给 `hasCredentials`。`prefix` 固定为 `browsers/`（可省略；传其他值 → `400 storage_prefix_fixed`），响应恒为 `browsers/`，直传预签名的对象键同样固定在 `browsers/<id>/` 下；`endpoint` 须为不带 query / fragment / 凭据的 http(s) URL，否则 `400 storage_endpoint_invalid`；`direct` 模式缺 endpoint 或任一密钥 → `400 storage_direct_incomplete`；自建（本机目录存储）不支持 `direct` → `400 storage_direct_unsupported`；缺 `name` / `bucket` → `400 storage_target_required`；不存在 → `404 storage_target_not_found` |
| POST | `/api/browsers/:id/upload-credentials` | 预签名 PUT URL（`mode: direct`，或 `proxy` 经服务端中转）；响应含 `bucket`、`prefix`、`objects`；`objects` 只接受 `storage-state.json` / `manifest.json`，外加至多一个 `bundle-staging/<uuid>.tar.gz`与至多一个 `storage-state-staging/<uuid>.json`组成的不重复非空数组，否则 400 `invalid_body`；**不再签发正式 `bundle.tar.gz` 的上传 URL**；含暂存名时要求 `X-Instance-Id` 持锁（`409 lock_not_held`；无人持锁时隐式获取）；含 `storage-state.json` 时要求严格持锁（不隐式获取，与 `PUT storage-state` 一致） |
| POST | `/api/browsers/:id/download-credentials` | 预签名 GET URL；`objects` 只接受三个固定对象名（暂存名不可下载） |
| POST | `/api/browsers/:id/sync-complete` | 直连 R2 上传 `storage-state.json` / `manifest.json` 后的 manifest 登记 + 审计；`uploaded` 为空、含未知名或含 `bundle.tar.gz` → `400 invalid_body`（正式 bundle 不由客户端上传） |
| GET | `/api/browser-groups` | 浏览器分组列表（用户 metadata 选择） |
| GET/POST/PUT/DELETE | `/api/admin/browser-groups` | 分组 CRUD（仅 admin） |
| POST | `/api/auth/change-password` | 当前用户修改自己的密码（JWT；`{ currentPassword, newPassword }`；当前密码错误 → `401 password_incorrect`；成功后撤销该用户全部会话） |
| GET/POST | `/api/admin/users` | 用户列表 / 创建（仅 admin；`?status=pending` 为待审批筛选；列表项含 `trialExpiresAt`、`identities`） |
| POST | `/api/admin/users/:id/approve` | 放行 pending 账号（仅 admin；`{ trial?: boolean }`，默认开始试用期） |
| POST | `/api/admin/users/:id/reject` | 拒绝 pending 账号 → `disabled`（仅 admin） |
| PUT | `/api/admin/users/:id/trial` | 设置 / 延长 / 清空试用到期（仅 admin；`trialExpiresAt` 或 `extendDays` 二选一） |
| GET/PUT/DELETE | `/api/admin/users/:id` | 用户详情 / 更新（角色、状态 `active \| disabled`（`pending` 只由系统产生）、昵称、重置密码）/ 删除（仅 admin；不能禁用、降级或删除自己与最后一个 active admin；删除后其 Browser 回共享池） |
| GET | `/api/browser-tags` | 启用中的标签列表（已登录；用户 metadata 选择） |
| GET/POST | `/api/admin/browser-tags` | 标签列表 / 创建（仅 admin） |
| GET/PUT/DELETE | `/api/admin/browser-tags/:id` | 标签详情 / 更新 / 删除（仅 admin） |
| GET | `/api/geo-lookup-templates/default` | 默认 geo 查询模板（已登录；启动链 `auto_lookup` 使用） |
| GET | `/api/geo-lookup-templates/:id` | 指定 geo 查询模板（已登录） |
| GET/POST | `/api/admin/geo-lookup-templates` | geo 查询模板列表 / 创建（仅 admin） |
| GET/PUT/DELETE | `/api/admin/geo-lookup-templates/:id` | geo 查询模板详情 / 更新 / 删除（仅 admin） |
| GET | `/api/browsers/:id/browser-config` | 读取 Browser 配置（use；代理口令等密钥不在此返回，见 `launch-secrets`） |
| GET | `/api/browsers/:id/config-audit` | 单 Browser 配置变更记录（use） |
| GET | `/api/browsers/:id/launch-secrets` | 启动链读取 legacy `proxy_*` 配置的解密口令（use；响应体不得落地日志） |
| GET/PUT | `/api/browsers/:id/metadata` | 备注 / 标签 / 分组（GET 需 use，PUT 需 manage） |
| GET | `/api/browsers/:id/metadata-audit` | 单 Browser 元数据变更记录（use） |
| GET | `/api/instances/:id` | 单个实例（需对其 Browser 有 use 权限，否则 `404 instance_not_found`） |
| GET | `/api/admin/browsers/:id/snapshots` | Browser History 列表（[ADR-010](./adr/010-browser-history-admin-only.md)） |
| POST | `/api/admin/browsers/:id/snapshots` | 从当前 materialized bundle 手动创建 History。有心跳未 stale 的运行实例 → `409 browser_running`；有未过期的同步锁 → `409 sync_in_progress`（恢复 / 删除快照 / 克隆同此）。创建 / 恢复 / 克隆期间服务端以自身身份持有该 Browser 的同步锁（`holderInstanceId` 形如 `server:<op>:<uuid>`，TTL 300 秒，结束即释放），客户端这段时间 acquire 得 `409 lock_held`、写同步数据得 `409 lock_not_held`。bundle 的 `syncVersion` 与 head 不一致时先同步物化一次，做不到（对象缺失、超过物化上限、head 以 bundle 为准等）→ `409 bundle_stale` + `headVersion` / `bundleVersion`，克隆同此 |
| POST | `/api/browsers/:sourceId/clone` | 克隆 Browser（user JWT；仅自己的 Browser；新 Browser 归自己；[ADR-014](./adr/014-browser-clone-unique-id.md)、[ADR-018](./adr/018-browser-ownership-and-shared-pool.md)） |
| POST | `/api/admin/browsers/:sourceId/clone` | 克隆 Browser（admin JWT；新 uuid + bundle 复制；[ADR-014](./adr/014-browser-clone-unique-id.md)）。先写完 R2（bundle / storage-state / 版本 / head / manifest）再写 D1，中途任何一步失败都删掉新行并清空新前缀，不会留下没有 head 的空壳 Browser；`409 bundle_stale` 见上（用户克隆同此） |
| POST | `/api/admin/browsers/:id/snapshots/:snapshotId/restore` | 云端恢复（复制 snapshot → bundle + 新 full head）。`409 browser_running` / `409 sync_in_progress` 同上；head 条件写，恢复期间 head 被推进 → `409 sync_conflict`，正式 bundle 不被改写（先写暂存，head 写成功后才提升）。恢复成功后删除 `storage-state.json` 并清空 manifest 的 `storageStateUpdatedAt`（它属于恢复前的最后一次会话） |
| DELETE | `/api/admin/browsers/:id/snapshots/:snapshotId` | 删除 History |
| GET | `/api/admin/browsers/:id/snapshots/:snapshotId/bundle` | 下载快照 bundle（admin） |
| GET | `/api/browsers/:id/sync/head` | 最新同步版本指针（ADR-006） |
| GET | `/api/browsers/:id/sync/versions/:versionId` | 版本 manifest JSON |
| GET | `/api/browsers/:id/sync/objects/:hash` | 按内容寻址下载对象 |
| PUT | `/api/browsers/:id/sync/objects/:hash` | 上传对象（`proxy` 模式）；需持锁 |
| PUT | `/api/browsers/:id/sync/bundle-staging/:versionId` | 全量上传暂存 bundle（proxy 模式）；versionId 须为 UUID，需持锁；push 成功后服务端提升为正式 bundle，失败即删，>24h 由 Cron 清理 |
| PUT | `/api/browsers/:id/sync/storage-state-staging/:versionId` | 随版本暂存的 storage-state（proxy 模式；direct 模式预签 `storage-state-staging/<uuid>.json`）；versionId 须为 UUID、请求体须为 JSON、需持锁；同 id 的 push 成功后服务端提升为正式 `storage-state.json`，push 被拒即删，>24h 由 Cron 清理 |
| POST | `/api/browsers/:id/sync/push` | 发布版本并更新 head；增量时异步物化 + GC。结构校验失败（非 UUID version、已存在的 version、不安全路径、非法 hash/size）→ 400 `invalid_body`；delta 中相对父版本变化的对象未上传 → 400 `sync_object_missing`；`createdAt` 由服务端覆盖。需 `X-Instance-Id` 持有未过期锁且锁用户为调用者（`409 lock_not_held`；无人持锁时隐式获取；未持锁被拒时不清理暂存）；head 条件写，并发推进 → `409 sync_conflict` + `headVersion`（本请求刚写的版本 JSON 被删除）；版本 JSON 以「必须不存在」条件写入并带 `customMetadata.createdAt`；full 版本成功后提升同名暂存 bundle（`customMetadata.syncVersion`）并建快照；同名的 storage-state 暂存一并提升。后台顺序为 prune → GC → 暂存清理 → 物化 → 快照；物化流式打包（分片上传到暂存前缀后再条件写），写 bundle 前校验 head 仍是该版本，否则放弃（不计为 `materialize_fail`） |
| POST | `/api/browsers/:id/sync/fail` | 客户端上报同步失败；写 `sync_log`，连续 3 次触发告警。「连续」以最近一次 push 成功（`sync_full_v*` / `sync_delta_v*`）为分界，storage-state 上传不打断计数。`message` 截断到 500 字符后才进日志与告警；按（Browser，用户）每 10 分钟至多 20 条，超出 → `429 rate_limited` |
| GET | `/api/browsers/:id/sync/status` | 同步可观测性（head、bundle 大小、对象/版本计数、`bundleVersion`、`bundleStale`）。`bundleVersion` 即 bundle 的 `customMetadata.syncVersion`，下载响应头不可用时客户端可用它校验 bundle 是否就是 head |

见 [ADR-004](./adr/004-master-cf-direct-r2.md)。中转路由（`PUT storage-state`、`GET bundle`、`sync/*-staging`）供 `upload_mode = proxy` 的存储目标使用（Node 自建服务端的默认形态）。

增量同步细节：[incremental-sync.md](./incremental-sync.md)、[ADR-006](./adr/006-incremental-browser-sync.md)。

### `GET /api/browsers` 筛选

| Query | 说明 |
|-------|------|
| `groupId` | 仅返回该分组下的 Browser |
| `tagId` | 仅返回带有该标签的 Browser |
| `ungrouped=1` | 仅返回 `group_id IS NULL` 的 Browser |
| `scope` | `mine`（我是 owner）、`shared`（别人分享给我）、`pool`（共享池）、`all`（仅 Admin）；普通用户默认前三者，Admin 默认 `all` |

可组合使用（例如 `tagId` + `groupId`）。`core` → `ApiClient.listBrowsers({ groupId?, tagId?, ungrouped?, scope? })`。

### Browser 归属、共享与共享池（[ADR-018](./adr/018-browser-ownership-and-shared-pool.md)）

| 角色 | 判定 | 能力 |
|------|------|------|
| `admin` | JWT role=admin | 全量可见；全部操作 |
| `owner` | `browsers.owner_user_id = 当前用户` | 使用 + 管理 + 分享 / 转交 + 删除 + 克隆 |
| `shared` | `browser_shares` 有行 | 使用（启动 / 同步 / 接管）；不可管理 |
| `pool` | `owner_user_id IS NULL` | 使用；不可管理（仅 Admin 管理） |

- 每个 Browser 响应新增 `ownerUserId`、`ownerUsername`、`isPool`、`accessRole`、`capabilities`；客户端按 `capabilities` 渲染，不自行推导。
- 不可见 → `404 browser_not_found`；可见但缺能力 → `403 forbidden`。
- **隐式获取同步锁（兼容行为）**：所有要求持锁的写入口（`sync/push`、`PUT sync/objects/:hash`、`PUT sync/bundle-staging/:versionId`、`PUT sync/storage-state-staging/:versionId`、含暂存名的 `upload-credentials`）在该 Browser **没有未过期的锁**时，用与 `lock/acquire` 相同的原子语句为调用方（`X-Instance-Id` + JWT 用户，TTL 600 秒）获取锁后放行，`sync_log` 记 `lock_acquire` / `implicit`。他人持有未过期锁、或缺 `X-Instance-Id` 时照旧 `409 lock_not_held`。原因：旧客户端上传失败后在 `finally` 里释放锁，重试时不会重新 acquire。调用方本来就有权 acquire，不扩大权限；并发仍由 head 条件写兜底。**移除条件**：不带持锁续期的旧客户端全部淘汰后，回退为只校验持锁。
- 归属变更（分配 / 转交 / 收回 / 删除）在存在活跃同步锁时返回 `409 browser_in_use`。`lock/release` 也要求「使用」权限：失去权限的旧实例由锁 TTL 或 Admin `force-release` 兜底。
- 分享是**使用级**授权：可启动 / 同步（含 `launch-secrets` 与 sync 写入），不可改配置 / 删除 / 再分享 / 克隆。
- 克隆 / 分叉会继承源 Browser 的使用级分享（新 owner 从 share 行排除）；共享池 Browser 由 Admin 管理，不复制 share。
- 留言入库 `admin_messages`，Admin 端列表加载 + 60s 轮询；用户端收件箱 30s 轮询未读数，不引入 WebSocket。已读 / 已解决记录 `read_at`、`read_by_user_id`、`resolved_at`、`resolved_by_user_id`；Admin 回复记录 `reply_body`、`replied_at`、`replied_by_user_id`，并清空 `user_read_at` 使回复重新计入未读。
- 操作日志：`browser_access_audit` 覆盖 `create / delete / clone / assign / revoke / transfer / share / unshare / owner_user_deleted / proxy_credentials_read`（最后一项是取明文代理凭据，`details` 含 `source`（`proxy_profile` 或 `launch_secrets`）、`purpose`（仅 `proxy_profile`：`launch` / `test`）、`profileId`、`profileName`、`accessRole`、`instanceId`，不含凭据）；`browser_metadata_audit` / `browser_config_audit` 覆盖元数据与配置更新；`sync_log` 覆盖同步 / 锁 / 接管 / 物化。各表均写入 `browser_name` 与操作人（或实例 ID）快照，Browser / 用户删除后日志保留（`browser_id` 置空），`GET /api/admin/audit` 合并返回，Admin「操作日志」页统一查看。

请求体见 `apps/api/src/routes/`。
