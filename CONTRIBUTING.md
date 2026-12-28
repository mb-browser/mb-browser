# 参与贡献

欢迎提交 issue 和 pull request。动手前请先读 [ARCHITECTURE.md](./ARCHITECTURE.md)，了解分层和边界。

## 开发环境

- Node.js ≥ 22.23，pnpm ≥ 9。本仓只用 **pnpm**，不要用 npm 或 yarn。
- 安装依赖并启动：

  ```bash
  pnpm install
  pnpm dev:desktop        # 同时启动本机 Node 服务端（数据在 apps/server/.data，启动时自动迁移）和 Desktop
  ```

  只有用 `pnpm dev:api` 跑 Cloudflare Worker 形态（Desktop E2E 用它）时才需要先 `pnpm migrate:local`。更多说明见 [docs/development.md](./docs/development.md)。

## 分层约定

- 业务逻辑只写在 `packages/core`，包括 API 客户端、同步、锁、Browser 生命周期和设置。
- `packages/cli`、`apps/desktop`、`apps/admin` 只做入口，不复制 core 的逻辑。
- `apps/desktop/src/renderer` 不 import `@mb-browser/core`。业务走 IPC → main → core；纯类型和纯函数用 `@mb-browser/shared`。
- `apps/api` 只依赖 `@mb-browser/shared`。新增 API 时先补类型和 `API_ROUTES`。
- 数据库迁移只追加，不改写：已发布的迁移文件不再修改，需要变更就新增一个编号更大的文件；SQLite（`apps/api/migrations/`）与 PostgreSQL（`apps/api/migrations-pg/`）成对新增同名文件。

## 代码风格

- 标识符用英文。注释用中文，只写类型表达不清的 why。
- 用户可见的文案放在各 shell 的 `locales/`（`zh` / `en`）。`data-testid` 不翻译。
- 架构、边界或数据模型有变化时，在同一个 PR 里更新 [ARCHITECTURE.md](./ARCHITECTURE.md)。
- 行为、契约或配置格式有变化时，更新 `docs/` 下对应的文档。
- 重大设计决策写成 ADR，放在 [docs/adr/](./docs/adr/README.md)。

## 提交 PR 前

```bash
pnpm typecheck
pnpm test               # 八个包串行（api 跑 SQLite + PGlite 两遍），和 CI 一致
pnpm check:i18n
pnpm check:identifiers
pnpm check:e2e-selectors
```

- 改了 Desktop 的交互，请在本机跑相关的 `pnpm test:e2e:desktop` 用例。
- 只改文档的 PR 不需要跑测试。
- 一个 PR 只做一件事。提交说明写清楚改了什么、为什么改。

## 不要提交

token、私钥、密码、Cloudflare account ID、D1 database ID 等凭据和账户标识都不要提交。

`apps/api/wrangler.jsonc` 已被 git 忽略，仓库只跟踪带占位符的 `wrangler.jsonc.example`。
