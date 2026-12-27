# 开发规范

> 分层依据见 [ADR-001](./adr/001-core-cli-shell.md)，产品边界见 [product.md](./product.md)。

## 规则

1. **业务逻辑放在 `packages/core`**。勿在 `apps/desktop` 或 `apps/admin` 重复 API、同步、锁或 Browser 生命周期编排。
2. **新自动化先走 CLI**：先在 `@mb-browser/cli` 添加命令，再按需接入 desktop/admin。
3. **壳保持精简**：IPC、Vue UI、Electron 专用适配器（设置存储、`BrowserLauncher`）。
4. **契约**留在 `@mb-browser/shared`（类型、`API_ROUTES`）。
5. **代码标识符**：英文；**注释**：中文，只写类型说不清的 why（隐藏约束、外部协议怪癖）。用户界面文案放在各 shell 的 `locales/`（`zh` / `en`）；文档使用中文。
6. **术语（ADR-011）**：代码、DB、API、CLI、文件名统一 **Browser** / `browser`；不提供 `profile` 兼容别名。
7. **D1 schema（ADR-012 + ADR-015）**：`0001_schema.sql` 为冻结基线；之后只追加增量 migration。**生产**用 `wrangler d1 migrations apply --remote`（禁止常规 wipe）。**本地**可删 `.wrangler/state/v3/d1` 后全量重放，见 `apps/api/migrations/README.md`。
8. 修改 Worker 鉴权或同步行为前，阅读 [ARCHITECTURE.md](../ARCHITECTURE.md) 与 [security.md](./security.md)。
9. **路径与平台**：文件路径统一 `path.join()` / `path.resolve()`，禁止用字符串拼 `\` 或 `/`；需要跨平台稳定的分隔符（R2 key、zip/tar、manifest）时先用 `replace(/\\/g, '/')` 规范化。平台相关的东西集中在 `packages/core/src/browser/process-query.ts`（进程查询）与 `apps/desktop/src/main/binary-fallback.ts`（本地浏览器探测），不要散落到业务代码。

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


## 提交前自检

`ci.yml` 在 push / PR 时会跑这些步骤，提交前也请在本地跑一遍：

- `pnpm check:runtime` — Node 版本与 `node:sqlite` 绑定自检（`pnpm test` 已内置这一步）。下限 `>=22.23` 不是随手写的：更早的 22.x（如 22.14）的 `node:sqlite` 对编号占位符（`?1` / `?2`）绑定有缺陷，API 测试会报 `column index out of range`；22.23 是第一个可用的 22.x
- `pnpm check:i18n` — Admin/Desktop 的 zh/en key 集合一致、同一键的占位符一致、代码引用的字面量键存在
- `pnpm check:identifiers` — 账户 ID、真实 `workers.dev` / `pages.dev` 子域、密钥、个人家目录路径不得入库
- `pnpm check:icons` — 所有 `i-<collection>-<name>` 类名在已安装的 `@iconify-json/<collection>` 里存在（`presetIcons({ warn: true })` 只会打一行构建 warning，界面静默丢字形）
- `pnpm check:e2e-selectors` — E2E 里 `getByTestId(...)` / `[data-testid=...]` 引用的钩子仍存在于 renderer；改 `data-testid` 时两边一起改

单元测试只跑 `pnpm test`（7 个包串行：shared、core、api、wrangler-kit、cli、admin、desktop）。`pnpm -r test` 会让 7 个 vitest 进程同时抢 CPU，`vi.waitFor` 的 1s 默认超时（以及未改默认值的包里 vitest 的 5s 单测超时；core 的 `testTimeout` 已是 30s）会先到，产出**假红**；它只是想省时间时的临时手段，不代表仓库有回归。部分容易超时的用例已把等待点显式放宽到 5s / 用例 30s，并行也能过，但判定「通过」仍以 `pnpm test` 的串行结果为准。

## 包结构

```text
packages/
  core/           # @mb-browser/core
  cli/            # @mb-browser/cli  →  bin: mb-browser
  shared/         # 类型 + API 路由
  wrangler-kit/   # CF 引导辅助
apps/
  api/            # Worker
  desktop/        # Electron 壳
  admin/          # Web 管理端壳
docs/
```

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
- History 管理仅 Admin：[adr/010-browser-history-admin-only.md](./adr/010-browser-history-admin-only.md)（**已完成** — Admin History 对话框；Desktop 无 History UI）
- 浏览器分组：[adr/009-browser-groups.md](./adr/009-browser-groups.md)（**已完成**）
- 策略代码：`packages/core/src/sync/sync-policy.ts`
- API 变更后：`pnpm migrate:local`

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
| **Desktop** | Settings 界面 | 与 CLI 共用 `~/.mb-browser/settings.json` 的非会话设置（`apiBaseUrl` 除外：Desktop 用构建期地址或用户选择的自建服务器 `serverUrl`）；登录会话各自独立（CLI 在 `cli-session.json`），不必单独装 CLI |

配置文件：`~/.mb-browser/settings.json`（CLI 的 `apiBaseUrl`、Desktop 的 JWT、`locale` 等；Desktop 不读也不写其中的 `apiBaseUrl`，`settings set apiBaseUrl` 换地址时会清掉 CLI 会话，需重新 `login`）；CLI 的登录会话在 `~/.mb-browser/cli-session.json`（旧版本 CLI 写在 settings.json 里的 token 不再读取，升级后需重新 `pnpm cli login`）。

该文件的读写规则：

- 原子写入：先写临时文件，fsync 后再 rename。
- 权限：文件 `0600`，目录 `0700`；发现权限过宽会自动收紧（Windows 跳过）。
- 损坏处理：JSON 损坏的文件改名为 `settings.json.corrupt-<时间>` 保留，记 `settings.corrupt` 日志，然后回落默认值。需要重新登录，`machineId` 从同目录的 `machine-id` 文件恢复，设备身份不变。
- 并发写入：Desktop 与 CLI 写同一个文件时，每次写之前重新读盘再合并。  
若直接运行 `mb-browser` 出现 `command not found`，改用 `pnpm cli` 或在 Settings 里配置 Desktop。

## 本地命令

> 本地 API 由 `pnpm dev:api`（`wrangler dev --var ENVIRONMENT:local`）启动，缺 `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` 时回退开发默认值、空库种子 `admin` / `IgNDM84KjGxrcWyT`。直接运行 `wrangler dev` 而不带该变量时按生产处理（fail-closed，见 [security.md](./security.md)）；也可在 `apps/api/.dev.vars` 写 `ENVIRONMENT=local`（见 `.dev.vars.example`）。

```bash
pnpm install
pnpm dev:api
pnpm dev:desktop
pnpm dev:admin
pnpm build:cli && pnpm cli help
pnpm cli settings show
pnpm cli browsers list
pnpm cli browsers config get <browserId>
pnpm cli browsers config set <browserId> --json '{"geoMode":"manual","timezone":"America/New_York"}'
pnpm cli browsers config audit <browserId>
pnpm cli browsers metadata get <browserId>
pnpm cli browsers metadata set <browserId> --json '{"notes":"CF prod account","tagIds":["<tag-id>"]}'
pnpm cli browsers metadata audit <browserId>
pnpm cli browser-tags list
pnpm cli api test
pnpm --filter @mb-browser/core test
pnpm typecheck
pnpm cf:bootstrap
```
