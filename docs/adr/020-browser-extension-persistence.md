# ADR-020：Browser 扩展的持久化与分发

- **状态**：已接受
- **修订**：无
- **被修订**：无

> 仅靠 profile 同步无法满足「扩展持久化」，需要产品化路径。已按本 ADR 实施，实现落点见文末。
> 初稿(按 Browser 独立拷贝)修订为**内容寻址单份拷贝 + ID 规范化**：物理上同一扩展包全局只存一份，逻辑上仍挂在 Browser 配置下。
> `docs/product.md` §1 的既有表述已相应修正（扩展不再是 profile 隐式状态，而是显式配置资产）。

## 背景

产品现状：Browser 配置无扩展字段（`packages/shared/src/api.ts` `BrowserLaunchConfig`），启动参数写死于 `buildLaunchArgs`（`packages/core/src/browser/browser-launcher.ts`），UI 无入口。但 `docs/product.md:9` 宣称「扩展状态等」在 R2 持久保存（依据是 [ADR-006](./006-incremental-browser-sync.md) 同步整个 `userDataDir`）。

**行为验证**（Windows 与 Ubuntu 上的 CloakBrowser 启动链，最小 MV3 unpacked 扩展以 content script 注入 DOM 标记验证激活）：

| 阶段 | Windows | Ubuntu |
|------|---------|--------|
| 首次启动 + `--load-extension` | ✅ 生效 | ✅ 生效 |
| 重启 + `--load-extension` | ✅ 生效 | ✅ 生效 |
| 重启，**去掉**扩展参数（= 产品现行参数） | ❌ 不生效 | ❌ 不生效 |

关键观察：

1. `--load-extension` 是**临时加载**，扩展代码不复制进 profile（两平台 `Default/Extensions` 均为空）→ R2 profile 同步流里**没有扩展本体**，跨机无东西可带。
2. Ubuntu 的 `Preferences.extensions.settings` 残留 `location=8`（kLoad）条目，`path` 指向**本机绝对路径**（`/tmp/...`）；Windows 无任何记录。即使该记录被同步，路径在另一台机器上无效。
3. 平台间 Preferences 行为不一致，说明依赖 Chromium 隐式记录不可靠。

**Chromium 机制约束**（方案必须正面处理）：

- **扩展 ID 派生**：unpacked 扩展 ID 默认由加载目录绝对路径哈希而来。三端物化路径必然不同 → 若不固定 ID，同一扩展在每台机器 ID 不同，`chrome.storage`、后台 alarm、扩展间寻址全部跨机漂移。MV3 manifest 的 `key` 字段可让 ID 由公钥派生、与路径无关。
- **MV2 已死**：Chromium 146 不再支持 manifest_version 2，上传必须限定 MV3。

结论：在现行启动模型下，「添加浏览器扩展并持久化（同机重启 + 跨机接管/冲突）」不成立。产品诉求：扩展作为 Browser 资产随配置走，任何一端启动同一 Browser 都加载**同一内容、同一 ID** 的扩展，重启不丢。

## 决策

### 1. 模型定位

扩展是 **Browser 级配置资产**，与 [ADR-007](./007-browser-config.md) 的配置字段同族；存储采用**内容寻址单份拷贝**：

- R2 对象键 `extensions/<sha256>.zip`，**与 browser 路径无关**——同一份扩展包被 N 个 Browser 引用时，全局只存一份、每台机器只物化一份（跨 Browser 共享缓存）；
- D1 关联行仍挂在 Browser 下（见 §2），不引入顶层「扩展库」域；未来若需要库语义（Admin 按库批量升级），把行提升为 `extensions` 库表 + 多对多关联即可，**零存储迁移**；
- 不依赖 Web Store、`chrome://extensions` 原生对话框或 profile 内隐式状态——上述验证表明这些路径要么不可自动化、要么不可同步。

### 2. 上传规范化（ID 稳定是强保证）

服务端在登记前**解包规范化**扩展 zip：

1. 校验 `manifest_version === 3`；拒绝越界路径（zip-slip）、超大包（上限实施时定，量级 MiB）、解析失败的 manifest；
2. manifest **无 `key`** → 服务端生成 RSA 密钥对，将公钥（SPKI DER base64）注入 `key` 字段后重打包；公钥存档于 D1（`public_key_b64`），同一 `original_sha256` 再上传时**复用已生成密钥**（避免重复上传导致 ID 漂移）；
3. 最终包 `sha256` 即对象键与 `id`；D1 记录 `original_sha256`（用户原始包）与 `sha256`（规范化后）双哈希。

效果：扩展 ID = `key` 公钥哈希，与加载路径无关 → 三端一致；`chrome://extensions` 中同名扩展不因换机而分裂。

### 3. 数据模型

新 migration `0010_browser_extensions.sql`（`0009` 之后，遵循 [ADR-015](./015-d1-incremental-after-squash.md) 只追加）：

```sql
CREATE TABLE browser_extensions (
  id TEXT PRIMARY KEY,                    -- ULID
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,                     -- manifest.name
  version TEXT NOT NULL,                  -- manifest.version
  sha256 TEXT NOT NULL,                   -- 规范化后包哈希 = R2 对象键（extensions/<sha256>.zip）
  original_sha256 TEXT NOT NULL,          -- 用户原始包哈希（查重 key 复用依据）
  public_key_b64 TEXT NULL,               -- 服务端注入/沿用的扩展 key
  chromium_extension_id TEXT NOT NULL,    -- 由 public key 派生，审计与展示用
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (browser_id, sha256)
);
CREATE INDEX idx_browser_extensions_browser_id ON browser_extensions(browser_id);
```

删除 Browser 时级联删行；`extensions/<sha256>.zip` 对象由后台清理任务按「无 D1 行引用」回收（内容寻址共享，删除引用 ≠ 删对象）。

**更新语义（版本升级）**：同一 Browser 下按 manifest `name` 唯一——commit 时在同一 D1 batch 内「删同名旧版本 + 插新行」，不会出现两版并存；key 复用优先按同名扩展（`findExistingKeyByName`），因此版本升级时 Chromium ID 保持稳定（用户自带 `manifest.key` 的包以包为准）。同名但实为另一个扩展视为覆盖，v1 接受。

### 4. 契约与 API

先补 shared 类型与 `API_ROUTES`（分层规则）；术语全栈 **browser** 同构（[ADR-011](./011-browser-terminology-isomorphism.md)）：

- `POST /api/browsers/:id/extensions/upload-credentials` — 申请 staging 上传凭证（presigned 直传 或 `worker_proxy`），≤32 MiB；
- `PUT /api/browsers/:id/extensions/staging/:originalSha256` — `worker_proxy` 模式的字节通道；
- `POST /api/browsers/:id/extensions/commit` — 服务端读取 staging、规范化（§2）、写 `extensions/<sha256>.zip`（对象已存在则跳过写）、删 staging、登记 D1；幂等；
- `POST /api/browsers/:id/extensions/download-credentials` / `GET .../content/:sha256` — 物化下载（presigned / proxy 双模式），仅限该 Browser 已登记包；
- `GET /api/browsers/:id/extensions` — 列表（id/name/version/chromium_extension_id/sha256/size）;
- `DELETE /api/browsers/:id/extensions/:extensionId` — 仅删关联行；对象由每日维护任务回收（无 D1 行引用且写入满 1h；`extensions-staging/` 下 24h 残留同任务清理）。

> 实施调整：初稿写「上传后直传 R2」；实际采用与 profile 同步一致的 **staging → commit** 两段式（presigned 与 worker_proxy 双模式复用既有基础设施），扩展为 MiB 级，直接经 Worker 判定也成立，无需再单独直传。

权限沿用 [ADR-018](./018-browser-ownership-and-shared-pool.md) 访问面：管理（增删）= owner + Admin；使用（下载/启动加载）= owner / shared / pool 成员。审计复用 config 审计通道。

### 5. 启动链（core）

`startBrowser` 在 profile 拉取后、Chromium 启动前增加**扩展物化**：

1. 读 `browser_extensions` 列表，将各 zip 下载并解包到**机器级共享缓存** `<browsersRoot>/.mb-extensions/<sha256>/`（profile 之外，不进同步流）；命中缓存则校验哨兵文件跳过下载（并 touch 目录 mtime 标记活跃），sha256 不符 → 重下载；
2. 缓存目录被多 Browser / 多用户共享（内容寻址、只读加载）；每次启动后做**轻量回收**：本次未使用的 `<sha256>/` 超过 30 天、或解包残留 `<sha256>.tmp-*` 超过 1h 即删除（未被本次 keep 集覆盖才删，失败不影响启动）；失败即启动失败并记结构化日志（[ADR-019](./019-logging-and-diagnostics.md)，事件如 `browser.extensions_materialize`，`timings.ts` 增计时段）；
3. 注入启动参数：`--disable-extensions-except=<逗号分隔缓存目录>` + `--load-extension=<同左>`（`buildLaunchArgs` 增参，`BrowserLaunchConfig` 增 `extensionDirs?: string[]`）；
4. 扩展无运行时状态，不参与锁/接管协议（不改动接管协议）：每次启动按当时 D1 登记内容物化，接管端天然拿到同一包 + 同一 ID。

### 6. UI（desktop）

Browser 详情新增「扩展」面板：列表（名称/版本/chromium ID）/ 上传 zip / 删除。renderer 禁止 import core，全部经 IPC → main → core；文案入 `locales/`（zh/en），`data-testid` 不翻译。

### 7. 测试口径

E2E 复用三端 harness：A 端上传扩展 → B 端接管启动 → DOM 标记断言激活 + **三端 `chromium_extension_id` 一致断言**（正面覆盖背景中的两个失效点与 ID 漂移问题）。单测覆盖：规范化（MV3-only、zip-slip、key 注入、key 复用）、缓存命中/损坏重下载、参数注入、去重上传跳过直传。

### 8. 文档同步

- 修正 `docs/product.md:9`：「扩展状态」从「profile 自动持久化」表述改为「扩展作为 Browser 配置资产，规范化后按内容寻址走 R2，启动时物化加载」；
- 实施改动同次更新 `ARCHITECTURE.md`（数据模型 + 启动链）。

## 后果

### 正面

- 修正背景中的两个失效点：扩展**本体进同步域**、加载参数**每机每次生成**；ID 经 `key` 规范化后三端稳定；
- **内容去重**：同一扩展多 Browser 引用只存一份 R2 对象、每台机器一份缓存目录；上传重复内容免二次直传；
- 不引入新域/新 UI，向扩展库（B 方案）演进零存储迁移；
- 版本 + 双哈希可审计、可回滚（重新上传即新版本）；删除 Browser 级联清理引用。
- 全链路可自动化，测试矩阵能覆盖。

### 负面

- 服务端要做解包/校验/重打包（Worker CPU 与内存预算，MiB 级包可承受；上限必须设）；
- D1 每个 Browser 引用一行，同一内容多 Browser 有轻冗余（为保住「路由按 Browser」的简单性）；「按库批量升级所有 Browser」在库模型前需遍历；
- `--disable-extensions-except` 屏蔽 profile 内其他来源扩展：产品声明**唯一受支持来源是 `browser_extensions` 登记项**；
- MV3-only 会拒绝现存 MV2 包；key 注入使规范化后哈希 ≠ 用户原始哈希（双哈希记录可解释）；
- 启动新增物化步骤（网络 + 解包），首启/缓存失效时变慢，需计时观测。

## 曾考虑的替代方案

1. **每 Browser 独立拷贝（本 ADR 初稿）**：最简，但同一扩展 N 份存储、N 份缓存，无复用 → 被内容寻址替代。
2. **顶层扩展库（B 方案）**：一等公民 `extensions` 表 + 多对多 + Admin 库 UI；语义最干净，但当前产品无库管理诉求，新增一个域的成本过高 → 保留为演进方向。
3. **强制用户包内自带 `manifest.key`**：实现最轻，但现成扩展源码包普遍无 key，把 ID 稳定性变成用户义务 → 改为服务端自动注入（§2）。
4. **机器本地路径登记 / `chrome://extensions` 手工加载 / Web Store / 依赖 profile 同步携带**：分别因路径跨机无效（见背景）、原生对话框不可自动化且不入同步域、store 链路不可保证、`--load-extension` 代码不进 profile（见背景）→ 否。

## 实施落点

| 层 | 落点 |
|----|------|
| shared | `zip.ts`（STORE/DEFLATE 解析 + STORE 打包，CRC 对照 IEEE 向量）、`BrowserExtensionSummary`、`extensionDirs`、`API_ROUTES.browsers.extension*`、日志事件 |
| D1 | `0010_browser_extensions.sql`（对象键 `extensions/<sha256>.zip`；唯一 `(browser_id, sha256)`） |
| api | `routes/browser-extensions.ts` + `lib/browser-extension-normalize.ts`（MV3-only、zip-slip、key 注入/复用、Chromium ID 派生）+ `r2-presign.presignKey`（现为 `lib/presign.ts`；staging 双模式）+ `lib/extension-gc.ts`（每日 Cron `0 3 * * *`：无引用 final 对象与 24h staging 回收）+ 同名替换语义（`insertBrowserExtensionReplacingName`，D1 batch 原子替换、key 按名复用） |
| core | `ApiClient` 扩展方法、`extensions-upload.ts`、`extensions-materialize.ts`（sha 校验 + 原子解包 + 哨兵缓存 + `pruneExtensionCache` TTL 回收）、`BrowserController.start` 新增 `materializing_extensions` 阶段、`buildLaunchArgs` 注入 `--load-extension` |
| desktop | preload/handlers 三通道、`BrowserExtensionsDialog`（列表/上传/删除）、树操作菜单「扩展」、locales zh/en、i18n 错误面 |

验证覆盖 Windows / macOS / Linux：上传 → 同名覆盖上传（Chromium ID 不变）→ 另一端物化并以真实浏览器启动 → 停止重启后扩展仍生效。

### trust v1

- manifest 解析新增 `permissions` / `optional_permissions` / `host_permissions` / `content_scripts.matches`；服务端去重、限长/限量。
- 风险标记：`all_urls`、`cookies`、`web_request`、`declarative_net_request`、`debugger`、`management`、`proxy`、`native_messaging`、`scripting`、`externally_connectable`、`web_accessible_resources`。
- D1 `0013_extension_permissions.sql`：新增五个 JSON 快照列；旧行默认空数组。
- API：`BrowserExtensionSummary` 返回权限/风险；`EXTENSION_POLICY=open|allowlist` + `EXTENSION_ALLOWLIST`（规范化名称或 sha256）；拒绝时清 staging 并记录 `browser.extension.policy_deny`。
- Desktop：扩展列表显示风险标签与权限摘要；上传区增加“只上传可信来源”提示。
- 单测：normalize 权限/风险、policy 匹配/拒绝；完整路径 E2E 继续覆盖上传→启动→Stop。
- **未做**：扩展签名、静态扫描、运行时权限隔离；allowlist 不是沙箱。

## 参考

- [ADR-004](./004-master-cf-direct-r2.md) 直传 R2 · [ADR-006](./006-incremental-browser-sync.md) profile 同步边界 · [ADR-007](./007-browser-config.md) 配置先例 · [ADR-008](./008-browser-metadata-single-r2.md) 单一 master R2 · [ADR-011](./011-browser-terminology-isomorphism.md) 术语 · [ADR-015](./015-d1-incremental-after-squash.md) migration 规则 · [ADR-018](./018-browser-ownership-and-shared-pool.md) 权限面 · [ADR-019](./019-logging-and-diagnostics.md) 日志
