# MB Browser

[English](./README.md) · **简体中文**

**多浏览器实例持久化控制平台：可自建在自己的服务器上，也可跑在 Cloudflare 上。**

每套浏览器环境的完整状态保存在服务端，在本地通过桌面控制面板启动、编排与同步。

## 是什么

- **服务端持久化**：元数据存数据库，Browser 数据与同步对象存对象存储。
  - **自建（推荐）**：`apps/server` Node 服务端，SQLite（默认）或 PostgreSQL + 本机存储目录；可用 Docker 或直接 Node 运行，Windows 也可用。
  - **Cloudflare（次选）**：Worker + **D1** + **R2**。两种形态跑的是 `apps/api` 里同一个 Hono 应用。
- **多用户归属**：Browser 归 owner，可按完整账号分享 / 转交；Admin 维护共享池并分配；普通用户只看自己的 + 分享给我的 + 共享池。
- **双端管理**：
  - **Admin**：Web 管理后台。
  - **Desktop**：Electron 控制面板；浏览器在 **CloakBrowser 独立 OS 窗口**中运行，非内嵌。
- **统一逻辑**：`@mb-browser/core` 封装 API 客户端、同步、生命周期；**CLI** 与 **REST API** 可供脚本或第三方集成。Desktop 直接引用 core，不经过 CLI 子进程。

## 组件

| 组件 | 路径 | 职责 |
|------|------|------|
| 管理后台 | `apps/admin` | 标签、浏览器元数据/配置、归属与共享池、留言收件箱、实例监控、系统就绪检查 |
| 客户端 | `apps/desktop` | Browser 列表、启动/停止、同步、配置、分享 / 转交 / 留言 |
| 独立应用 | `apps/standalone` | 单 Browser 导出后的 Windows 薄壳，无登录、无同步（ADR-022） |
| API | `apps/api` | 与运行时无关的 Hono 应用：鉴权、API、存储凭证；同时是 Cloudflare Worker 入口 |
| 服务端 | `apps/server` | 自建 Node 入口：SQLite 或 PostgreSQL、本机存储，同源托管 Admin 于 `/admin/`（ADR-025） |
| 领域逻辑 | `packages/core` | 单一事实来源（同步、Browser 生命周期、`ApiClient`） |
| CLI | `packages/cli` | 终端 `mb-browser` |
| 共享 | `packages/shared` | 类型与 API 契约 |
| Wrangler kit | `packages/wrangler-kit` | Wrangler 引导（Cloudflare 部署） |

架构见 [ARCHITECTURE.md](./ARCHITECTURE.md)，设计决策见 [docs/adr/](./docs/adr/README.md)。

## 环境要求

- 支持平台（其余平台启动 / 安装时会拒绝）：
  - macOS Apple Silicon
  - Windows x64
  - Ubuntu x64 / arm64
- Node.js ≥ 22.23、pnpm ≥ 9。22.5–22.22 之间的部分 Node 版本绑定不了 `node:sqlite` 的编号占位符，`pnpm check:runtime` 会检查。
- 自建：服务器上有 Docker 或 Node.js 即可；只有 Cloudflare 部署才需要 Cloudflare 账号。本地开发连本机 Node 服务端，自带种子本地存储目标。

## 快速开始

用 Docker 自建（默认 SQLite，加 `--profile postgres` 用 PostgreSQL）：

```bash
cp deploy/.env.example deploy/.env    # 填写密钥
docker compose -f deploy/compose.yaml up -d --build
# Admin：http://<host>:8787/admin/   Desktop 服务器地址：http://<host>:8787
```

不用 Docker 时，`pnpm build:selfhost` 把服务端与 Admin 构建到 `apps/server/dist`，在该目录 `node main.js` 启动。详见 [docs/self-host.md](./docs/self-host.md)。

本地开发：

```bash
pnpm install
pnpm dev:desktop       # 本机 Node 服务端（数据在 apps/server/.data，启动时自动迁移）+ Electron
pnpm build:cli && pnpm cli api test
```

单元测试用 `pnpm test`，按包串行执行，与 CI 一致。详见 [docs/development.md](./docs/development.md)。

## 文档

| 主题 | 文档 |
|------|------|
| 产品定位与路线图 | [docs/product.md](./docs/product.md) |
| 自建部署 | [docs/self-host.md](./docs/self-host.md) |
| Cloudflare 部署与发版 | [docs/deployment.md](./docs/deployment.md) |
| 版本升级（0.2.x → 0.3.0） | [docs/upgrade.md](./docs/upgrade.md) |
| Admin 使用 | [docs/admin-guide.md](./docs/admin-guide.md) |
| Desktop 使用 | [docs/desktop-guide.md](./docs/desktop-guide.md) |
| 本地开发、CI、排错 | [docs/development.md](./docs/development.md) |
| HTTP API | [docs/api.md](./docs/api.md) |
| 全量与增量同步 | [docs/incremental-sync.md](./docs/incremental-sync.md) |
| 安全模型 | [docs/security.md](./docs/security.md) |
| 文档索引 | [docs/README.md](./docs/README.md) |

## 参与贡献

见 [CONTRIBUTING.md](./CONTRIBUTING.md)；安全问题请按 [SECURITY.md](./SECURITY.md) 私下报告。

## 许可证

[MIT](./LICENSE)。

`apps/admin` 基于 [pure-admin-thin](https://github.com/pure-admin/pure-admin-thin)（同为 MIT），原版权声明保留在 [apps/admin/LICENSE](./apps/admin/LICENSE)。
