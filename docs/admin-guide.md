# Admin 使用指南

Admin 是服务端同源托管的 Web 管理后台，地址是 `<服务器>/admin/`（自建：`apps/server`；Cloudflare：同一 Worker 的静态资源）。只有 `admin` 角色能登录；普通用户只用 Desktop / CLI。

部署见 [self-host.md](./self-host.md) / [deployment.md](./deployment.md)，服务端密钥见 [secrets.md](./secrets.md)，Desktop 端见 [desktop-guide.md](./desktop-guide.md)，本地开发怎么起 Admin 见 [development.md](./development.md#admin)。

## 首次上线顺序

1. 用初始管理员登录（生产空库只用 `INITIAL_ADMIN_PASSWORD` 创建 `admin`，没有默认口令），右上角用户菜单 →「修改密码」。
2. **系统配置**：确认关键检查项通过（见下文）。
3. **对象存储**：确认有一个启用的默认存储目标，上传方式符合部署形态。
4. 按需：**用户管理**建账号、**代理档案**录入并分配、**标签管理** / **分组管理**维护词表。
5. Desktop 登录后，在**实例监控**能看到它的心跳。

## 菜单

侧栏 **MB Browser** 下的菜单（中文 / English 界面名，路由都在 `/mbbrowser/` 下）：

| 菜单 | 路由 | 用途 |
|------|------|------|
| 系统配置 / Setup | `setup` | 就绪检查、会话与令牌、数据库备份、History 保留、试用账号 |
| 用户管理 / Users | `users` | 账号、角色、待审批与试用期 |
| 浏览器 / Browsers | `browsers` | Browser 配置、元数据、归属与 History |
| 留言 / Messages | `messages` | 用户对共享池或无权管理的 Browser 提交的申请 |
| 操作日志 / Audit log | `audit` | 归属、分享、创建 / 删除 / 克隆等生命周期操作，以及读取代理凭据 |
| 分组管理 / Browser Groups | `browser-groups` | Browser 分组（[ADR-009](./adr/009-browser-groups.md)） |
| 标签管理 / Browser Tags | `browser-tags` | 固定标签词表 |
| 实例监控 / Instances | `instances` | 客户端心跳、云端锁与强制释放 |
| 运行指标 / Metrics | `metrics` | 活跃实例、心跳超时、同步失败、备份状态 |
| 日志 / Logs | `logs` | 服务端持久化的近期 warn / error 日志 |
| 对象存储 / Object storage | `storage` | 存储目标 |
| 代理档案 / Proxy Profiles | `proxy-profiles` | 代理出口与分配 |
| 导出许可 / Package Licenses | `package-licenses` | 单 Browser 导出包的许可（[ADR-022](./adr/022-portable-package-license.md)） |
| 地理模板 / Geo Templates | `geo-templates` | IP 地理查询模板 |

右上角用户菜单另有「登录方式」（路由 `account`，绑定 GitHub）、「修改密码」与退出。

## 系统配置（Setup）

页面顶部是就绪检查，数据来自 `GET /api/setup/status`。下列六项全部通过即 `ready: true`：`database`、`migrations`、`storage`、`storage_default`、`admin_user`、`jwt_secret`；其余项不通过只显示为待处理。

| 检查项 id | 界面名 | 含义 |
|-----------|--------|------|
| `database` | 数据库 | 数据库可连接 |
| `migrations` | 数据库迁移 | 迁移已应用。自建服务端启动时自动迁移；Cloudflare 用 `pnpm migrate:remote` |
| `storage` | 对象存储（服务器） | 服务端自己的对象存储可读写（探针写 / 读 / 删） |
| `storage_default` | 默认存储目标 | 有默认存储目标且状态为启用 |
| `storage_upload` | 客户端上传通道 | 见下表 |
| `admin_user` | 管理员账号 | 至少有一个用户；生产空库且未配置（或过短的）`INITIAL_ADMIN_PASSWORD` 时失败 |
| `encryption_key` | CONFIG_ENCRYPTION_KEY | 已配置且不是开发占位值（本地开发失败可忽略） |
| `jwt_secret` | JWT_SECRET | 已配置且不是开发占位值；本地开发用内置开发密钥算通过 |
| `license_secrets` | 导出包许可密钥 | `LICENSE_KEK`、`LICENSE_SIGNING_PRIVATE_KEY`、`LICENSE_KEY_PEPPER` 齐全；不用导出包功能可忽略 |
| `db_backup` | 数据库备份新鲜度 | 最近一次备份成功且不超过 48 小时；PostgreSQL 由外部工具负责，显示为通过 |

`storage_upload` 按默认存储目标的上传方式判断：

| 情况 | 结果 |
|------|------|
| 经服务器中转，自建 Node 服务端 | 通过（自建的常规形态） |
| 经服务器中转，Cloudflare Worker | 待处理：能用，但大量上传前应改为预签名直传 |
| 预签名直传，自建服务端（本地目录存储） | 失败 `storage_upload_direct_unsupported`：改回经服务器中转 |
| 预签名直传，缺 Endpoint / 访问密钥 / `CONFIG_ENCRYPTION_KEY` | 失败，提示缺哪一项 |
| 预签名直传，配置齐全 | 通过 |

公开的 `/health` 只暴露 `database`、`storage`、`migrations` 三项；三项都通过但其他项有失败时总体为 `degraded`。

同一页下方的设置区：

- **会话与令牌**：令牌有效期（小时，最长 24 小时）与会话最长保持（天）。只影响之后新签发的令牌。会话按设备独立（[ADR-017](./adr/017-per-device-sessions.md)）：Desktop、CLI、Admin 各自一个会话，同一设备同一客户端重新登录只替换自己的旧会话；登出只撤销当前会话，改密、禁用、删除用户会撤销该用户全部会话。
- **数据库备份**：显示最近备份时间，可点「立即备份」。自建 SQLite 每日整库快照到对象存储 `backups/sqlite/`，Cloudflare D1 为表级导出到 `backups/d1/`，PostgreSQL 用数据库自身工具。恢复见 [self-host.md](./self-host.md) 与 [runbooks/d1-r2-business-restore.md](./runbooks/d1-r2-business-restore.md)。
- **History 保留**：每个 Browser 保留的快照数，超出自动删最旧。
- **试用账号**：GitHub 首次登录建出的试用账号的配额（Browser 数、存储、试用天数、是否允许导出包 / 代理档案、待审批上限、GitHub 账号最少注册天数）。

## 对象存储

存储目标决定客户端怎么读写 Browser 数据。所有 Browser 共用默认存储目标，没有 per-Browser 绑定（[ADR-008](./adr/008-browser-metadata-single-r2.md)）。服务端自己用的存储由部署方式决定（自建：本机目录；Cloudflare：R2 绑定），这里配置的只是客户端通道。

| 上传方式 | 适用 | 需要填写 |
|----------|------|----------|
| 经服务器中转（`proxy`） | **自建部署必须用这个**；Cloudflare 本地开发 | 名称、Bucket 即可 |
| 预签名直传（`direct`） | Cloudflare R2 或其他 S3 兼容存储的部署；大文件不经服务器 | Endpoint（R2 为 `https://<account_id>.r2.cloudflarestorage.com`）、区域（默认 `auto`）、Access Key ID / Secret Access Key；桶必须与服务端使用的是同一个 |

- 自建服务端把对象存在本机目录，保存预签名直传目标会返回 400 `storage_direct_unsupported`。
- 前缀固定为 `browsers/`，表单里只读：服务端与直传签名都只用这个根，传其他值返回 400 `storage_prefix_fixed`。
- 新库预置一个 `Local (server proxy)` 目标（经服务器中转），自建直接用它即可。
- 访问密钥用 `CONFIG_ENCRYPTION_KEY` 加密入库，编辑时留空保持不变；轮换该密钥后要重新保存各目标的密钥（见 [secrets.md](./secrets.md)）。
- Cloudflare 生产配置 R2 直传的分步说明：[runbooks/cloudflare-r2-direct-upload.md](./runbooks/cloudflare-r2-direct-upload.md)。

## 用户管理

| 操作 | 说明 |
|------|------|
| 新增 / 编辑 | 用户名、密码、昵称、角色（管理员 / 用户）、状态（启用 / 禁用）；编辑时密码留空保持不变 |
| 删除 | 不可撤销，不能删除自己 |
| 待审批 | 状态筛选选「待审批」：「放行」（默认「开始试用期」，取消勾选则直接转为正式账号）或「拒绝」（账号被禁用） |
| 试用期 | 列表显示试用到期与绑定的第三方账号；「试用期」对话框可延长天数、指定到期时间或「转为正式账号」 |

权限：

- **管理员**：Admin 全部功能，也能用 Desktop / CLI。
- **用户**：只能用 Desktop / CLI（`audience: client`），登录 Admin 会被拒绝。
- **禁用**：登录被拒，已有会话失效。

### 忘记口令

还能登录的管理员可以在「用户管理」里给别人重置口令。所有管理员都登不进去时，在服务器上用命令重置：

```bash
# 自建（在服务端所在机器 / 容器里，服务端运行中也可执行）
node main.js reset-password admin
docker compose -f deploy/compose.yaml exec server node main.js reset-password admin

# Cloudflare（仓库根目录，需要 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN）
pnpm cf:reset-password admin            # 线上 D1
pnpm cf:reset-password admin --local    # 本地开发 D1
```

- 新口令不走命令行参数：交互终端里不回显输入两次；非交互时从 `MB_NEW_PASSWORD` 或管道 stdin 读。口令规则与 Admin 相同（至少 12 位，首尾不能有空白）。
- 效果与 Admin 重置口令相同：替换口令哈希、吊销该用户全部会话（已登录的端需要重新登录）、清掉登录与改密的失败计数。
- `INITIAL_ADMIN_PASSWORD` 只在用户表为空时生效，改它不能找回口令。
- 用户被禁用时命令会提示；禁用状态仍需在 Admin 里改。

### GitHub 登录（可选，[ADR-023](./adr/023-github-oauth-and-trial-accounts.md)）

服务端配置 `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`，`ADMIN_ORIGIN` 设为服务器自己的公开来源（如 `https://mb.example.com`）；GitHub OAuth App 的回调地址填 `<服务器>/api/auth/oauth/github/callback`（见 [secrets.md](./secrets.md)）。

- GitHub 首次登录（Desktop 或 Admin）建出的是待审批的普通用户 `gh-<login>`，在用户管理放行后才能用 Desktop。
- 管理员要用 GitHub 登录 Admin：先用口令登录，在用户菜单 →「登录方式」绑定 GitHub。

## 浏览器

- **配置**：代理、geo、UA、指纹等启动配置（[ADR-007](./adr/007-browser-config.md)）。
- **元数据**：备注、标签（只能从标签词表多选，[ADR-008](./adr/008-browser-metadata-single-r2.md)）、分组。
- **归属与共享池**：Browser 有所有者，可分享给其他用户；共享池 Browser 由管理员维护（[ADR-018](./adr/018-browser-ownership-and-shared-pool.md)）。
- **历史**：云端时间点快照，可从当前 bundle 手动创建、恢复（替换云端 head，需先停止所有实例）或删除。每次成功同步后自动创建。History 只在 Admin 管理，Desktop 没有 History 界面（[ADR-010](./adr/010-browser-history-admin-only.md)）。

## 代理档案

- 类型「HTTP/SOCKS 代理」（endpoint）：代理服务器、用户名、密码、绕过列表。
- 类型「本地内核节点」（core）：支持 VLESS、VMess、Trojan、Shadowsocks、Hysteria2，协议自动识别。两种输入方式——「分享链接」（`vless://` / `vmess://` / `trojan://` / `ss://` / `hysteria2://`、`hy2://`）或「明文字段（YAML 节点）」（粘贴 mihomo / Clash `proxies` 里的单个节点，只保留白名单字段，原始 YAML 不入库）。传输层支持 tcp / ws / grpc。Desktop 启动时由本地 mihomo 内核转换成本机 HTTP 代理；内核起不来或连不上节点，Browser 启动失败，绝不静默直连（[ADR-021](./adr/021-proxy-core-and-leak-hardening.md)）。
- 带账号口令的 SOCKS5（档案或 Browser 自定义代理）也经本地内核转换，因为 Chromium 不支持 SOCKS5 认证。
- **团队档案**（管理员新建）默认只有管理员可见。用「分配」把档案分配给用户后，该用户才能在自己可管理的 Browser 上绑定它；撤销分配不影响已绑定的 Browser 启动。
- **私有档案**：用户可在 Desktop 自建，列表「归属」列显示「私有 · 用户名」。只有本人和管理员能看到、编辑、绑定，不能分配（要给别人用请另建团队档案）；每人最多 50 个，用户删除时一并删除。
- Desktop 每次启动或测试代理都会读取凭据，并在操作日志记一条（测试带「测试」标签）。

## 实例监控与运维

- **实例监控**：每 10 秒自动刷新客户端心跳；「云端锁」列表可「强制释放」（原持有者之后上传会冲突，需要自己选择保留云端或分叉）。
- **运行指标** / **日志**：看活跃实例、心跳超时、同步失败、备份状态，以及服务端持久化的 warn / error 日志。完整服务端日志在 stdout（自建：`docker compose logs`；Cloudflare：`wrangler tail`），见 [runbooks/logging.md](./runbooks/logging.md)。
- **导出许可**：查看、重置机器绑定或吊销单 Browser 导出包的许可。

## 验证清单

1. 登录 Admin，**系统配置**：`database`、`migrations`、`storage`、`storage_default`、`admin_user`、`jwt_secret` 正常；生产环境 `encryption_key` 也应正常。
2. `storage_upload` 正常：自建为「经本服务器中转」，Cloudflare 生产为预签名直传。
3. **浏览器**：能新建一条 Browser。
4. Desktop 登录并启动 Browser 后，**实例监控**有记录。
