# ADR-023：GitHub OAuth 登录与试用账号

- **状态**：已接受（API、Admin、Desktop 均已实施）
- **修订**：[ADR-017](./017-per-device-sessions.md)（新增一种建立会话的入口，会话本身不变）
- **被修订**：[ADR-025](./025-self-host-first-deployment.md)（Admin 与 API 同源托管在 `/admin/`，`ADMIN_ORIGIN` 即服务器自身的公开地址）

## 背景

这个仓库公开后，需要一个让访客直接上手的试用环境。现在只能用用户名和密码登录，账号由 Admin 手工创建。陌生人想试用，要先找维护者要账号，门槛太高。

这个产品管理的是带独立指纹和代理的多个浏览器环境。对公众敞开注册，很容易被批量注册后滥用，R2 存储费用也会失控。所以试用入口必须同时满足两点：

- 登录要方便；
- 账号是否开通、能用多少资源，由维护者掌控。

约束：

- 自建部署必须能继续只用密码登录，OAuth 是可选能力；
- 业务逻辑放在 `packages/core` 和 `apps/api`，renderer 不碰 core（见 [ARCHITECTURE.md](../../ARCHITECTURE.md)）；
- 登录成功后仍走 ADR-017 的每设备会话，refresh、撤销、多设备逻辑都不变。

## 决策

### 1. 提供方：先接 GitHub，按提供方抽象

- 第一版只接 GitHub OAuth App：申请不需要审核，开源项目的访客基本都有 GitHub 账号。
- 服务端按 `provider` 参数分派，Google 等后续提供方只需要新增一个适配器，不改流程。
- 部署级开关：只有同时配置了 Worker secret `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET` 才启用 GitHub 登录。未配置时，接口返回 `oauth_disabled`，客户端隐藏 GitHub 登录按钮。

### 2. 身份模型：新表 `user_identities`，不改 `users` 的主键语义

- 新迁移增加 `user_identities` 表：

  ```text
  provider          'github'
  provider_user_id  GitHub 的数字 id，不用会变的 login
  user_id           → users.id，ON DELETE CASCADE
  login、avatar_url  仅用于展示
  created_at、last_login_at
  UNIQUE(provider, provider_user_id)
  ```

- 首次用 GitHub 登录时自动建 `users` 行：
  - `role='user'`，`status='pending'`；
  - 用户名取 `gh-<login>`，冲突时追加短随机后缀；
  - `password_hash` 写入一个永远无法验证通过的值，所以这类账号不能用密码登录，除非 Admin 之后为它设置口令。
- **不自动合并账号。** 已有的密码账号要绑定 GitHub，只能在登录状态下主动绑定。即使邮箱相同也不合并，避免通过邮箱接管账号。

### 3. 账号状态：新增 `pending`

- `UserStatus` 从 `active | disabled` 扩为 `active | pending | disabled`，同步修改 shared 类型。
- `isUserActive` 仍然只把 `active` 视为可用，所以 `pending` 账号在所有现有鉴权点都被拒绝，不需要逐个接口补判断。
- 登录或换取会话时，遇到 `pending` 返回专门的错误码 `account_pending`。客户端据此提示「已提交试用申请，等待管理员审核」，不显示成「账号已禁用」。
- Admin 用户列表增加「待审批」筛选，提供一键放行（转为 `active` 并开始试用期）和拒绝（转为 `disabled`）。

### 4. 登录流程：服务端回调 + 一次性登录码 + PKCE

GitHub OAuth App 只登记 API 自己的回调地址 `<api>/api/auth/oauth/github/callback`。client secret 只存在于 Worker，客户端永远拿不到。

1. 客户端生成 `state` 和 PKCE 的 `code_verifier` / `code_challenge`。
2. 客户端打开 `GET /api/auth/oauth/github/start`，参数为 `client`（desktop 或 admin）、`redirect_uri`、`state`、`code_challenge`。
3. API 校验 `redirect_uri`：
   - desktop 只允许 `http://127.0.0.1:<port>/…`；
   - admin 只允许配置的 Admin 来源（`ADMIN_ORIGIN`，或同源代理下的 Admin 地址）。
4. API 把这次请求的参数写进 D1 的短期记录（有效期 10 分钟），然后 302 跳到 GitHub 授权页。
5. GitHub 回调到 API。API 用 code 换取 GitHub access token，读取用户 id，然后找到或新建本地账号。
6. API 生成**一次性登录码**：有效期 60 秒，只能用一次，绑定到第 1 步的 `code_challenge`。然后 302 回到客户端的 `redirect_uri`，带上登录码和 `state`。
7. 客户端核对 `state` 后，调用 `POST /api/auth/oauth/exchange`，提交登录码、`code_verifier`、`machineId` 和 `clientType`：
   - API 校验通过后，按 ADR-017 创建会话，返回与密码登录相同结构的 token；
   - 账号为 `pending` 时返回 `account_pending`，不创建会话。

GitHub 返回的 access token 用完即丢，不落库。

各端的实现：

- **Desktop**：main 进程在 `127.0.0.1` 的随机端口临时起一个只处理一次回调的 HTTP 监听，用系统浏览器打开第 2 步的地址，收到回调后立即关闭监听。流程代码放在 `packages/core`，Electron main 只负责打开浏览器和起本地监听，renderer 通过 IPC 发起登录。不在应用内嵌网页登录框，因为嵌入的网页能读到用户在里面输入的 GitHub 凭据。
- **Admin**：标准的整页跳转。PKCE 参数存在 `sessionStorage`，回调页完成换取。Admin 控制台仍只允许 `role='admin'`，所以试用用户不能用 GitHub 登录 Admin。管理员要用 GitHub 登录 Admin，需先在个人设置里绑定 GitHub（§2）。
- **CLI**：第一版不支持，继续用密码登录。

### 5. 试用配额与到期

- 部署级配置存在 `app_settings`，Admin 可以修改：

  | 配置 | 含义 | 示例 |
  |---|---|---|
  | `trial.max_browsers` | 每个试用账号的 Browser 上限 | 2 |
  | `trial.max_storage_bytes` | 每个试用账号的 R2 存储上限 | 200 MB |
  | `trial.duration_days` | 试用天数，从放行时起算 | 7 |

- 给 `users` 增加可空列 `trial_expires_at`。值为空表示不是试用账号，不受试用配额约束。Admin 放行 GitHub 账号时写入到期时间，也可以随时延长，或清空使它转为正式账号。
- 到期在鉴权中间件里判断：已过期的试用账号按 `disabled` 处理，返回 `trial_expired`。不依赖定时任务去改状态。
- 配额在写入时校验：
  - 新建或克隆 Browser 时检查数量；
  - 同步提交时按服务端已记录的对象大小累计存储量，超限返回 `quota_exceeded`。
- 试用账号默认禁用两类高风险能力：
  - 导出单独运行包（ADR-022）；
  - 自建代理档案（ADR-021）。

  这两项由配置 `trial.allow_package_export` 和 `trial.allow_proxy_profiles` 控制，默认都是 `false`。

### 6. 防滥用

- `start`、`callback`、`exchange` 三个接口都按 IP 限流，复用现有的 D1 令牌桶。
- 首次登录自动建出的 `pending` 账号按部署设上限，配置项 `trial.max_pending`。超过后新的 GitHub 登录返回 `trial_closed`，防止有人用大量 GitHub 账号把待审批队列刷满。
- 可选：要求 GitHub 账号注册满 N 天（配置 `trial.min_github_account_age_days`），GitHub 用户接口会返回注册时间。

## 后果

### 正面

- 访客用 GitHub 一键申请试用，维护者在 Admin 一键放行，不再需要手工建账号、传密码。
- 会话、refresh、撤销、多设备逻辑完全复用 ADR-017，新增代码只负责「换取会话」这一步。
- client secret 只在 Worker 里。登录码一次性、短时效且绑定 PKCE，即使被本机其他程序截获也无法使用。
- 自建部署不配置 GitHub secret 时，行为和现在完全一样。

### 负面

- 新增两张表（身份、OAuth 短期状态）和 `users.trial_expires_at` 一列。`status` 多一个取值，所有展示状态的地方都要认识 `pending`。
- 存储配额依赖服务端记录的对象大小。现有记录如果有遗漏，配额会偏宽，需要在实现时核对。
- Desktop 的本地回调监听要处理端口占用、用户中途关闭浏览器、超时等情况，测试面比密码登录大。
- 试用环境需要一个单独的 Cloudflare 账号和一个 GitHub OAuth App，并要维护对应的 secret。

## 曾考虑的替代方案

- **客户端直接和 GitHub 换 token（不经 API 回调）**：GitHub OAuth App 换 token 需要 client secret。放进客户端等于公开，所以否决。
- **GitHub Device Flow（输入设备码登录）**：适合 CLI，但桌面端体验比跳转浏览器差。以后给 CLI 加 OAuth 时再考虑。
- **按邮箱自动合并到已有账号**：GitHub 邮箱可以不验证或隐藏，合并会带来账号接管风险。否决，只允许登录后主动绑定。
- **登录即开通，只靠配额限制**：体验最顺，但这个产品的性质决定了它最容易被滥用，所以选择待审批。
- **Google 和 GitHub 一起做**：Google 需要配置同意屏幕，超出测试用户数量后还要走验证。等 GitHub 跑通后，按同一套适配器接入。

## 实施记录

API 侧（迁移 `0026_oauth_identities_and_trial.sql`）按本 ADR 实施，以下是实现时补充或细化的地方：

- **绑定流程的接口形态**（§2 只要求「登录状态下主动绑定」）：浏览器整页跳转带不了 Bearer，所以绑定入口是 `POST /api/auth/oauth/:provider/link`（Bearer，返回 `authorizeUrl`），回调同样发一次性码，再由 `POST /api/auth/oauth/link/complete`（Bearer + `code_verifier`）写入身份。绑定码必须由发起绑定的同一用户完成，登录码与绑定码互不通用。另加 `GET /api/auth/oauth/identities` 与 `DELETE /api/auth/oauth/identities/:provider`（账号没有可用口令时拒绝解绑）。
- **OAuth 短期状态表** 命名为 `oauth_flows`，state 行与登录码行共用（`kind`）；登录码只存 SHA-256。
- **服务端与 GitHub 之间也用 PKCE**（GitHub OAuth App 已支持），与客户端 ↔ API 的 PKCE 相互独立；发给 GitHub 的 state 由服务端生成，不是客户端的 state。
- **Admin 回跳来源**只认 Worker 变量 `ADMIN_ORIGIN`（逗号分隔）；「同源代理下的 Admin 地址」没有可信的自动识别方式，未实现。`ENVIRONMENT=local` 额外允许 `localhost` / `127.0.0.1`。
- **新增错误码**：`oauth_access_denied`（用户在 GitHub 取消）、`oauth_provider_error`、`oauth_account_too_new`（§6 的账号年龄要求）、`oauth_identity_in_use`、`oauth_identity_exists`、`oauth_identity_not_found`、`oauth_unlink_forbidden`、`user_not_pending`。callback 阶段的错误以 `?error=<code>&state=…` 回跳客户端；state 无效时不重定向。
- **放行**默认开始试用期，`{ trial: false }` 可直接转正式账号；**拒绝**保留账号行并置 `disabled`，同一 GitHub 账号再次登录得到 `account_disabled`，不会重新排进待审批队列。
- **配额范围**：除新建 / 克隆外，转交与 Admin 改 owner 到试用账号时同样检查数量与存储；克隆时把要复制的源 bundle 计入存储。
- **「自建代理档案」的含义**：试用账号不能在 Browser 配置里设置新的内联代理或换绑代理档案（原样保存已有值不受影响），Admin 也不能把代理档案分配给试用账号；`trial.allow_proxy_profiles` 一并放开。
- **存储量口径与缺口**：见 [security.md「试用配额」](../security.md#试用配额)。快照、只被历史版本引用的对象、共享扩展包不计入，且字节在提交时才被拦，所以配额偏宽。
- **Desktop 侧**（core `auth/oauth-login.ts`）：回环监听只绑定 `127.0.0.1`、端口由系统分配，只接受一次 `GET /callback`（其他路径 404，不结束流程）；state 常量时间比较，callback 的 `error` 只接受错误码形态的值；等待上限 5 分钟，可取消，任何结局都关闭监听。本地错误码 `cancelled`、`timeout`、`oauth_state_mismatch`、`oauth_callback_invalid`、`oauth_listener_failed`、`oauth_open_failed`，主进程另有 `oauth_in_progress`（同一时间只允许一个流程）。主进程只用 `shell.openExternal` 打开当前 API 源下的 start 地址。
- **试用配置**的默认值在代码里（`app_settings` 只存改过的值），Admin 经 `GET/PUT /api/admin/settings/trial` 读写。

## 参考

- [ADR-005](./005-jwt-only-auth.md)、[ADR-017](./017-per-device-sessions.md)：JWT 与每设备会话
- [ADR-018](./018-browser-ownership-and-shared-pool.md)：Browser 归属
- [ADR-021](./021-proxy-core-and-leak-hardening.md)、[ADR-022](./022-portable-package-license.md)：试用默认禁用的能力
- RFC 6749（OAuth 2.0）、RFC 7636（PKCE）、RFC 8252（原生应用 OAuth，回环重定向）

Admin 侧：

- `redirect_uri` 用 Admin 站点根地址（`origin + BASE_URL`），不用 `#/login`。原因是 API 拒绝带 `#` 的地址，而根地址总由 Pages 直接返回 `index.html`。（已修订，见 [ADR-025](./025-self-host-first-deployment.md)「修订：Cloudflare 也由 Worker 托管 Admin」：Pages 已不用，`/admin/` 根地址现由 Worker Static Assets 或自建的 `apps/server/src/admin-static.ts` 返回 `index.html`，结论不变。）
- `src/oauth-callback-capture.ts` 在路由创建前执行：先把回跳参数收进 `sessionStorage`，再用 `history.replaceState` 清掉查询串，然后按发起时的意图（登录或绑定）跳到对应页面。这样一次性登录码不会留在地址栏和浏览历史里。
- 登录方式的绑定和解绑在账号页 `/mbbrowser/account`，入口在右上角用户菜单的「登录方式」。

只开放 GitHub 登录（托管试用环境）：

- Admin 与 Desktop 增加构建变量 `VITE_PASSWORD_LOGIN`，默认保留密码表单，写 `false` 时登录页只显示 GitHub 登录。这样自建部署仍能只用密码登录，托管试用环境则不暴露密码入口。
- 这只是界面开关。要让管理员账号也不能用口令登录，需在 D1 把其 `password_hash` 设为 `!oauth-only`；全局的「禁止密码登录」服务端开关暂不实现，需要时另行决策。
- Admin 登录页可选显示「下载桌面客户端」（构建变量 `VITE_RELEASES_REPO`），链接到 GitHub Release 中由 `release.yml` 上传的固定文件名。
