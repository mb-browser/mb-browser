# 增量 Browser 同步

> **权威来源**：[ADR-006](./adr/006-incremental-browser-sync.md)。常量定义在 `packages/core/src/sync/sync-policy.ts`。

## 概览

| 模式 | 上传（Stop） | 拉取（Start） |
|------|--------------|---------------|
| **增量** | 变更文件 → `sync/objects/{hash}` + `versions/{id}.json` | 仅拉取缺失对象 |
| **全量** | 暂存 `bundle-staging/{versionId}.tar.gz` + 完整版本 manifest + `sync/objects` 基线；push 成功后服务端提升为 `bundle.tar.gz` | 以 `bundle.tar.gz` 为种子解包，再按 head manifest 对账 |

> 全量也会把 manifest 中所有文件写入 `sync/objects`。bundle 供 Start 全量拉取与 History 快照，objects 供后续 delta 物化；这是**有意的冗余**，稳定性优先。

History 快照始终使用最新**全量** `bundle.tar.gz` 副本（非增量链）。**管理**（列表/恢复/删除）仅 Admin — [ADR-010](./adr/010-browser-history-admin-only.md)。

## R2 布局

```text
browsers/{browserId}/
  bundle.tar.gz                  # customMetadata.syncVersion：对应的版本。只由服务端写入
  bundle-staging/{versionId}.tar.gz   # 全量上传暂存，push 成功后提升、失败即删，>24h 由 Cron 清理
  bundle-staging/materialize-{versionId}.tar.gz   # 服务端物化的落脚点，写完即提升并删除
  storage-state-staging/{versionId}.json   # 随版本暂存的 storage-state，push 成功后提升、失败即删
  storage-state.json
  manifest.json
  sync/
    head.json
    versions/{versionId}.json
    objects/{aa}/{bb}/{hash}
  snapshots/{snapshotId}.tar.gz
```

跨 OS 试验：Admin **克隆**为新 Browser id — [ADR-014](./adr/014-browser-clone-unique-id.md)。

## 本地影子

`{browserDir}/.mb-sync-state.json`：

- 已应用的 `version`、`lastFullVersion`、`lastFullAt`
- `deltaBytesSinceLastFull`、`deltaCountSinceLastFull`
- `postponeFullDeltasRemaining`（用户在提示上点「稍后」后）
- `files`：path → `{ hash, size }`

写入走「临时文件 → rename」。上传时版本的 `parentVersion` 取影子的 `version`（不是当场读到的 head），服务端据此做冲突校验：

- 影子缺失而云端已有 head → 非 force 上传在客户端直接报 `sync_conflict`，不发请求，交给冲突处置；
- 影子落后于 head → 服务端 409 `sync_conflict`。
- 例外：影子落后于 head，但磁盘内容与 head 的 manifest 完全一致（上一次 push 已生效而影子没记下：响应丢失、影子写失败、两步之间崩溃）→ 不算冲突。启动时的冲突检测与 Stop 上传都会把影子对齐到 head；上传直接返回该 head 版本，不再 push。head 为 bundle 版本时不适用。

读影子时只有「文件不存在」与「内容损坏」算无基线；其余读错误（EBUSY / EACCES 等）抛出并中止本次操作，不会被当成「基线未知」交给用户选择。

## 何时上传全量

| 触发条件 | 动作 |
|----------|------|
| 无基线 | 全量（必需） |
| 手动 History 快照 | 全量（必需） |
| 自上次全量累积增量 **≥ 80 MiB** | **强制全量**（忽略 postpone；避开 Worker 120 MiB 物化上限） |
| 距上次全量 ≥ 30 天 | 提示 → 全量或推迟 |
| 自上次全量累积增量 **> 20 MiB** | 提示 → 全量或推迟 |
| 自上次全量增量次数 **≥ 120** | 提示 → 全量或推迟 |
| 推迟额度用尽 | 强制全量 |
| 本地 manifest 总字节 **> 120 MiB**（`SERVER_MATERIALIZE_MAX_BYTES`，shared） | **强制全量**（Worker 物化不出这么大的 bundle，由客户端自己产出） |
| 父版本为恢复 / 克隆版本（`manifestSource: 'bundle'`） | 强制全量 |

推迟授予 **10** 次额外增量上传（`POSTPONE_FULL_MAX_DELTAS`）。≥ 80 MiB 的强制全量不受推迟影响（`FORCE_FULL_BEFORE_MATERIALIZE_BYTES`）。

## 何时拉取全量

| 触发条件 | 动作 |
|----------|------|
| 无本地基线、本机无数据 | 全量 bundle |
| 无本地基线、本机**有**数据 | 不拉取：报同步冲突（`localVersion: null`，基线未知），由用户三选。影子丢失 / 损坏、旧版本遗留或手工拷入的数据不会被云端默默覆盖 |
| 版本链断裂/缺失 | 全量 bundle |
| 自上次全量链深度 **> 30** | 全量 bundle |
| 待拉取字节 **> 20 MiB** | 全量 bundle |

否则：增量对象拉取。应用增量链时「是否需要下载」与**当前工作状态**比较（每应用一个版本更新一次），而不是拉取前的影子。工作状态的起点是**磁盘 manifest**：未运行期间本地少了的文件（杀软隔离、手工删除）只要仍在目标版本里就会被重新下载，不会随下次 Stop 变成云端的删除。head 没有前进时不拉取，本地的删除仍会在下次 Stop 上传。版本记录 `deleted` 里的排除路径（拉取标记、影子、缓存）一律忽略。

### 全量拉取

1. bundle 下载到临时文件、解包到 `bundles/{id}-pull-staging/`；
2. head 为 client 版本：把暂存目录**对账**到 head 的 `files`——缺失或 hash 不同的文件从 `sync/objects` 下载（校验 sha256），多余文件按排除规则删除；对账需下载超过 20 MiB 时记 `sync.pull.reconcile_large`（带 `bundleVersion`，用于发现物化长期失败的 Browser）。bundle 404 时从空目录全部按对象重建；
3. 对账成功后才把文件移入同步目录、按目标 manifest prune，影子 `files` 即目标 manifest；
4. 任何一步失败（head / 版本记录读取失败、bundle 下载失败、对象 404 → `SyncIntegrityError`）都抛出，同步目录与影子保持原样。

### 拉取失败与启动

- 读 head、取版本记录、下载 bundle / 对象的失败都**抛出**，不再当作「云端为空」。只有 head 明确 404 才允许以空白 profile 启动。
- `controller.start()` 拉取失败 → `SyncPullFailedError`（`code: 'sync_pull_failed'`），释放锁、实例标 error，Desktop 提示检查网络后重试。
- 拉取之后的目录准备同样如此：`storage-state.json` 下载是三态（有 / 404 → 无 / 其余失败抛出），失败即 `sync_pull_failed`；跨 OS 启动先下载成功再把密文 Cookie 移入隔离目录，失败时本地 Cookie 不动。无 head 但有 bundle 的遗留数据解包失败也中止启动。
- Session 磁盘预检在拉取与目录准备之后执行；`exit_type` 不是 `Normal`（硬崩溃）时先改回 `Normal` 再查。
- 冲突处置「保留云端」用 `discardLocalBaseline` 强制全量，拉取成功后才替换影子；失败时原影子与本地文件都不动。

## 排除路径

缓存与 Chromium 临时目录永不参与同步。见 `packages/core/src/sync/exclude-paths.ts`。

`shouldExcludeBrowserSyncPath` 是唯一的排除判断，manifest 构建、全量 bundle **打包与解包**、便携包导出共用。排除表包括：

- 缓存与 `Singleton*`；
- `.mb-cookie-quarantine/`、`.mb-sync-state.json` 及其临时文件 `.mb-sync-state.json.tmp-*`；
- `.mb-run`、`DevToolsActivePort`；
- `.proxy-core/`：旧版本的代理内核目录，内含节点凭据。代理内核现在运行在 `<browsersRoot>/.mb-proxy-core/<instanceId>/`，启动时删除 `browserDir/.proxy-core` 残留；内核端口就绪后立即删除其中的 `config.json`（含凭据），崩溃后不留明文。

旧 bundle 里带着的排除路径在解包时跳过，不会落盘，也不会覆盖本机的影子。全量 bundle 以文件后端 Blob（`fs.openAsBlob`）流式上传，不整体读入内存。已进入 R2 的旧代理配置见 [runbooks/proxy-core-sync-cleanup.md](./runbooks/proxy-core-sync-cleanup.md)。

## API

| 方法 | 路径 |
|------|------|
| GET | `/api/browsers/:id/sync/head` |
| GET | `/api/browsers/:id/sync/versions/:versionId` |
| GET | `/api/browsers/:id/sync/objects/:hash` |
| PUT | `/api/browsers/:id/sync/objects/:hash`（需持锁） |
| PUT | `/api/browsers/:id/sync/bundle-staging/:versionId`（需持锁） |
| PUT | `/api/browsers/:id/sync/storage-state-staging/:versionId`（需持锁） |
| POST | `/api/browsers/:id/sync/push`（需持锁） |
| POST | `/api/browsers/:id/sync/fail` |
| GET | `/api/browsers/:id/sync/status` |

### 并发保护

- **持锁**：push、`PUT sync/objects/:hash`、`PUT sync/bundle-staging/:versionId`、`PUT sync/storage-state-staging/:versionId`、含暂存名的 `upload-credentials` 都要求 `X-Instance-Id` 是该 Browser 未过期锁的持有者，且锁绑定的用户等于调用者（旧锁行未绑定用户时只校验实例），否则 409 `lock_not_held`。该 Browser 没有未过期的锁时，服务端用 acquire 的同一条原子语句为调用方隐式获取后放行（旧客户端重试上传不会重新 acquire；见 [api.md](./api.md)「隐式获取同步锁」）。Admin 恢复 / 克隆 / 手动快照走服务端内部函数；它们在执行期间**以服务端身份持有同步锁**（原子抢锁，`holder_instance_id = server:<op>:<uuid>`、`holder_user_id = @server`、TTL 300 秒、`renewed_at` 写成到期时间以免被 stale 抢占，结束即释放）：抢不到（有未过期的锁）→ `409 sync_in_progress`，持有期间客户端 acquire 得 `lock_held`、写同步数据得 `lock_not_held`（照抄 holder id 也不算持锁）。恢复写 head 仍是条件写（被并发推进 → `409 sync_conflict`，正式 bundle 不改写）。
- **正式 bundle 只在 head 仍是该版本时才写**：`PUT /bundle`、`POST /bundle` 与正式 `bundle.tar.gz` 的上传预签名已删除，正式 bundle 的写入口只剩服务端的 `replaceBundleIfHead`（提升 push 暂存、物化、恢复共用）。它先记下 bundle 的 etag、再读 head、最后带 etag 条件写；head 已变 → 放弃，条件写失败 → 重读后重试。这样后台物化晚于恢复完成时不会把刚恢复的 bundle 覆盖成恢复前的内容。下载 bundle 的响应带 `x-amz-meta-syncversion`（worker_proxy 由 Worker 写出；直连由 R2 返回 `customMetadata`），`GET sync/status` 的 `bundleVersion` 是同一个值。
- **head CAS**：push 读 head 时取 etag，校验通过后先写版本 JSON，再条件写 head（已存在用 `etagMatches`，不存在用 `etagDoesNotMatch: '*'`）。条件失败 → 删除刚写的版本 JSON 与暂存 bundle，返回 409 `sync_conflict` + 最新 `headVersion`。`?force=1` 只跳过 parent 校验，同样走 CAS。
- **全量两阶段**：客户端先生成版本号，把 bundle 传到 `bundle-staging/{versionId}.tar.gz`（worker_proxy 用 `PUT sync/bundle-staging/:versionId`；直连模式向 `upload-credentials` 申请同名对象的预签名，名字中的 versionId 必须是 UUID），再传对象、push。push 成功后服务端把暂存复制为正式 `bundle.tar.gz`（`customMetadata.syncVersion = versionId`）、更新 `manifest.json`、删暂存，快照在后台任务里建；持锁者的 push 被拒时删暂存（未持锁的请求被拒时不删——version id 来自请求体，否则可删掉持锁者正在上传的那份；版本 JSON 用「必须不存在」条件写，只有本请求写入的才会在 CAS 失败时删除）。提升失败不回滚 head，全量拉取的对账兜底。服务端已没有旧 `PUT /bundle`，客户端里「服务端未升级时回退直传」的分支对现行服务端不可达。
- **同步锁**：acquire / renew / release 都是带条件的单条语句（`ON CONFLICT ... WHERE`、`UPDATE/DELETE ... WHERE holder_instance_id AND holder_user_id`），并发 acquire 只有一个成功；锁与实例行绑定 JWT 用户（`sync_locks.holder_user_id`、`instances.user_id`，迁移 `0015`）；`ttlSeconds` 限幅 `[30, 3600]`；stale 判定优先看 `sync_locks.renewed_at`（超过 90 秒），旧行沿用实例心跳。
- **持锁期间持续续期**：客户端 `SyncLockKeeper` 从 acquire 到 release 每 30 秒 `renewOnly` 续期，覆盖启动拉取、运行、Stop 上传、强制上传与「保留云端」拉取（以前续期挂在心跳上，Stop 一开始就停了，慢上传超过 TTL 后锁过期、可被别人抢走）。续期返回 `lock_lost` → 上传在下一个对象前或 push 前中止，**绝不 push**；实例标记 `lockLost`，错误码 `lock_lost`。Stop 失败后重试会重新 acquire。

### push 校验

- 版本记录的 `files` key 与 `deleted[]` 必须通过 shared `isSafeSyncRelPath`：POSIX 分隔、非绝对、无盘符、无反斜杠 / NUL、无空段 / `.` / `..`，长度 ≤ 1024。
- `version` 必须是 UUID 且在 R2 中尚不存在；`hash` 为 64 位小写 hex，`size` 为非负安全整数；`files` 条目 ≤ 200 000。
- delta：相对父版本新增或变化的对象须已在 `sync/objects`（最多 head 检查 500 个），缺失返回 `sync_object_missing`。
- `createdAt` 以服务端时间为准。
- 客户端拉取时同样用 `resolveInsideBrowserDir` 校验每条路径（越界抛 `SyncIntegrityError`，整条链先校验后落盘），下载对象后比对 sha256，写盘走「临时文件 → rename」。

## 服务端物化与 GC

每次 `sync/push` 之后（异步 `waitUntil`）依次执行：修剪 → GC → 暂存清理 → 物化（仅增量）→ 快照。修剪 / GC 放在物化之前：物化是唯一可能把 isolate 拖到内存或时限上限的步骤，isolate 被杀时 try/catch 与 finally 都不执行，排在它后面的步骤会一起丢。下面按内容说明：

1. **物化** `bundle.tar.gz`：由当前版本 manifest + `sync/objects/*`（Worker tar+gzip，上限 120 MiB）。**流式**——逐对象读流 → tar 头与数据写入 `CompressionStream` → 每攒满 8 MiB 上传一片到 `bundle-staging/materialize-{versionId}.tar.gz`（不足一片直接 put），完成后经 `replaceBundleIfHead` 条件写成正式 bundle 并删除暂存；内存里同时只有一个分片缓冲（60 MiB profile 峰值新增约 9 MiB，原先整块缓冲约 180 MiB）。head 已不是该版本 → 放弃（`sync.materialize.superseded`，结果 `superseded`，不告警、不写 `materialize_fail`）。**任一对象缺失即失败**（流式读取在第一个缺失处停，`missingCount` 记 1），不写 bundle、不建快照。失败原因区分 `too_large` / `object_missing` / `no_objects` / `version_not_found`：`apiLogger.error(sync.materialize.fail)` + `notifyAlert(materialize_fail)` + `sync_log`（`materialize_fail`，detail 如 `object_missing:3`）。成功写入的 bundle 带 `customMetadata.syncVersion`。客户端在累积增量 ≥ 80 MiB 时强制全量上传，尽量避免撞上限。
2. **快照**：物化成功后写入 History 条目
3. **修剪**：保留集 = 按写入时间最新的 150 个版本 JSON（时间取版本 JSON 的 `customMetadata.createdAt`，由服务端在写入时记录，键名大小写不敏感；缺失的旧版本回落 R2 `uploaded`。运维脚本改写版本 JSON 会刷新 `uploaded`，不能再靠它判断新旧） ∪ head ∪ head 沿 `parentVersion` 回溯到最近 full 的整条链；其余删除（version id 是随机 UUID，不能按 key 排序）
4. **GC**：删除未被保留集引用、且 `uploaded` 超过 24 小时的对象 blob（保护已上传尚未 push 的对象）；`PUT sync/objects/:hash` 在对象已存在时也重新 put 以刷新存活

各步各自 try/catch（`sync.post_push.fail`），一步失败不影响其余步骤。

**克隆 / 手动快照前的新鲜度检查**：复制 bundle 之前比对 bundle 的 `syncVersion` 与 head；不一致（物化失败或被杀、full push 提升失败、物化尚未跑完）时在请求内同步物化一次，仍做不到（对象缺失、超上限、head 以 bundle 为准）→ `409 bundle_stale`，不复制。

`GET sync/status` 的 `bundleVersion` 为 bundle 的 `syncVersion` 标记；`bundleStale` 表示 bundle 落后于 head（有标记时与 head 比对；现在所有写入口都带标记，无标记只可能是更早遗留的对象：head 为 full 视为同步，head 为 delta 且 bundle 早于 head 视为落后）。

### storage-state 随版本走

`storage-state.json` 是跨 OS 登录的权威来源，但它本身没有版本。Stop 时客户端只采集不直接上传，在 push 之前以本次版本号把它传到 `storage-state-staging/{versionId}.json`（worker_proxy 用 `PUT sync/storage-state-staging/:versionId`，直连向 `upload-credentials` 申请同名对象），同 id 的 push head CAS 成功后由服务端提升为正式对象并更新 manifest，push 被拒（含冲突后用户选「保留云端」）即删除，云端的 profile 与 storage-state 始终属于同一个会话。Admin 恢复快照成功后删除 `storage-state.json`（它属于恢复前的最后一次会话）。运行期间的周期抓取仍直接 `PUT storage-state`，但只有当前持锁者能写（持锁期间没有别人能推版本，云端的 profile 与 storage-state 因此仍属于同一个会话；丢锁后的写入得 `409 lock_not_held`）。

Stop 采集到的那一份先写到本机 `{browserDir}/.mb-pending-storage-state.json`（0600，排除在同步之外）再上传：push 失败后，强制上传、冲突处置「保留本机」、下一次 Stop 都会带上它；任何一次版本推送成功（或磁盘内容与 head 一致、只对齐影子时直接写正式对象成功）后删除；拉取应用了云端的另一个版本时也删除——那时云端的才是这个会话的权威。

## 恢复 / 克隆产生的版本

Admin 快照恢复与克隆写入的 full 版本 `files: {}`、`manifestSource: 'bundle'`：内容以 bundle 为准，`files` 不是权威 manifest。shared `isBundleManifestVersion()` 同时把旧服务端写的「full 且 files 为空」记录视为同类。

- 拉取：head 为 bundle 版本时强制全量；先清空本地同步范围内的文件（沿用排除规则，缓存等不动）→ 解包 bundle → **不**按 `files` prune → 以磁盘现状生成影子。增量链上遇到 bundle 版本视为链断，回退全量。
- 校验：bundle 版本没有 manifest 可对账，客户端在下载 bundle 的前后各读一次 `GET sync/status`，`bundleVersion` 必须等于 head 版本，否则抛 `SyncIntegrityError`（启动报 `sync_pull_failed`），本地目录与影子不动。没有 `syncVersion` 标记或标记为 `unknown` 的 bundle 同样拒绝。
- 上传：父版本为 bundle 版本时强制 full（没有可比对的基线对象）。
- **兼容**：旧 Desktop 不认识该语义，仍会把本地清空并在 Stop 时推回空 profile。Admin 执行恢复 / 克隆后，使用该 Browser 的 Desktop 必须是支持 bundle 版本语义的版本（发布说明需写明）；当前没有服务端最低客户端版本机制可强制。

全量上传仍由客户端发送 `bundle.tar.gz`；跳过物化。

## 失败上报与告警

- Desktop `BrowserController` 在 Stop/同步失败时保留 `failedSyncPhase`，行内显示「同步失败于 <阶段>：<原因>」；「重试同步」复用同一 Stop 管道，delta 重试按本地影子 diff，不重传已成功对象。
- 客户端 best-effort 调用 `POST /api/browsers/:id/sync/fail`（`X-Instance-Id` 头，body `{ phase, message }`）。上报失败只记日志，不覆盖原始错误。
- Worker 写 `sync_log` `action='sync_fail'`，`detail` 为 `<phase>: <message>`（截断 500 字符）。
- 以最近一次成功的 `upload` 为界，同一 Browser 连续 3 条 `sync_fail` 触发 `notifyAlert({ kind: 'sync_fail' })`；`app_settings` 的 `sync_fail_alert:<browserId>` 保证一段连续失败只告警一次，`sync/push` 成功时清除该标记。
- Admin metrics 的 `syncFailCount24h`（`action LIKE '%fail%'`）自动包含 `sync_fail`。

## E2E 测试

| 测试 | 范围 |
|------|------|
| `packages/core/src/browser/browser-lifecycle.e2e.test.ts` | Mock API + launcher：start → 模拟浏览 → stop（全量/增量）→ 清空本地 → start → 会话 + 同步状态 |
| `apps/api/src/lib/sync-pipeline.e2e.test.ts` | Mock R2：增量物化 → bundle、孤儿 GC、sync status |
| `apps/desktop/e2e/browser-sync.spec.ts` | **真实** Electron + CloakBrowser + 本地 API：launch → browse → stop → start → 会话 + 同步状态 UI |

```bash
pnpm --filter @mb-browser/core test
pnpm --filter @mb-browser/api test

# Desktop Playwright E2E（macOS/Linux；需 CloakBrowser + 本地 API）
pnpm --filter @mb-browser/desktop test:e2e:install   # 一次：CDP 用 Chromium
pnpm test:e2e:desktop
# 或复用已运行的 API：
E2E_SKIP_BUILD=1 pnpm test:e2e:desktop
```

## Desktop 体验

- 同步阶段：Closing → Packing → Uploading → Releasing lock
- 当 `prompt_full` 时显示 **建议全量备份** 弹窗；选项：**立即全量备份** / **稍后**（最多 10 次增量）

## 验证

```bash
pnpm --filter @mb-browser/core test
pnpm migrate:local
pnpm dev:desktop
```

1. 小改动后 Stop → 日志显示增量上传；传输量远小于完整 browser 目录。
2. 本地有 browser 运行时 Start → 拉取 `head.json` + 少量对象。
3. 模拟 120 次增量或 20 MiB → 出现弹窗。

## 旧客户端兼容

旧 Desktop 对新服务端仍能登录、启动、上传：

- 用户身份取自 JWT，锁接口不需要新字段；旧客户端 Stop / 周期上传本来就在持锁期间进行，并带 `X-Instance-Id`。
- ~~旧客户端全量上传走 `PUT /bundle`~~：该接口与正式 bundle 的上传预签名已删除（发布前无需兼容，不支持不带两阶段上传的客户端）；这类客户端的全量上传会得到 404 / `400 invalid_body`。
- 旧客户端仍以当场读到的 head 作为 parent、仍会吞掉拉取失败；这两点只有升级客户端才能修复。
- 旧客户端上传失败后会在 `finally` 里释放锁，重试时不再 acquire；服务端在无人持锁时为它隐式获取，重试不再必然 `lock_not_held`。
- 续期：锁行还在且持有者仍是调用方时，过期后也能续期成功；行已不存在或已换人 → `lock_lost`。
- release 现在要求「使用」权限：归属变更后失去权限的旧实例无法自行释放锁，由 TTL 或 Admin force-release 兜底。

