# MB Browser

[English](./README.md) · **简体中文**

**基于 Cloudflare 云端服务的多浏览器实例持久化控制平台**

在云端保存每套浏览器环境的完整状态，在本地通过控制面板启动、编排与同步。

| 文档 | 用途 |
|------|------|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | **现行架构地图** |
| [product.md](./docs/product.md) | **产品定位**、能力清单、路线图 |
| [setup-guide.md](./docs/setup-guide.md) | 本地开发、部署、排错 |
| [docs/](./docs/README.md) | 开发规范与完整文档索引 |

## 是什么

- **云端持久化**：Worker 后端 + **D1**（元数据）+ **R2**（Browser 大文件与同步对象）
- **多用户归属**：Browser 可归 owner、按完整账号分享 / 转交；Admin 维护共享池并分配；普通用户只看自己的 + 分享给我的 + 共享池
- **双端管理**：**Admin**（Web 管理后台）+ **Desktop**（Electron 控制面板；浏览器在 **CloakBrowser 独立 OS 窗口**中运行，非内嵌）
- **统一逻辑**：`@mb-browser/core` 封装 API、同步、生命周期；**CLI** 与 **REST** 可外放供脚本或第三方集成（Desktop 直接引用 core，不经过 CLI 子进程）

## 系统一览

| 组件 | 路径 | 职责 |
|------|------|------|
| 管理后台 | `apps/admin` | 标签、浏览器元数据/配置、归属与共享池、留言收件箱、实例监控、系统就绪检查 |
| 客户端 | `apps/desktop` | Browser 列表、启动/停止、同步、配置、分享 / 转交 / 留言 |
| 独立应用 | `apps/standalone` | 单 Browser 导出后的 Windows 薄壳（ADR-022；无登录/无同步） |
| 后端 | `apps/api` | Hono Worker：鉴权、API、预签名 URL |
| 领域逻辑 | `packages/core` | 单一事实来源（同步、Browser 生命周期、ApiClient） |
| CLI | `packages/cli` | 终端 `mb-browser` |

架构细节：[ARCHITECTURE.md](./ARCHITECTURE.md)。设计决策（ADR）：[docs/adr/](./docs/adr/README.md)。

## 仓库结构

```text
mb-browser/
├── apps/
│   ├── desktop/      # Electron 壳（Vue + UnoCSS + Pinia）
│   ├── standalone/   # 导出包 Windows 薄壳（ADR-022）
│   ├── api/          # Cloudflare Worker（D1 + R2）
│   └── admin/        # Web 管理端（pure-admin-thin）
└── packages/
    ├── core/         # 领域逻辑
    ├── cli/          # mb-browser CLI
    ├── shared/       # 类型与 API 契约
    └── wrangler-kit/ # Wrangler 引导
```

## 环境要求

- 支持平台（仅此四种，其余启动/安装时检测 → 提示 → 强制退出）：macOS **Apple Silicon（M 系列）**、Windows **x64**、**Ubuntu 系列 x64 / arm64**（详见 [docs/product.md](./docs/product.md)「支持平台」）
- Node.js ≥ 22.23 · pnpm ≥ 9（下限来自 `node:sqlite`：22.5–22.22 之间的部分版本绑定不了编号占位符 `?1`/`?2`，会让 API 测试报 `column index out of range`；`pnpm check:runtime` 会先替你判一次）
- Cloudflare 账号（部署时需要；本地开发不需要 Cloudflare 账号，但应用本身仍要登录——用本地种子账号，见 [docs/security.md](./docs/security.md)）

## 快速开始

```bash
pnpm install
pnpm migrate:local

pnpm dev:desktop       # Electron + 本地 API 一并启动
pnpm build:cli && pnpm cli api test

pnpm cf:bootstrap      # 首次部署：创建 D1/R2
```

## 常用脚本

| 脚本 | 说明 |
|------|------|
| `pnpm dev:desktop` | Desktop 开发（含本地 API） |
| `pnpm dev:api` | 仅 Worker 本地开发 |
| `pnpm dev:admin` | Admin 开发 |
| `pnpm migrate:local` / `migrate:remote` | D1 迁移 |
| `pnpm deploy:api` | 构建 Admin 并部署 Worker（Admin 随 Worker 发布在 `https://<your-worker>.workers.dev/admin/`） |
| `pnpm build:admin` | 构建同源挂载在 `/admin/` 的 Admin（自建与 Cloudflare 共用） |
| `pnpm cf:put-secrets` | 上传 Worker 生产密钥 |
| `pnpm build:desktop` · `pnpm run pack:mac` | 构建 Desktop；`pack:mac` 产出 macOS `.dmg`/`.zip`（见 [desktop-macos.md](./docs/desktop-macos.md)） |
| `pnpm run pack:win` | Windows NSIS 安装包（见 [desktop-windows.md](./docs/desktop-windows.md)） |
| `pnpm --filter @mb-browser/standalone pack:win` | 构建导出包 Windows 壳（需 `MB_PACKAGE_LICENSE_PUBLIC_KEY` 与 `MB_PACKAGE_LICENSE_SERVER_ORIGIN`） |
| `node scripts/assemble-standalone-win.mjs ...` | 把加密包 + 壳 + 运行时组装成单应用（见 [runbook](./docs/runbooks/standalone-package.md)） |
| `pnpm build:cli` · `pnpm cli` | 构建并运行 CLI |
| `pnpm test` · `pnpm test:e2e:desktop` | 单元测试 · Desktop E2E（本机） |
| `pnpm test:e2e:matrix` | 三端原生 E2E（任意平台执行，见 [runbook](./docs/runbooks/e2e-native-matrix.md)） |
| `pnpm test:e2e:three-node` | 三端联动接管（Windows + Ubuntu + macOS，见 [runbook](./docs/runbooks/e2e-three-node.md)） |
| `pnpm test:e2e:three-contention` | 三端并发争抢（B/C 同时请求，一个赢、另一个 expired） |
| `pnpm test:e2e:three-conflict` | 三端同步冲突三选（保留云端/本机/分叉） |
| `pnpm typecheck` | 全包 TypeScript 检查 |

> 跑单元测试请用 `pnpm test`（7 个包**串行**，与 CI/提交前一致）。不要用 `pnpm -r test`：那是七包并行，CPU 被占满时 `vi.waitFor` 的 1s 默认超时（以及未改默认值的包里 vitest 的 5s 单测超时；core 已设 30s）会先到，出来的是**假红**（相关用例已显式放宽超时，但并行仍不是受支持的跑法）。

CLI：在仓库根目录用 `pnpm build:cli && pnpm cli <cmd>`（默认**未**装到 PATH；可选 `packages/cli` 下 `pnpm link --global`）。`apiBaseUrl` 等设置与 Desktop 共用 `~/.mb-browser/settings.json`；登录会话单独存在 `~/.mb-browser/cli-session.json`，自动 refresh，`pnpm cli logout` 撤销会话。详见 [development.md §CLI](./docs/development.md#cli-调用方式)。

## 进一步了解

| 主题 | 文档 |
|------|------|
| **产品定位与路线图** | [product.md](./docs/product.md) |
| 分层与数据模型 | [ARCHITECTURE.md](./ARCHITECTURE.md) |
| 全量 + 增量同步 | [incremental-sync.md](./docs/incremental-sync.md) |
| 浏览器配置（代理、geo） | [adr/007](./docs/adr/007-browser-config.md) |
| 代理档案（VLESS 本地内核） | [adr/021](./docs/adr/021-proxy-core-and-leak-hardening.md) |
| 标签、备注、元数据 | [adr/008](./docs/adr/008-browser-metadata-single-r2.md) |
| History（仅 Admin） | [adr/010](./docs/adr/010-browser-history-admin-only.md) |
| 浏览器分组 | [adr/009](./docs/adr/009-browser-groups.md) |
| 归属、分享与共享池 | [adr/018](./docs/adr/018-browser-ownership-and-shared-pool.md) |
| HTTP API | [api.md](./docs/api.md) |
| 导出包许可 / Windows 单应用 | [ADR-022](./docs/adr/022-portable-package-license.md) · [runbook](./docs/runbooks/standalone-package.md) |

## 参与贡献

见 [CONTRIBUTING.md](./CONTRIBUTING.md)；安全问题请按 [SECURITY.md](./SECURITY.md) 私下报告。

## 许可证

[MIT](./LICENSE)。`apps/admin` 基于 [pure-admin-thin](https://github.com/pure-admin/pure-admin-thin)（MIT，原版权声明见 [apps/admin/LICENSE](./apps/admin/LICENSE)）。
