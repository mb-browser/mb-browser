# 安全

## API Worker

| 允许 | 禁止 |
|------|------|
| `POST /login` 后使用 `Authorization: Bearer <JWT>` | 明文令牌进入 Git 或 R2 |
| 公开 `POST /login`、`POST /refresh-token` | 未鉴权写入 browsers/sync/R2 |
| 仅 `/health` 可无鉴权（只返回总体状态与 D1 / R2 / 迁移的连通性，不透露各密钥是否已配置） | 提交生产 `JWT_SECRET` |

### 登录 / 刷新限流

应用层（D1 计数器，兜底）：

- `POST /login`：每 IP **5 次/分钟**；同一 **(用户名, 客户端 IP)** 在 15 分钟窗口内失败 **≥10** 锁定该组合 **15 分钟**（`429 rate_limited` + `Retry-After`）；失败响应额外延迟约 400ms。按用户名的跨 IP 计数**只告警、不拒绝**——攻击者从自己的 IP 刷错误密码锁不住真实用户；现行规则见下文「账号受攻击时只告警并收紧」，早先的「20 次/分钟 + `auth.login.user_flood` 事件」已被它取代，服务端不再发出该事件。用户不存在时也对固定假盐跑一次 PBKDF2，消除用户名枚举的时序差。用户名超过 128 个字符直接返回 `401 invalid_credentials`，不写限流表。
- **计数是原子的**：IP 桶与失败计数各是一条 `INSERT … ON CONFLICT DO UPDATE … RETURNING`，窗口过期的重置也在同一条语句里，是否放行只看 `RETURNING` 的结果。(用户名, IP) 计数在**验密之前**先加一（验密成功后删除该行），所以并发请求也无法超过阈值；此前「先读、验密失败后再写回」的实现下，单 IP 并发 40 次错误密码会全部进入验密。计数列 `login_lockouts.window_started_at` 由迁移 `0017` 加入。
- **账号受攻击时只告警并收紧，不拒绝登录**：同一用户名在 **30 分钟**窗口内跨 IP 累计失败 **20 次**，该账号进入「受攻击」状态 30 分钟：
  - 经 `ALERT_WEBHOOK_URL` 发一次 `login_attack` 告警（只含用户名哈希、来源 IP 数量、失败次数；不含明文用户名与 IP），并记 `auth.login.account_attack`；
  - 状态持续期间，该账号的 (用户名, IP) 锁定阈值从 10 **收紧到 3**；
  - **正确密码始终可以登录**（来自未被锁的 IP）。不存在的用户名同样计数与告警，响应不泄露账号是否存在。
  - 登录成功只清当前 (用户名, IP) 的计数，账号级计数靠时间窗过期；管理员重置该用户密码会清掉该账号的全部计数与锁定。
- **为什么不做账号级锁定**：曾考虑「同一账号连续失败 20 次即锁 30 分钟、期间正确密码也拒绝」，最终放弃。原因有二：默认管理员用户名固定为 `admin`，4 个 IP 各 5 次即可锁住它，且每 30 分钟补 20 次可无限续锁，等于一个公开的拒绝服务入口；而原实现的计数可被并发绕过，并没有真正限制猜测次数。错误码 `account_locked` 仍保留在 shared 类型与客户端文案里一个版本，服务端不再返回。
- **解锁某个 (用户名, IP)**：等 15 分钟，或在 Admin 里重置该用户密码；也可直接删 D1 里的行：`DELETE FROM login_lockouts WHERE username LIKE '<小写用户名>|%'`（用 `wrangler d1 execute` 执行，生产库加 `--remote`）。
- **限流表清理**：每日 Cron 的 `runtime_tables_prune` 步骤删除窗口与锁定都已过期超过 1 天的 `rate_limit_buckets` / `login_lockouts` 行。
- **畸形登录请求也计数**：每 IP 的桶在读请求体之前消耗；`username` / `password` / `machineId` 不是字符串、`audience` 不是 `admin` / `client` 时返回 `400 invalid_body`（此前 `.trim()` 抛错变成 500，且不受限流约束）。
- **IPv6 按 /64 计**：限流键里的客户端地址若是 IPv6，取前 64 位（如 `2001:db8:1:2::/64`）——一个 IPv6 用户通常拿到整段 /64，逐地址计数等于不限流。每 IP 桶与 (用户名, IP) 锁定都用归一后的键；IPv4 映射地址（`::ffff:a.b.c.d`）按 IPv4 计；无法识别的值原样使用。日志与审计里的地址不归一。
- **改密接口限次**：`POST /api/auth/change-password` 按用户统计当前口令输错次数，15 分钟内 **10 次**后锁定该用户的改密 15 分钟（`429 rate_limited` + `Retry-After`），计数方式与登录相同（先原子加一再验密）。新口令不合规在计数之前拒绝，不算一次尝试；改密成功或管理员重置口令清零。
- `POST /refresh-token`：先验签，再按 **会话（`sid`）30 次/分钟** 计数；伪造 / 畸形 token 不消耗任何会话的额度。
- 畸形 JWT（非 base64url 签名、段数不对、非 JSON payload）一律按无效 token 返回 401，不再 500。

**Admin 经 Pages Function 转发时的客户端 IP**：Worker 用 `CF-Connecting-IP`（缺省回退 `X-Forwarded-For` 首段）作为限流键。Admin 请求经 Pages Functions 代理到 Worker 属于子请求，Worker 看到的 `CF-Connecting-IP` 可能是固定地址而不是用户 IP，那样所有经 Admin 登录的人会共用一个 IP 桶与同一组 (用户名, IP) 计数。实现不依赖平台的实际行为：

- Pages Function 先删除请求里客户端自带的 `X-MB-Client-IP` / `X-MB-Proxy-Secret`，再在配置了 `PROXY_SHARED_SECRET` 时把自己收到的 `CF-Connecting-IP` 写入 `X-MB-Client-IP`，并附 `X-MB-Proxy-Secret`。
- Worker 只在自己也配置了 `PROXY_SHARED_SECRET`、且请求头里的值**常量时间比较**相等时才采用 `X-MB-Client-IP`；否则沿用原逻辑。直连 Worker 的客户端伪造这两个头无效。
- 两端任一未配置时行为与之前相同（不透传）。Admin → Setup 在「请求经代理到达但 secret 缺失或不一致」时显示 `proxy_secret` 提示项，不阻断就绪。
- `PROXY_SHARED_SECRET` 等同于「可以替任意请求声明客户端 IP」的凭据，按 secret 保管；配置方法见 [secrets.md](./secrets.md#proxy_shared_secret)。
- 目前只有登录接口采用透传的 IP；导出包许可接口（`/api/package-licenses/*`）仍直接读 `CF-Connecting-IP`，它由导出包直连 Worker 调用，不经 Admin 代理。
- **确认平台实际行为**：Worker 经 Pages 子请求收到的 `CF-Connecting-IP` 取决于平台。部署后可先不配 secret，分别经 Admin 同源代理与直连 Worker 用不同用户名各做一次错误密码登录，比较 `login_lockouts.username` 中 `|` 之后记录的 IP：两者不同（或为 `local`）说明子请求丢失了真实 IP，需要配置 `PROXY_SHARED_SECRET`；配置后再测一次，并确认直连时伪造 `X-MB-Client-IP` 无效。

**分享 / 转交的用户名查询**：`POST /api/browsers/:id/shares` 与 `…/transfer` 按用户名找目标。目标是管理员、已停用或不存在时返回同一个 `400 user_not_found`，不能用来识别谁是管理员；「有没有这个普通用户」无法从响应上隐藏（成功即存在），因此每个调用方每分钟最多 30 次查询，超出 `429 rate_limited`。

### 第三方登录（ADR-023）

- **client secret 只在 Worker**：GitHub OAuth App 只登记 Worker 自己的回调地址；客户端永远拿不到 `GITHUB_CLIENT_SECRET`。GitHub 返回的 access token 只用来读一次 `/user`，不落库、不进日志；申请的 scope 为空。
- **回跳地址白名单**：desktop 只接受 `http://127.0.0.1:<端口>/…`（RFC 8252 回环，必须显式端口，`localhost` 也拒绝，避免被解析到别处）；admin 只接受 `ADMIN_ORIGIN` 中的来源。拒绝 userinfo 与 fragment。没有有效 state 的回调直接报错，**不做任何重定向**，所以不存在开放重定向。
- **state 与 PKCE**：发给 GitHub 的 state 由服务端生成（与客户端 state 无关），D1 记录 10 分钟、单次消费（条件 `UPDATE … RETURNING`）；服务端与 GitHub 之间另有一层 PKCE。回给客户端的是一次性登录码：60 秒、单次、绑定客户端第 1 步的 `code_challenge`，库里只存它的 SHA-256。即使本机其他程序截获回环回调里的登录码，没有 `code_verifier` 也换不到会话；verifier 错误不会烧掉登录码。
- **不自动合并账号**：按 GitHub 不可变的数字 id 识别；邮箱一律不用。已有账号只能在登录状态下主动绑定，绑定码必须由同一用户凭 Bearer 完成（防止把攻击者的 GitHub 身份塞进受害者账号，或反之）。账号没有可用口令时禁止解绑，避免把自己锁在外面。
- **新账号默认不可用**：首次登录建的是 `pending` 账号，`isUserActive` 只认 `active`，所以在 Admin 放行前它在所有接口上都被拒绝。口令字段写入不可验证的占位值（不是 `salt:hash` 格式，`verifyPassword` 直接返回 false，登录时仍跑一次假 PBKDF2 消除时序差）。
- **防刷**：start / callback / exchange / link 各自按 IP 每分钟 20 次；待审批账号总数上限 `trial.max_pending`（与插入在同一条条件 `INSERT` 里判断）；可选 `trial.min_github_account_age_days`。
- **Admin 控制台**：OAuth 换取 admin 会话同样要求 `role='admin'`，试用用户不能用 GitHub 登录 Admin。

### 试用配额

- `users.trial_expires_at` 非空即试用账号。到期在 `authMiddleware`、refresh、登录与 exchange 里判断（`403 trial_expired`），不依赖定时任务改状态；到期时间无法解析时按已过期处理。
- 配额按 Browser **owner** 计：共享给别人使用的试用 Browser，同步写入仍记在 owner 名下；共享池不受约束。
- **存储量的统计口径**（`lib/trial-storage.ts`）：只用 R2 list 返回的对象大小，不信客户端 manifest 里声明的 size；统计「当前可用数据」——被当前 head（提交时为新版本）引用的 sync 对象、正式 bundle（full 提交时换成暂存 bundle）、storage-state、manifest、head 与版本记录。
- **已知缺口**（配额偏宽，R2 实际占用可能高于 `trial.max_storage_bytes`）：
  - 快照（`snapshots/`）不计入，它们由全局快照保留数（`snapshotMaxCount`，至少 5）约束，最坏情况约为配额 × (1 + 保留数)；
  - 只被历史版本（最多保留 150 个版本记录）引用的 sync 对象不计入，GC 只回收不被保留版本引用的对象；
  - 扩展包（`extensions/<sha256>.zip`）全局共享，不计入任何人；
  - 字节在提交（push）时才被拦：客户端可以先经预签名 URL 或 worker_proxy 上传超额的对象与暂存 bundle，被拒的提交会删除本版本暂存 bundle，但已上传的 sync 对象要等 24 小时后的 GC（下一次成功提交触发）或孤儿清扫才回收；
  - 每次试用账号提交都要 list 其名下全部 Browser 的对象，成本与对象数成正比，只适合试用规模（默认 2 个 Browser）。

### 口令规则

设置口令的所有入口——用户改密、管理员建用户、管理员重置、首个管理员种子——共用 `@mb-browser/shared` 的 `PASSWORD_MIN_LENGTH`（**12**）与 `checkPasswordPolicy`：

- 至少 12 个字符；
- 首尾有空白字符直接拒绝（`400 password_whitespace`），**不 trim**。此前存的时候 trim、验的时候不 trim，粘贴时带上空格的口令提示保存成功，用户按原值却登录不了；
- 过短 `400 password_too_short`，缺失或不是字符串 `400 password_required`。
- 不设字符种类要求。
- Admin 的改密与用户管理表单在提交前用同一个函数校验。**登录页只校验非空**：强度规则只管「设置」，否则规则一收紧，按旧规则设下的口令连登录请求都发不出去。
- 管理员建用户 / 改用户时 `role` 只接受 `admin` / `user`，`status` 只接受 `active` / `disabled`（`pending` 只由第三方首次登录产生，放行 / 拒绝走专门接口），其余 `400 invalid_body`（此前未知的 `status` 能绕过「最后一个管理员」保护把唯一的管理员锁在外面）。

推荐额外 Cloudflare Rate Limiting / WAF：**5/min/IP** 作用于 `POST /login`（与应用层叠加）。

生产环境通过 Wrangler secrets 配置 `JWT_SECRET` 与 `CONFIG_ENCRYPTION_KEY`。本地开发使用 `apps/api/.dev.vars`。

**会话（ADR-017）**：每设备/每客户端独立 `sessions` 行；JWT 使用 `sid`。同一 `clientType:machineId` 重登只替换自己的旧会话；登出只撤销当前 session（凭 access token 即可），改密/禁用/删除用户撤销全部 session。refresh 滑动续期会话，但不超过登录时间 + 绝对上限（`session_max_age_seconds`，默认 30 天）。refresh token 一次性：已轮换的 token 在 10 秒宽限期内再次出现，视为「上一次响应丢失后的重试」或客户端并发，为同一会话重新签发一对 token（此前是返回 401，响应一旦丢失客户端就只能等着被判重放）；宽限期之后再出现视为重放，撤销整个会话并记 `auth.refresh.replay`。会话、audience、用户状态的校验都在消费 token 之前完成，签发失败会撤回本次消费。取舍见 [ADR-017 修订](./adr/017-per-device-sessions.md)。

**完整指南：** [secrets.md](./secrets.md) — 各密钥作用、设置、轮换与排错。  
**事件响应：** [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md) — 密钥被恶意篡改或怀疑泄露时的遏制与恢复。

### JWT_SECRET

在 `POST /login` 后签发与校验用户 JWT（Admin、CLI、Desktop）。切勿暴露给客户端。轮换会使所有活跃会话失效。

**缺失即拒绝服务**：只有 `ENVIRONMENT=local`（`pnpm dev:api` 通过 `--var` 注入；生产 `wrangler.jsonc` 的 `vars` 为 `production`，未设置也按生产处理）才回退到开发默认密钥。生产缺 `JWT_SECRET` 时登录与所有鉴权接口返回 503 `server_misconfigured`，Setup 的 `jwt_secret` 检查项未就绪。

### CONFIG_ENCRYPTION_KEY

加密 D1 中静态存储的 R2 API 凭证、代理口令与代理档案。仅 Worker 使用。生产未配置时**拒绝写入**这些加密字段（503 `server_misconfigured`），不再静默存明文；历史明文值仍可读。本地开发未配置时使用开发默认 key。生产就绪时在 Admin → Cloudflare **一次性**录入平台 R2 凭证；轮换 `CONFIG_ENCRYPTION_KEY` 后须重新保存。见 [secrets.md](./secrets.md)。

### D1 → R2 元数据备份

Worker Cron（`0 3 * * *`）将 D1 白名单表导出为 JSON，写入同一 R2 桶前缀 `backups/d1/{timestamp}/`（保留 30 天）。恢复前须确认该前缀 `manifest.json` 的 `ok: true`。

- **含** `users.password_hash`：恢复账号需要；**与浏览器 profile 数据共享桶 ACL**。勿将桶设为公开读。
- **不含** `refresh_tokens`、`sync_locks`、`oauth_flows`（ADR-023 OAuth 短期状态）等短暂态表；`user_identities` 会备份（漏掉的话恢复后 GitHub 登录会建出重复账号）。
- Admin 可手动触发：`POST /api/admin/ops/d1-backup`（JWT admin）。

### 存储与同步越权防护

- 预签名只签 shared `BROWSER_DATA_OBJECT_NAMES` 白名单内的对象名，路由与 `presignObjects` 双重校验；签名前断言最终 URL 路径与 `/{bucket}/{prefix}{browserId}/{name}` 逐段一致，拒绝 `..`、`?`、`#` 造成的越界。
- `sync/push` 运行时校验版本记录的路径、hash、size 与 version id；客户端拉取时再次校验路径不越出 Browser 目录、对象 hash 与记录一致。

### 首个管理员种子（ADR-003）

- 只在 `users` 表**为空**时于首次 `POST /login` 创建 `admin`；删除或改名 `admin` 后不会复活。
- 口令来自 Worker secret `INITIAL_ADMIN_PASSWORD`（`INITIAL_ADMIN_PASSWORD=... pnpm cf:put-secrets`，从环境变量读，不走 argv）。
- 生产未配置则不创建任何账号，Setup 的 `admin_user` 显示 `admin_user_no_initial_password`。
- 口令按上面的[口令规则](#口令规则)校验（至少 **12 位**）；不满足时在任何环境都不创建，Setup 显示 `admin_user_initial_password_too_short`，`pnpm cf:put-secrets` 也会在上传前拒绝。这里唯一的例外是 secret 值会先 `trim` 再校验：它是运维经 `wrangler secret` 写入的，粘贴带进来的换行不属于口令，`put-secrets` 上传前也做同样的 trim。
- 空库上并发的两次首登不会再有一次返回 500：输掉 `INSERT` 竞争的一方按「已创建」继续。
- 仅本地开发（`ENVIRONMENT=local`）未配置时回退到开发口令 `IgNDM84KjGxrcWyT`（16 位，满足口令规则）。

## 客户端（desktop / CLI）

| 允许 | 禁止 |
|------|------|
| 用户登录 → JWT 存入本机（Desktop：`~/.mb-browser/settings.json`；CLI：`~/.mb-browser/cli-session.json`） | 提交真实令牌 |
| `mb-browser login <user>`（CLI） | 共享全局 API 令牌 |

CLI 设置存于 `~/.mb-browser/settings.json`，CLI 会话（access / refresh token）单独存于 `~/.mb-browser/cli-session.json`，不与 Desktop 共用— 共享机器上请限制这两个文件的权限。Desktop 不读该文件里的 `apiBaseUrl`（只用构建期地址），CLI 改它不会把 Desktop 的请求或 refresh token 带去别的地址；CLI 的 `apiBaseUrl` 变更时会清掉 CLI 自己的会话。

客户端对 401 的处理：只清「发出该请求时所用 access token」对应的本地会话，盘上已是另一组 token 时不动。本地保存的到期时间按本机时钟换算（收到 token 的时刻 + `exp - iat`），不拿服务端绝对时间比本机时钟。

**未来**：按用户范围的 API 令牌（ADR-005）。

## 扩展、代理与配置数据

**Browser 扩展（ADR-020）**：上传的 MV3 zip 是**任意代码**，在对应 Browser 内拥有页面访问能力；内容寻址/固定 ID 解决的是分发一致性，不是信任。trust v1 已解析并展示 `permissions` / `host_permissions` / content-script matches，并标记 `<all_urls>`、`cookies`、`webRequest`、`debugger`、`management`、`proxy`、`nativeMessaging` 等高风险能力；可用 `EXTENSION_POLICY=allowlist` + `EXTENSION_ALLOWLIST`（规范化名称或 sha256）限制：批准包通过、未批准包 403 且清理 staging 对象；生产部署应配置真实 allowlist。签名/静态扫描/运行时隔离仍未做。扩展按 Browser 绑定，不共享给其他 Browser。

**代理档案的可见范围与取凭据审计（ADR-021 修订）**：

- 档案默认只有管理员可见。管理员在 Admin → 代理档案里把档案**分配**给用户（`proxy_profile_grants`），该用户的列表才包含它。
- 把档案绑到 Browser：对 Browser 有 manage 权限，并且是管理员或已被分配该档案；否则 `403 proxy_profile_not_granted`。管理员不受分配限制。
- 档案一旦绑在 Browser 上，对该 Browser 有 use 权限的人（owner、被分享者、共享池用户）启动时都能拿到完整配置——客户端要在本机运行代理内核，这是固有前提。**所以把一个绑了档案的 Browser 分享出去，等于把节点凭据交给对方。**
- 撤销分配**不解绑**：已绑定的 Browser 仍可启动，也能照常保存其他配置；该用户不能再把这个档案绑到别的 Browser，解绑后也绑不回来。要收回某个 Browser 的出口，由管理员解绑或换档案；要让已经拿到的凭据失效，只能在节点侧更换凭据。
- 每次下发明文凭据都记审计：`GET /api/browsers/:id/proxy-profile` 成功返回、`GET /api/browsers/:id/launch-secrets` 返回非空口令时，先写一条 `browser_access_audit`（`proxy_credentials_read`：操作人、时间、Browser、档案 id 与名称、访问角色、实例 id），写失败则不返回凭据。Admin → 操作日志按动作「读取代理凭据」查看。一次启动产生两条（解析启动配置与起内核各读一次）。凭据本身不进审计与日志。
- 管理员经 `GET /api/proxy-profiles/:id` 读取完整配置（编辑用）不记这类审计。
- 未解决：能拿到凭据的人可以把它带走。每人一份凭据（节点侧子账号）或自建中继是后续选项。

**代理节点（ADR-021）**：只支持手动单节点设置（`vless://` 或单个 `proxies:` YAML），不做订阅导入/自动更新。节点配置中的 UUID/Reality key/密码加密存 D1；节点运营方可以看到该 Browser 的流量与目标域名，必须使用可信节点。代理起不来/端口不通即启动失败，不静默直连；CloakBrowser 的 WebRTC 构建级禁用是主保护，`--force-webrtc-ip-handling-policy` 仅纵深。

**Browser profile / R2**：R2 中是完整浏览器 profile（Cookie、storageState 等），按 Browser 隔离；桶必须私有，生产使用 Direct R2 凭证并加密存 D1。D1 备份包含 `users.password_hash` 与加密凭证，恢复包按敏感数据管理。`CONFIG_ENCRYPTION_KEY` 轮换需按 [secrets.md](./secrets.md) 重新保存平台凭证；旧备份中的密文仍需旧 key 或重存。**删除 Browser 不可恢复**：D1 删除成功后立即异步清理 `browsers/<id>/` 整个前缀（profile、同步历史与 History 快照一并删除），误删只能依赖桶级版本化或独立备份，见 [data-recovery-drill](./runbooks/data-recovery-drill.md)。

**测试节点**：测试用 Xray/mihomo 节点（自签证书、私网 `finalRules`、测试 UUID）不得作为生产节点；生产需 systemd/正式证书/防火墙/强 UUID，并移除私网 allow。

**桌面二进制供应链**：mihomo 固定版本 + archive sha256 + 解包后 binarySha256；Desktop 启动前按随包 `proxy-core.lock.json` 校验，缺失/不匹配 fail-closed。`MB_PROXY_CORE_BIN` 是显式开发覆盖，会绕过 hash，生产禁止设置。CloakBrowser 同样按平台 pin 版本（各平台同一 Chromium 主版本，ADR-024）与关键可执行文件 sha256/size，首次下载后、启动前即按随包 `binaries.lock.json` 校验（缺失/不匹配/版本不符 fail-closed）；上游未发布签名的版本（当前 Linux arm64 145）下载时只能用同源 SHA256SUMS 校验，完整性靠 lock 中人工核对过的文件哈希；`CLOAKBROWSER_BINARY_PATH` 本地回退会绕过该校验，生产禁止设置。`pnpm check:binaries` 检查两组 lock；签名/公证/自动更新清单见 [desktop-release-hardening.md](./runbooks/desktop-release-hardening.md)。

**启动链的 fail-closed**：`auto_lookup` 的 geo 查询必须经最终生效的代理发出（HTTP 代理用 undici `ProxyAgent`，SOCKS 用 `node:http(s)` + `socks-proxy-agent`，`socks5://` 按 `socks5h` 处理，目标域名由代理解析）；查询结果与 Browser 配置都没有合法 IANA 时区时中止启动，不使用宿主机时区。mihomo 配置里的出站名固定为 `mb-proxy`，节点名不进规则字符串。固定 CDP 端口（`MB_BROWSER_E2E_CDP_PORT`）只在 `MB_BROWSER_E2E=1` 时生效。

## 日志

勿记录请求/响应体、完整 `Authorization` 头、refresh token、密码、Cookie 或 storageState。同步代理在成功路径仅记录 browser ID。

- `@mb-browser/shared` logger 统一脱敏：`authorization/token/password/secret/cookie/storageState/apiKey/privateKey/licenseKey` 等 key（子串匹配），`uuid/link/proxyConfig/dek/wrappedDek/kek/pepper` 按完整键名匹配；`Bearer <token>` / `token=<value>` 模式、`scheme://user:pass@host` 的 userinfo（代理 URL、vless 链接）、配置的本机路径。
- 登录失败只记录 `sha256(lowercase(username)).slice(0,16)`，不落明文用户名；成功登录记录 `userId`。
- API 请求带 `X-Request-Id`/`traceId`；错误体返回 `traceId`，便于用户在 support pack 中提供定位信息。
- D1 `app_logs` 默认持久化 `warn/error`；`error` 始终落库（错误率告警依赖），`debug` 始终不落库。自 `0009` 起 `event/trace_id/user_id/instance_id/route/status/duration_ms/err_json` 为独立列（旧行可为 NULL）。级别可用 `app_settings.log_persist_levels`（60s 缓存）开启 `info`，环境变量 `LOG_PERSIST_LEVELS` 优先于 D1。排障流程见 [runbooks/logging.md](./runbooks/logging.md)。

Desktop 崩溃上报（`POST /api/client/crash`）只发送错误消息、堆栈、进程类型、退出码、应用/Electron 版本、平台、machineId 与时间：

- 上报前把用户主目录替换为 `~`，并脱敏 `Bearer <token>` / `token=<value>`；堆栈截断 8 KB。
- 仅在已登录（存在 access token）时上报；未登录只保留本地文件日志。
- 不含浏览器 profile、Cookie、页面内容或完整本地路径；服务端写入 `app_logs`（`name=desktop`，保留 45 天）。

Desktop 诊断包上传（`POST /api/client/logs`，默认关闭）：

- 仅在用户于设置页显式开启「自动上传诊断」且已登录时触发；关闭后崩溃只写本地日志。设置可随时关闭；登出、会话过期或切换账号会清除该同意，重新登录需再次开启。
- 内容：`meta.json`（版本/平台/架构/machineId/apiBaseUrl/locale）+ 最近日志文件，上限 15 MB；不含 profile、Cookie、storageState、token，也**不含原生崩溃转储**（minidump 含进程内存片段，只进入用户手动导出的 support pack）。
- 日志在写入前已经过统一脱敏；服务端再限制 20 MB、每用户 5 次/24h，写入 R2 `client-logs/` 并保留 30 天，Admin 可列出/下载。
- 上传失败只记本地 warn，不阻塞崩溃处理或退出。
- 崩溃触发的自动上传每 10 分钟最多一次（进程内计），反复出现的 `unhandledRejection` 不会连续打包上传；手动上传不受限。

## Desktop

- renderer 使用 `contextIsolation: true` 与 `sandbox: true`；preload 以 CommonJS 输出（`out/preload/index.cjs`），仅用 `contextBridge` / `ipcRenderer` 暴露窄 API。
- 主窗口 `setWindowOpenHandler` 一律拒绝；`will-navigate` 只允许 dev server（`ELECTRON_RENDERER_URL`，**仅开发态**；打包后既不加载也不信任该变量）或打包的 `index.html`，其余导航被拦截。IPC 发送方校验在 Windows 上对 file URL 路径大小写不敏感。
- Desktop 与导出包薄壳的构建配置关闭了 Electron fuses `runAsNode`、`enableNodeOptionsEnvironmentVariable`、`enableNodeCliInspectArguments`。
- `renderer/index.html` 有 CSP：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`。renderer 不直接访问网络（业务经 IPC → main），无内联脚本（主题初始化在 `public/theme-init.js`）。
- 所有 IPC handler 经 `secureHandle` 注册，先校验 `event.senderFrame` 的 URL 是应用自身页面，否则记 `desktop.ipc.untrusted_sender` 并拒绝。
- `settings:get` 不向 renderer 返回 `accessToken` / `refreshToken` / 过期时间，只给 `loggedIn`；`settings:update` 只接受 `locale` / `localeSource` / `launchAtLogin` / `diagnosticsUpload` 白名单字段。
- 本地日志位于 `userData/logs/`：单文件 10 MB 轮转，保留 14 天 / 200 MB；手动导出的 support pack 包含最近 3 个日志文件、`meta.json` 与最近的 Electron 原生崩溃转储（如有；`crash-dumps/<子目录>/*.dmp`，最多 3 个、单文件 ≤ 8 MB、合计 ≤ 12 MB；`meta.json.crashDumps` 只列文件名与跳过原因，不含本地路径）。转储可能含进程内存片段，由用户决定是否发送。
- `shell:show-item-in-folder` 只打开本进程导出过的产物路径，renderer 传入的其他路径一律拒绝。
- Desktop 不在后台访问任何外部站点。

## Admin 站点（Cloudflare Pages）

### 会话存储与失效处理

- access / refresh token 只存 `localStorage`（键 `user-info`）。原先还写一份非 HttpOnly 的 `authorized-token` cookie，已移除：它不比 `localStorage` 安全，却会随每个同源请求发给 Pages。cookie 里只剩登录标记 `multiple-tabs`（`SameSite=Strict`，HTTPS 下带 `Secure`）。
- token 对页面脚本可读，XSS 即可取走；这一层靠下面的 CSP 与「业务页不使用 `v-html`」兜底。改成 HttpOnly cookie 需要 Pages Functions 参与签发与刷新，尚未实现。
- 任何请求返回 401（或 core 抛出 `SessionExpiredError`）时统一清本地会话并回登录页，并发的 401 只处理一次。`password_incorrect` / `invalid_credentials` 这两个 401 是口令错误，不触发登出。
- `/refresh-token` 被服务端拒绝（4xx）时清本地会话；断网、超时、5xx、429 属瞬时失败：access token 未过期就继续用，已过期则让当次请求失败而不登出。判定逻辑是 `packages/shared/src/admin-session.ts` 的纯函数，有单测。
- Pages Functions 代理转发前删除 `Cookie` 头：Worker 只认 `Authorization: Bearer`，不读 cookie。

### 响应头（`apps/admin/public/_headers`）

`_headers` 只作用于 Pages 的静态资源；`/api/*`、`/login`、`/refresh-token`、`/health` 由 Functions 代理，响应不经过它。

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https://*.workers.dev https://api.iconify.design https://api.simplesvg.com https://api.unisvg.com; worker-src 'self' blob:; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
```

| 指令 | 依据 |
|------|------|
| `script-src 'self'` | `index.html` 只有一个 `<script type="module" src>`，构建产物都在 `/static/js/`；`VITE_CDN=false`，不从 CDN 取脚本；没有内联脚本。构建产物里没有 `eval(` / `new Function(`；仅有的两处 `Function(...)` 是 lodash 取全局对象与 `function-bind` 的兜底分支，浏览器里走不到（可在构建产物中搜索 `eval(` / `Function(` 自行核对），所以不需要 `'unsafe-eval'` |
| `style-src 'self' 'unsafe-inline'` | `index.html` 的首屏加载动画是内联 `<style>`；Element Plus / ECharts / 主题切换在运行时写内联样式 |
| `img-src 'self' data: blob: https:` | 图标与图表用 `data:`；用户头像字段 `avatar` 可以是任意外链，故放开 `https:`（**有意放宽**；确认不使用外链头像后可收紧为 `'self' data: blob:`） |
| `font-src 'self' data:` | 字体随构建产物发布，部分以 `data:` 内联 |
| `connect-src 'self' https://*.workers.dev` + 三个 Iconify 主机 | 菜单图标写成 `ep:monitor` 这类字符串，`useRenderIcon` 对带冒号的名字走 `IconifyIconOnline`，运行时向 `api.iconify.design`（备用 `api.simplesvg.com`、`api.unisvg.com`）取图标数据；去掉这三个主机菜单图标会消失。要消除这项第三方请求，需把路由图标改成离线注册（未做）。默认同源代理模式下其余请求只需要 `'self'`。`SAME_ORIGIN_PROXY=0` 的直连模式下浏览器直接请求 Worker，故放开 `*.workers.dev`（**有意放宽**）。只用同源代理的部署应收紧为 `'self'`；直连到自定义域名的部署需要把该域名加进来，否则请求会被 CSP 拦下 |
| `worker-src 'self' blob:` | 当前业务页不创建 Worker；为依赖库保留（**拿不准，取宽**） |
| `frame-src 'self'` | 布局保留了 pure-admin 的 iframe 路由能力（`meta.frameSrc`），当前菜单没有使用外链 iframe |
| `frame-ancestors 'none'` + `X-Frame-Options: DENY` | Admin 不允许被任何页面嵌入（防点击劫持） |
| `base-uri 'self'`、`form-action 'self'`、`object-src 'none'` | 没有 `<base>`、跨站表单与插件内容 |

日志归档与诊断包的下载用 `blob:` URL 触发浏览器保存，不受上述取数指令限制。
