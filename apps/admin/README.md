# MB Browser — Admin（pure-admin-thin）

本应用基于 [pure-admin-thin](https://github.com/pure-admin/pure-admin-thin)（MIT，原版权声明见本目录 [LICENSE](./LICENSE)），并与 MB Browser Worker 集成。

## 登录（Worker 用户鉴权）

| 字段 | 开发默认值 |
|------|------------|
| URL | `http://localhost:8848/#/login` |
| 用户名 | `admin` |
| 密码 | `IgNDM84KjGxrcWyT` |

登录调用 `POST /login`（代理到 Worker `http://127.0.0.1:8787`）。JWT 由 pure-admin 会话存储（cookies + localStorage）。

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

登录后，在侧边栏打开 **MB Browser → Setup / Browsers / Browser Groups / Browser Tags / Geo Templates / Instances / Cloudflare**（路由位于 `src/router/modules/mbbrowser.ts`）。

生产环境直连上传前，请在 **Cloudflare** 下配置主 Cloudflare R2 账号。本地开发自带 `Local Dev (Worker proxy)` 默认账号。

业务 API 通过 `src/utils/mb-api.ts` 使用登录会话中的 JWT。

## 生产部署

```bash
pnpm deploy:admin "https://<your-worker>.workers.dev" "<your-pages-project>"
```

构建时注入 `VITE_API_BASE_URL` 并发布到 Cloudflare Pages。详见 [deployment.md](../../docs/deployment.md)。

## CLI / Desktop

业务 API 通过 `src/utils/mb-api.ts` 使用登录 JWT。CLI：`mb-browser login <user>`。
