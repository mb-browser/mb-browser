# MB Browser — Admin（pure-admin-thin）

本应用基于 [pure-admin-thin](https://github.com/pure-admin/pure-admin-thin)（MIT，原版权声明见本目录 [LICENSE](./LICENSE)），并与 MB Browser Worker 集成。

## 登录（Worker 用户鉴权）

| 字段 | 开发默认值 |
|------|------------|
| URL | `http://localhost:8848/#/login` |
| 用户名 | `admin` |
| 密码 | `IgNDM84KjGxrcWyT` |

登录调用 `POST /login`（代理到 Worker `http://127.0.0.1:8787`）。JWT 由 pure-admin 会话存储（cookies + localStorage）。

### GitHub 登录（可选，ADR-023）

Worker 配了 `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` 时，登录页在口令表单下方显示 **使用 GitHub 登录**（页面打开时调用 `GET /api/auth/oauth/providers`，未启用或失败就不显示）。

- **只有管理员能进 Admin。** GitHub 首次登录建出的是待审批的普通账号，会看到「已提交试用申请，等待管理员审核」；放行后仍是 `user` 角色，只能用 Desktop。管理员要用 GitHub 登录 Admin，需先用口令登录，在右上角用户菜单 → **登录方式** 里绑定 GitHub。
- **流程**：生成 `state` 与 PKCE verifier 存进 `sessionStorage`，整页跳到 `<API>/api/auth/oauth/github/start?client=admin&redirect_uri=<Admin 根地址>&…`（同源，相对路径 `/api/...`）。API 回跳 `<Admin 根地址>?code=…&state=…`（Admin 根地址即 `<服务器>/admin/`），`src/oauth-callback-capture.ts` 在路由创建前收走参数、清掉地址栏，再转到 `#/login`（登录）或 `#/mbbrowser/account`（绑定）核对 `state` 后换会话 / 完成绑定。
- **为什么 redirect_uri 是站点根地址**：API 拒绝带 `#fragment` 的地址，hash 路由的页面路径都在 `#` 之后；`/admin/` 一定直接返回 `index.html`（自建服务端与 Worker 静态资源都如此），不依赖 SPA 回退。
- **部署要求**：服务端变量 `ADMIN_ORIGIN` 必须等于浏览器访问 Admin 时的来源，也就是服务器本身的公开地址（如 `https://mb.example.com`，多个用逗号分隔），否则 start 返回 `oauth_invalid_redirect`。GitHub OAuth App 的回调地址填 `<服务器>/api/auth/oauth/github/callback`。本地开发（`ENVIRONMENT=local`）自动允许 `http://localhost:*`。详见 [secrets.md](../../docs/secrets.md#github_client_id--github_client_secret可选adr-023)。

### 构建变量：只保留 GitHub 登录 / 下载客户端

两个变量都在构建时读取（`pnpm build:admin`，以及调用它的 `pnpm build:selfhost` / `pnpm deploy:api`，会透传当前 shell 的环境变量），不设置时行为与以前相同：

| 变量 | 作用 |
|------|------|
| `VITE_PASSWORD_LOGIN` | `false` / `0` / `off` / `no` 时登录页隐藏账号密码表单，只显示 **使用 GitHub 登录**；拿不到登录方式时显示重试。只是界面开关，Worker 的密码登录接口不受影响 |
| `VITE_RELEASES_REPO` | `owner/name`。设置后登录页显示 **下载桌面客户端**：按访客系统高亮对应平台，链接到该仓库最新 Release 的固定文件名（与 `.github/workflows/release.yml` 一致，见 `src/utils/client-download.ts`） |

```bash
VITE_PASSWORD_LOGIN=false VITE_RELEASES_REPO=<owner>/<repo> \
  pnpm deploy:api    # 自建用 pnpm build:selfhost
```

关闭密码表单前，管理员必须先在 **登录方式** 里绑定 GitHub，否则进不了后台。要彻底禁止某个账号用密码登录，还需在服务端把它的口令设为不可用（见 [deployment.md](../../docs/deployment.md#只开放-github-登录的托管环境)）。

### 试用账号审批

- **Users** 页：状态筛选含 **待审批**；待审批行有 **放行**（默认勾选「开始试用期」，取消则直接转正式账号）和 **拒绝**（转为禁用）。列表显示试用到期时间与绑定的 GitHub 账号；**试用期** 对话框可延长 N 天、指定到期时间或转为正式账号。
- **Setup** 页的 **试用账号** 区块读写 `GET/PUT /api/admin/settings/trial`：Browser 上限、存储上限（MiB）、试用天数、是否允许导出运行包 / 设置代理、待审批上限、GitHub 账号最少注册天数。

ADR-023 的这些接口 core 的 `ApiClient` 还没有封装，Admin 直接用 `src/api/oauth.ts`、`src/api/admin-users.ts` 调用（axios，自动带 JWT）。

## 前置条件

```bash
# 终端 1 — API
pnpm dev:api

# 终端 2 — Admin
pnpm --filter @mb-browser/shared build
pnpm --filter @mb-browser/core build
pnpm dev:admin
```

首次应用 D1 迁移：

```bash
cd apps/api && pnpm exec wrangler d1 migrations apply mb-browser-db --local
```

## MB Browser 菜单

登录后，在侧边栏打开 **MB Browser → Setup / Browsers / Browser Groups / Browser Tags / Geo Templates / Instances / Cloudflare**（路由位于 `src/router/modules/mbbrowser.ts`）。账号与登录方式页 `/mbbrowser/account` 不在侧栏，从右上角用户菜单进入。

生产环境直连上传前，请在 **Cloudflare** 下配置主 Cloudflare R2 账号。本地开发自带 `Local Dev (Worker proxy)` 默认账号。

业务 API 通过 `src/utils/mb-api.ts` 使用登录会话中的 JWT。

## 生产部署

Admin 不单独部署，挂在 API 同源的 `/admin/` 下（`pnpm build:admin` 产出 `dist-mounted/admin/`）：

- 自建：`pnpm build:selfhost` 把它打进服务端产物，Docker 镜像同此。
- Cloudflare：`pnpm deploy:api` 先构建它，再作为 Worker 静态资源一起发布。

详见 [deployment.md](../../docs/deployment.md)。

## CLI / Desktop

业务 API 通过 `src/utils/mb-api.ts` 使用登录 JWT。CLI：`mb-browser login <user>`。
