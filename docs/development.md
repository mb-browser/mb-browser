# 开发指南

> 分层依据见 [ADR-001](./adr/001-core-cli-shell.md)，产品边界见 [product.md](./product.md)，架构见 [ARCHITECTURE.md](../ARCHITECTURE.md)。
> 本文只讲本地开发、测试与 CI。生产部署见 [self-host.md](./self-host.md)（自建）与 [deployment.md](./deployment.md)（Cloudflare）；服务端密钥见 [secrets.md](./secrets.md)。

## 规则

1. **业务逻辑放在 `packages/core`**。勿在 `apps/desktop` 或 `apps/admin` 重复 API、同步、锁或 Browser 生命周期编排。
2. **新自动化先走 CLI**：先在 `@mb-browser/cli` 添加命令，再按需接入 desktop/admin。
3. **壳保持精简**：IPC、Vue UI、Electron 专用适配器（设置存储、`BrowserLauncher`）。
4. **契约**留在 `@mb-browser/shared`（类型、`API_ROUTES`）。
5. **代码标识符**：英文；**注释**：中文，只写类型说不清的 why（隐藏约束、外部协议怪癖）。用户界面文案放在各 shell 的 `locales/`（`zh` / `en`）；文档使用中文。
6. **术语（ADR-011）**：代码、DB、API、CLI、文件名统一 **Browser** / `browser`；不提供 `profile` 兼容别名。
7. **数据库 schema（ADR-012 + ADR-015）**：`0001_schema.sql` 为冻结基线；之后只追加增量 migration，SQLite / D1 与 PostgreSQL 两套目录成对维护，见 `apps/api/migrations/README.md`。自建服务端启动时自动迁移；Cloudflare **生产**用 `pnpm migrate:remote`（禁止常规 wipe）。
8. 修改服务端鉴权或同步行为前，阅读 [ARCHITECTURE.md](../ARCHITECTURE.md) 与 [security.md](./security.md)。
9. **路径与平台**：文件路径统一 `path.join()` / `path.resolve()`，禁止用字符串拼 `\` 或 `/`；需要跨平台稳定的分隔符（对象存储 key、zip/tar、manifest）时先用 `replace(/\\/g, '/')` 规范化。平台相关的东西集中在 `packages/core/src/browser/process-query.ts`（进程查询）与 `apps/desktop/src/main/binary-fallback.ts`（本地浏览器探测），不要散落到业务代码。

## 环境要求

| 项目 | 要求 |
|------|------|
| 操作系统 | Desktop 只支持 macOS（Apple Silicon）、Windows x64、Ubuntu 系列 x64 / arm64；其余平台启动时提示并退出（见 [product.md](./product.md)「支持平台」） |
| Node.js | `>=22.23`（`package.json` 的 `engines`；CI 用 Node 24）。下限原因见下文 `pnpm check:runtime` |
| 包管理器 | **pnpm** ≥ 9（仓库锁定 `pnpm@9.15.0`），不要用 npm / yarn |
| Cloudflare | 本地开发不需要登录；只有 Worker 形态的部署需要 |
| 可选 | CloakBrowser（Desktop 启动 Browser 时自动下载）；代理内核 mihomo（见 [代理内核](#代理内核)） |

```bash
git clone <your-repo-url> mb-browser
cd mb-browser
pnpm install
```

依赖版本用 **pnpm catalog** 统一管理（根目录 `pnpm-workspace.yaml`），子包写 `"依赖名": "catalog:"`，版本只在 catalog 里定义一次。

## 包结构

```text
packages/
  core/           # @mb-browser/core：API 客户端、同步、锁、Browser 生命周期、设置
  cli/            # @mb-browser/cli  →  bin: mb-browser
  shared/         # 类型 + API_ROUTES 契约
  wrangler-kit/   # Cloudflare 引导 / 部署检查脚本
apps/
  api/            # API 本体（Hono）；Cloudflare Worker 入口 + 迁移目录
  server/         # 自建 Node 服务端：复用 apps/api，SQLite / PostgreSQL + 本地目录存储，托管 /admin/
  admin/          # Web 管理端壳（Vue + pure-admin-thin）
  desktop/        # Electron 控制面板壳
  standalone/     # 单 Browser 导出包的运行壳（ADR-022）
docs/
scripts/          # 构建、自检与测试辅助脚本
```

## 本地运行

本地有两种服务端形态，都监听 `http://127.0.0.1:8787`，同一时间只能起一个：

| 命令 | 起什么 | 数据 | 迁移 |
|------|--------|------|------|
| `pnpm dev:desktop` | Node 服务端 + Electron Desktop（**默认开发路径**） | `apps/server/.data`（SQLite + 本地目录存储） | 启动时自动 |
| `pnpm dev:server` | 只起 Node 服务端 | 同上 | 启动时自动 |
| `pnpm dev:api` | Cloudflare Worker（`wrangler dev`，本地 D1 / R2），Desktop E2E 用这个 | `apps/api/.wrangler/state` | 启动前自动 apply 一次；运行中新增 migration 需 `pnpm migrate:local` 后重启 |

- `pnpm dev:desktop` 发现 8787 上已有 mb-browser 服务端（如另开的 `dev:server` 或 `dev:api`）时直接复用，只起 Desktop；端口被别的程序占用会报错退出。`apps/desktop/.env.development` 的 `VITE_API_BASE_URL` 指向非本机地址时只起 Desktop 壳，不起本地服务端。
- 两种形态都以 `ENVIRONMENT=local` 运行（`dev:server` 默认设置，`dev:api` 由 `wrangler dev --var ENVIRONMENT:local` 注入），缺密钥时回退到仓库公开的开发值。因此 local 模式的 Node 服务端只允许监听回环地址（默认 `127.0.0.1`，设成别的地址会拒绝启动）。直接运行 `wrangler dev` 而不带该变量时按生产处理（fail-closed，见 [security.md](./security.md)）。
- 验证服务端：`curl -s http://127.0.0.1:8787/health`。本地常见 `"status": "degraded"`（`CONFIG_ENCRYPTION_KEY` 仍是开发占位值），不影响开发。
- 本地数据重置：Node 形态删 `apps/server/.data`；Worker 形态删 `apps/api/.wrangler/state/v3/d1` 后重新 `pnpm migrate:local`（会清空本地数据）。
- Desktop 各平台的托盘、关窗与打包说明见 [desktop-macos.md](./desktop-macos.md)、[desktop-windows.md](./desktop-windows.md)、[desktop-linux.md](./desktop-linux.md)；Desktop 的使用见 [desktop-guide.md](./desktop-guide.md)。

### Admin

开发时 Node 服务端**不托管** Admin（`/admin/` 只在 `pnpm build:selfhost` 产物或设置了 `MB_ADMIN_DIR` 时提供）。本地用 Vite 开发服：

```bash
pnpm dev:admin    # 先构建 shared / core，再起 Vite
```

- Vite 把 `/login`、`/refresh-token`、`/api/*` 代理到 `http://127.0.0.1:8787`，所以要先起任一服务端。
- 默认地址 `http://localhost:8848/#/login`（hash 路由）；需要时可在被 git 忽略的 `apps/admin/.env.development` 里覆盖 `VITE_PORT` 等变量。登录后进入 **MB Browser → 系统配置**。功能说明见 [admin-guide.md](./admin-guide.md)。

### CLI

见下文 [CLI 调用方式](#cli-调用方式)。连本地服务端：

```bash
pnpm build:cli
pnpm cli settings set apiBaseUrl http://127.0.0.1:8787
API_PASSWORD=IgNDM84KjGxrcWyT pnpm cli login admin
pnpm cli api test
pnpm cli browsers list
```

### 开发凭证

| 用途 | 本地默认值 |
|------|------------|
| Admin / Desktop / CLI 登录 | `admin` / `IgNDM84KjGxrcWyT` |
| `JWT_SECRET` | `dev-jwt-secret-change-me` |
| `CONFIG_ENCRYPTION_KEY` | `dev-config-encryption-key-change-me` |

- 默认 admin 只在 `ENVIRONMENT=local` 且**用户表为空**时创建；设置了 `INITIAL_ADMIN_PASSWORD` 时改用它。已有的本地库保留原口令，要恢复默认值就按上文重置本地数据。E2E / 演练脚本用 `E2E_PASSWORD` 覆盖口令。
- 生产密钥的生成、设置与轮换见 [secrets.md](./secrets.md)。**切勿把生产密钥提交到 Git。**
- 鉴权模型（Admin 用 `audience: admin` 的 JWT，Desktop / CLI 用 `audience: client`；每设备独立会话）见 [ADR-003](./adr/003-admin-user-auth.md)、[ADR-005](./adr/005-jwt-only-auth.md)、[ADR-017](./adr/017-per-device-sessions.md) 与 [api.md](./api.md)。client 请求必须带 `X-MB-Protocol` 头，Desktop / CLI 与服务端要一起升级。

### 代理内核

Desktop 启动绑定了 VLESS 等 core 类代理档案的 Browser 时需要本地 mihomo 内核（约 22MB/平台，不入库）：

```bash
pnpm proxy:core:fetch                                   # 当前平台
node scripts/fetch-proxy-core.mjs --platform darwin --arch arm64
pnpm proxy:core:fetch:all                               # 三端全量
```

版本与 sha256 固定在 `scripts/proxy-core.lock.json`；`MB_PROXY_CORE_BIN` 可覆盖二进制路径（Desktop 的「本机运行环境」会提示跳过了校验）。其他开发用环境变量：

- `MB_PROXY_DNS_SERVERS`（目标域名）与 `MB_PROXY_SERVER_DNS_SERVERS`（节点 hostname）覆盖内核 DoH，逗号分隔，只接受 `https://` / `tls://`。
- `MB_GEO_FALLBACK=off` 关闭内置 geo 查询兜底（默认与 `ipinfo` / `ipwho.is` / `ipapi.co` / `freeipapi` 并发，先到先用）。
- 回归：`apps/desktop/e2e/runtime-diagnostics.spec.ts`（运行环境诊断与代理测试，不需要真实节点）；`pnpm check:cloak-webrtc`（需已安装 CloakBrowser，期望 0 个 ICE 候选）。

## 多语言（i18n）

| 客户端 | 库 | 语言文件 | 持久化 |
|--------|-----|----------|--------|
| Desktop | `vue-i18n` | `apps/desktop/src/renderer/src/locales/{zh,en}.ts` | `settings.locale` in `~/.mb-browser/settings.json` |
| Admin（全 UI） | `vue-i18n` | `apps/admin/src/locales/{shell,mbbrowser}/{zh,en}.ts` | `localStorage['mb-browser-locale']` |
| CLI | — | 保持英文 | — |

- 默认语言：跟随系统（`navigator.language` / `app.getLocale()`），无法识别时回退 `zh`；用户显式切换后持久化。
- Main 进程菜单/对话框：`apps/desktop/src/main/locale.ts`（读同一 `settings.locale`）
- 新增 UI 文案：先加 `en.ts` / `zh.ts` 键，模板中用 `t()`；勿硬编码
- 动态后端文案：服务端保持英文 fallback；客户端按稳定 `messageCode` / `ApiHttpError.code` / HTTP status 映射本地化主文案，原始英文只作为技术详情
- `data-testid` 永不翻译；品牌名、ID、用户数据、日志事件不翻译

## 测试与提交前自检

`ci.yml` 在 push / PR 时会跑这些步骤，提交前也请在本地跑一遍：

- `pnpm check:runtime` — Node 版本与 `node:sqlite` 绑定自检（`pnpm test` 已内置这一步）。下限 `>=22.23` 不是随手写的：更早的 22.x（如 22.14）的 `node:sqlite` 对编号占位符（`?1` / `?2`）绑定有缺陷，API 测试会报 `column index out of range`；22.23 是第一个可用的 22.x
- `pnpm typecheck` — 全包 TS / vue-tsc（依赖 shared、core 的 `dist`，先 `pnpm --filter @mb-browser/shared build && pnpm --filter @mb-browser/core build`）
- `pnpm check:i18n` — Admin/Desktop 的 zh/en key 集合一致、同一键的占位符一致、代码引用的字面量键存在
- `pnpm check:identifiers` — 账户 ID、真实 `workers.dev` / `pages.dev` 子域、密钥、个人家目录路径不得入库（示例 IP 只用文档保留网段）
- `pnpm check:icons` — 所有 `i-<collection>-<name>` 类名在已安装的 `@iconify-json/<collection>` 里存在（`presetIcons({ warn: true })` 只会打一行构建 warning，界面静默丢字形）
- `pnpm check:e2e-selectors` — E2E 里 `getByTestId(...)` / `[data-testid=...]` 引用的钩子仍存在于 renderer；改 `data-testid` 时两边一起改

单元测试只跑 `pnpm test`：串行跑 shared、core、api（SQLite 一遍 + PostgreSQL/PGlite 一遍 `test:pg`）、server、wrangler-kit、cli、admin、desktop 共 8 个包。`pnpm -r test` 会让多个 vitest 进程同时抢 CPU，`vi.waitFor` 的 1s 默认超时（以及未改默认值的包里 vitest 的 5s 单测超时；core 的 `testTimeout` 已是 30s）会先到，产出**假红**；它只是想省时间时的临时手段，不代表仓库有回归。部分容易超时的用例已把等待点显式放宽到 5s / 用例 30s，并行也能过，但判定「通过」仍以 `pnpm test` 的串行结果为准。

Desktop E2E：`pnpm test:e2e:desktop`。它先 `pnpm migrate:local`，8787 上没有服务端时自己起 Worker 形态（`dev:api`），需要真实 CloakBrowser（首次运行会下载）。多节点用例见 [runbooks/e2e-two-node.md](./runbooks/e2e-two-node.md)、[runbooks/e2e-three-node.md](./runbooks/e2e-three-node.md)、[runbooks/e2e-native-matrix.md](./runbooks/e2e-native-matrix.md)。

### 验证清单

```bash
pnpm typecheck
pnpm test
pnpm build:cli && pnpm cli api test          # 需先登录，见上文 CLI
curl -s http://127.0.0.1:8787/health

# 构建
pnpm build:server
pnpm --filter @mb-browser/api build
pnpm --filter @mb-browser/admin build
pnpm --filter @mb-browser/desktop build
```

预签名直传（`direct`）只能在 Worker 形态（`pnpm dev:api`）下测试：Admin → 对象存储新增一个「预签名直传」目标并设为默认，然后

```bash
API_BASE_URL=http://127.0.0.1:8787 API_PASSWORD=IgNDM84KjGxrcWyT pnpm test:r2
```

默认目标为「经服务器中转」时输出 `SKIP`（正常），直传时输出 `PASS`。Node 服务端的本地目录存储不支持直传（保存会返回 `storage_direct_unsupported`）。

## 典型工作流

```bash
# 终端 1：Node 服务端 + Desktop（改 shared / core 后重启它即可重新构建）
pnpm dev:desktop

# 终端 2：需要 Admin 时
pnpm dev:admin
```

- 改 `packages/shared` 或 `packages/core`：`dev:desktop` / `dev:admin` 启动时会先构建；运行中改了要重新构建（`pnpm --filter @mb-browser/shared build`、`pnpm --filter @mb-browser/core build`）再重启对应进程。
- 改 API migration：Node 形态重启 `dev:server` / `dev:desktop` 即自动应用；Worker 形态 `pnpm migrate:local` 后重启 `dev:api`。

## CI 与发版

- `.github/workflows/ci.yml`：push 到 `main` / `master` 与 PR 时在 Ubuntu / macOS / Windows 三平台跑：`check:runtime` → 构建 shared、core → `typecheck` → `check:i18n` / `check:identifiers` / `check:icons` / `check:e2e-selectors` → `pnpm test` → 构建 CLI / API / Admin / Desktop。推送到 `main` / `master`（或手动触发）时另跑三平台 Desktop 打包。
- `.github/workflows/e2e.yml`：Desktop E2E，仅手动触发。
- `.github/workflows/release.yml`：推版本 tag 触发，只发布 Desktop 安装包到 GitHub Release；不发布服务端镜像（自建从源码构建，见 [self-host.md](./self-host.md)）。
- 没有自动部署。发版流程见 [deployment.md](./deployment.md)。

## 常用命令速查

| 命令 | 说明 |
|------|------|
| `pnpm install` | 安装依赖 |
| `pnpm dev:desktop` | Node 服务端 + Electron Desktop |
| `pnpm dev:server` | 只起 Node 服务端（:8787） |
| `pnpm dev:api` | 只起 Worker（:8787，wrangler） |
| `pnpm dev:admin` | Admin Vite 开发服 |
| `pnpm migrate:local` | 应用 Worker 形态的本地 D1 迁移 |
| `pnpm build:cli` / `pnpm cli <cmd>` | 构建 / 运行 CLI |
| `pnpm build:server` | 构建 Node 服务端 |
| `pnpm build:selfhost` | 自建服务端 + Admin 单目录产物 |
| `pnpm build:desktop` | 编译 Desktop（`out/`） |
| `pnpm run pack:mac` / `pack:win` / `pack:linux` | Desktop 安装包（见各平台文档） |
| `pnpm proxy:core:fetch` | 下载当前平台代理内核 |
| `pnpm typecheck` | 全包类型检查 |
| `pnpm test` | 8 个包的单元测试 |
| `pnpm test:e2e:desktop` | Desktop Playwright E2E |
| `pnpm test:r2` | 预签名直传冒烟 |

CLI 常用子命令：

```bash
pnpm cli settings show
pnpm cli browsers list
pnpm cli browsers config get <browserId>
pnpm cli browsers config set <browserId> --json '{"geoMode":"manual","timezone":"America/New_York"}'
pnpm cli browsers config audit <browserId>
pnpm cli browsers metadata get <browserId>
pnpm cli browsers metadata set <browserId> --json '{"notes":"team A","tagIds":["<tag-id>"]}'
pnpm cli browsers metadata audit <browserId>
pnpm cli browser-tags list
pnpm cli api test
```

## 故障排查

### 8787 端口被占用 / 服务端起不来

- `dev:desktop` 报 `occupied by another app`：别的程序占了 8787，停掉它；`dev:server` 与 `dev:api` 也不能同时运行。
- Node 形态报 `may only listen on a loopback address`：local 模式设了非回环的 `MB_HOST`，去掉即可。
- Worker 形态报表不存在：`pnpm migrate:local` 后重启 `dev:api`。

### Admin 登录 401 / 网络错误

1. 确认 8787 上有服务端在运行（Admin 的 Vite 代理目标固定为 `127.0.0.1:8787`）。
2. 口令不对：本地库保留了旧 admin 口令，按上文重置本地数据。

### CLI `api test` 报 Unauthorized

先登录：`API_PASSWORD=<password> pnpm cli login <username>`（管理操作加 `--admin`）。

### Desktop Electron `ENOENT` / 无法启动

macOS 上 `electron` 的 `install.js` 有时只解压出 `LICENSES.chromium.html`。恢复步骤：

```bash
ELECTRON_PKG="$(node -e "console.log(require('path').dirname(require.resolve('electron/package.json',{paths:['apps/desktop']})))")"
ZIP="$(ls -t ~/Library/Caches/electron/*/electron-v*-darwin-$(uname -m).zip | head -1)"
rm -rf "$ELECTRON_PKG/dist" && mkdir -p "$ELECTRON_PKG/dist"
unzip -q "$ZIP" -d "$ELECTRON_PKG/dist"
printf '%s' 'Electron.app/Contents/MacOS/Electron' > "$ELECTRON_PKG/path.txt"
```

`path.txt` **不要**有尾部换行。如需镜像可设置 `ELECTRON_MIRROR` 后重新 `pnpm install`。

### `pnpm test:r2` 一直 SKIP

默认存储目标是「经服务器中转」。直传只能在 Worker 形态下测，见上文 [验证清单](#验证清单)。

### `/health` 返回 `degraded`

公开的 `/health` 只给总体状态与 `database` / `storage` / `migrations` 三项连通性。明细用管理员登录 Admin → 系统配置查看（或带 admin JWT 请求 `GET /api/setup/status`），各检查项含义见 [admin-guide.md](./admin-guide.md#系统配置setup)。

## 代码评审清单

- [ ] 是否在 `core` 之外新增了子进程或 fetch 逻辑？
- [ ] 是否记录或提交了密钥/令牌？
- [ ] desktop/admin 是否重新实现了同步或锁流程？
- [ ] 行为变更是否更新了文档/ADR？

## Desktop（macOS）

控制面板退出、菜单栏托盘、窗口关闭确认与 Browser 会话恢复见 **[desktop-macos.md](./desktop-macos.md)**。

**macOS 安装包：** `pnpm run pack:mac` → `apps/desktop/release/*.dmg`（配置见 `apps/desktop/electron-builder.yml`）。

**Renderer 边界：** `apps/desktop/src/renderer` **不得** import `@mb-browser/core`（会打入 Node API，生产包白屏/`promisify is not a function`）。类型与纯函数用 `@mb-browser/shared`（如 `AppLocale`、`resolveLocale`）；业务经 IPC → main → core。

## 增量 Browser 同步（ADR-006）

- 设计：[incremental-sync.md](./incremental-sync.md)、[adr/006-incremental-browser-sync.md](./adr/006-incremental-browser-sync.md)
- History 管理仅 Admin：[adr/010-browser-history-admin-only.md](./adr/010-browser-history-admin-only.md)（Admin History 对话框；Desktop 无 History UI）
- 浏览器分组：[adr/009-browser-groups.md](./adr/009-browser-groups.md)
- 策略代码：`packages/core/src/sync/sync-policy.ts`

## CLI 调用方式

CLI 包名是 `mb-browser`（`packages/cli`），但**默认不会安装到系统 PATH**。在 monorepo **根目录**使用：

```bash
pnpm build:cli          # 首次或 core/cli 变更后
pnpm cli help           # 等价于 node packages/cli/dist/bin.js help
pnpm cli settings show
API_PASSWORD=IgNDM84KjGxrcWyT pnpm cli login admin
```

| 方式 | 命令 | 适用 |
|------|------|------|
| **推荐（开发/运维）** | `pnpm cli <子命令>` | 在仓库根目录，无需全局安装 |
| **可选（全局）** | `mb-browser <子命令>` | 在 `packages/cli` 执行 `pnpm link --global` 后 |
| **Desktop** | 设置抽屉 | 与 CLI 共用 `~/.mb-browser/settings.json` 的非会话设置（`apiBaseUrl` 除外：Desktop 用构建期地址或用户选择的自建服务器 `serverUrl`）；登录会话各自独立（CLI 在 `cli-session.json`），不必单独装 CLI |

配置文件：`~/.mb-browser/settings.json`（CLI 的 `apiBaseUrl`、Desktop 的 JWT、`locale` 等；Desktop 不读也不写其中的 `apiBaseUrl`，`settings set apiBaseUrl` 换地址时会清掉 CLI 会话，需重新 `login`）；CLI 的登录会话（access / refresh token、用户名、audience）在 `~/.mb-browser/cli-session.json`（`0600`），不与 Desktop 共用，避免两个进程轮换同一个 refresh token 互踢，也避免 `login --admin` 的会话被 Desktop 使用（旧版本 CLI 写在 settings.json 里的 token 不再读取，升级后需重新 `pnpm cli login`）。access token 过期前自动 refresh；`pnpm cli logout` 撤销服务端会话并清本地会话；`settings show` / `settings set` 的输出都不含 token。

该文件的读写规则：

- 原子写入：先写临时文件，fsync 后再 rename。
- 权限：文件 `0600`，目录 `0700`；发现权限过宽会自动收紧（Windows 跳过）。
- 损坏处理：JSON 损坏的文件改名为 `settings.json.corrupt-<时间>` 保留，记 `settings.corrupt` 日志，然后回落默认值。需要重新登录，`machineId` 从同目录的 `machine-id` 文件恢复，设备身份不变。
- 并发写入：Desktop 与 CLI 写同一个文件时，每次写之前重新读盘再合并。

若直接运行 `mb-browser` 出现 `command not found`，改用 `pnpm cli`。

## 下一步阅读

| 目标 | 文档 |
|------|------|
| 架构分层与数据模型 | [ARCHITECTURE.md](../ARCHITECTURE.md) |
| API 路由 | [api.md](./api.md) |
| 架构决策记录 | [adr/README.md](./adr/README.md) |
| 自建部署 / Cloudflare 部署 | [self-host.md](./self-host.md) / [deployment.md](./deployment.md) |
