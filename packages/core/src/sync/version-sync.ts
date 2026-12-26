import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { isBundleManifestVersion, LOG_EVENTS, SERVER_MATERIALIZE_MAX_BYTES } from '@mb-browser/shared'
import type { LocalSyncState, BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import { ApiHttpError, type ApiClient } from '../api/client.js'
import type { SyncProgressCallback } from '../browser/sync-progress.js'
import { coreChild } from '../diagnostics/logger.js'
import { createBundleTarGzip, extractBundleTarGzip } from './bundle-tar.js'
import { createSyncClient, type SyncClient } from './client.js'
import { loadLocalSyncState, saveLocalSyncState } from './local-sync-state.js'
import { buildBrowserManifest, diffManifests } from './browser-manifest.js'
import { shouldExcludeBrowserSyncPath } from './exclude-paths.js'
import { adoptHeadIfIdentical, pruneToManifest, SyncConflictError } from './sync-conflict.js'
import { clearPullPending, readPullPending, writePullPending } from './pull-pending.js'
import { clearPendingStorageState, readPendingStorageState } from './pending-storage-state.js'
import { assertSafeLocalId, resolveInsideBrowserDir, SyncIntegrityError } from './safe-path.js'
import {
  evaluatePullPlan,
  evaluateUploadPlan,
  nextPostponeFullDeltasRemaining,
  type UploadSyncPlan,
} from './sync-policy.js'

export class FullBackupPromptRequired extends Error {
  readonly plan: UploadSyncPlan

  constructor(plan: UploadSyncPlan) {
    super(plan.mode === 'prompt_full' ? plan.reason : 'full_backup_required')
    this.name = 'FullBackupPromptRequired'
    this.plan = plan
  }
}

async function uploadObject(
  api: ApiClient,
  browserId: string,
  hash: string,
  absolutePath: string,
  instanceId?: string,
  signal?: AbortSignal,
): Promise<void> {
  const data = await readFile(absolutePath)
  // 重试的退避等待响应 Stop 的中止（「跳过同步」不能被拖住）
  await api.uploadSyncObject(browserId, hash, data, instanceId, { signal })
}

function buildVersionRecord(options: {
  browserId: string
  type: 'full' | 'delta'
  parentVersion: string | null
  files: BrowserSyncVersion['files']
  deleted: string[]
  uploadedBytes: number
  previous: LocalSyncState | null
}): BrowserSyncVersion {
  const now = new Date().toISOString()
  const version = randomUUID()
  const isFull = options.type === 'full'

  const prevDeltaBytes = options.previous?.deltaBytesSinceLastFull ?? 0
  const prevDeltaCount = options.previous?.deltaCountSinceLastFull ?? 0

  const deltaBytesSinceLastFull = isFull
    ? 0
    : prevDeltaBytes + options.uploadedBytes
  const deltaCountSinceLastFull = isFull ? 0 : prevDeltaCount + 1

  return {
    version,
    parentVersion: options.parentVersion,
    type: options.type,
    browserId: options.browserId,
    lastFullVersion: isFull ? version : (options.previous?.lastFullVersion ?? version),
    lastFullAt: isFull ? now : (options.previous?.lastFullAt ?? null),
    deltaBytesSinceLastFull,
    deltaCountSinceLastFull,
    uploadedBytes: options.uploadedBytes,
    createdAt: now,
    files: options.files,
    deleted: options.deleted,
  }
}

export async function resolveUploadPlan(
  browserDir: string,
  head: BrowserSyncHead | null,
  options?: { isManualSnapshot?: boolean },
): Promise<UploadSyncPlan> {
  const local = await loadLocalSyncState(browserDir)
  const lastFullAtMs = local?.lastFullAt
    ? Date.parse(local.lastFullAt)
    : head?.lastFullAt
      ? Date.parse(head.lastFullAt)
      : null

  return evaluateUploadPlan({
    hasLocalBaseline: !!local || !!head,
    isManualSnapshot: options?.isManualSnapshot === true,
    lastFullAtMs,
    deltaBytesSinceLastFull: local?.deltaBytesSinceLastFull ?? head?.deltaBytesSinceLastFull ?? 0,
    deltaCountSinceLastFull: local?.deltaCountSinceLastFull ?? head?.deltaCountSinceLastFull ?? 0,
    postponeFullDeltasRemaining: local?.postponeFullDeltasRemaining ?? 0,
  })
}

export async function executeUploadWithPolicy(options: {
  api: ApiClient
  browserId: string
  instanceId: string
  browserDir: string
  onProgress?: SyncProgressCallback
  onFullBackupPrompt?: (reason: string) => Promise<'full' | 'delta'>
  /** 冲突处置「保留本机」：强制 full 覆盖 head */
  force?: boolean
  /** 锁丢失时 abort，上传中止且不 push。 */
  signal?: AbortSignal
  /** Stop 时采集的 storage-state，随本次版本暂存。 */
  storageState?: unknown | null
}): Promise<BrowserSyncVersion> {
  // force 固定 full，跳过备份策略/prompt：目的就是让本地状态成为新 head
  if (options.force)
    return uploadBrowserSync({ ...options, mode: 'full' })

  const plan = await resolveUploadPlan(options.browserDir, await options.api.getSyncHead(options.browserId))

  if (plan.mode === 'prompt_full') {
    const choice = await options.onFullBackupPrompt?.(plan.reason) ?? 'full'
    if (choice === 'delta') {
      await recordPostponeFullBackup(options.browserDir)
      return uploadBrowserSync({ ...options, mode: 'delta' })
    }
    return uploadBrowserSync({ ...options, mode: 'full' })
  }

  if (plan.mode === 'full')
    return uploadBrowserSync({ ...options, mode: 'full' })

  return uploadBrowserSync({ ...options, mode: 'delta' })
}

export async function uploadBrowserSync(options: {
  api: ApiClient
  browserId: string
  instanceId: string
  browserDir: string
  mode: 'full' | 'delta'
  onProgress?: SyncProgressCallback
  /** 仅 full：跳过 parentVersion 校验并记 conflict_overwrite */
  force?: boolean
  /** 锁丢失时 abort；在每个对象上传前与 push 前检查，abort 后绝不 push。 */
  signal?: AbortSignal
  /** 随本次版本暂存的 storage-state；push 成功后由服务端提升。 */
  storageState?: unknown | null
}): Promise<BrowserSyncVersion> {
  const { api, browserId, instanceId, browserDir, mode, onProgress, force, signal, storageState } = options
  // browserId 会拼进 bundles/ 下的临时文件名
  assertSafeLocalId('browserId', browserId)
  signal?.throwIfAborted()
  // 拉取中断后的目录是新旧版本的混合，任何上传（含 force）都会让它成为 head
  if (await readPullPending(browserDir)) {
    throw new SyncIntegrityError(
      'The last pull did not finish; local data is incomplete and cannot be uploaded',
      'sync_pull_incomplete',
    )
  }
  const sync = createSyncClient({ api, instanceId })
  // 调用方没带时用上一次 Stop 留下、还没随版本提交的那份（强制上传、「保留本机」、重试 Stop）
  const pendingState = storageState !== undefined ? storageState : await readPendingStorageState(browserDir)
  const local = await loadLocalSyncState(browserDir)
  // 读 head 失败必须抛出，不能当作「云端为空」
  const head = await api.getSyncHead(browserId)
  const currentManifest = await buildBrowserManifest(browserDir)
  // parent 是本地基线而不是当场读到的 head，服务端 parent 校验才有意义
  const parentVersion = local?.version ?? null

  // 本地从未与云端对齐过、云端却已有 head：直接推会覆盖别人的数据，交给冲突处置（不发请求）
  if (!local && head && !force) {
    throw new SyncConflictError({
      browserId,
      localVersion: null,
      headVersion: head.version,
      changedFiles: Object.keys(currentManifest).length,
      uploadBytes: Object.values(currentManifest).reduce((n, f) => n + f.size, 0),
    })
  }

  // 上一次 push 已生效但影子没记下——磁盘与 head 一致时对齐影子即可，再推只会 409
  if (local && head && !force && local.version !== head.version) {
    const adopted = await adoptHeadIfIdentical({ api, browserId, browserDir, head, local, current: currentManifest })
    if (adopted) {
      // head 已经是这份内容、不再 push，也就没有暂存可提升：调用方持锁，直接写正式 storage-state
      if (pendingState != null) {
        await sync.uploadStorageState(browserId, pendingState).then(
          () => clearPendingStorageState(browserDir),
          err => coreChild({ phase: 'SyncAgent', browserId }).error(LOG_EVENTS.syncStorageUploadFail, 'storage state upload after adopting head failed', { err }),
        )
      }
      onProgress?.('done')
      return adopted
    }
  }

  // 父版本以 bundle 为准时没有可比对的基线对象，delta 会引用从未上传的对象，强制 full
  let effectiveMode = mode
  // 总量超过 Worker 物化上限时 delta 永远物化不出 bundle，由客户端自己产出
  if (mode === 'delta' && Object.values(currentManifest).reduce((n, f) => n + f.size, 0) > SERVER_MATERIALIZE_MAX_BYTES)
    effectiveMode = 'full'
  if (mode === 'delta' && parentVersion) {
    // 只有 404（父版本已被保留策略清理）才当作「不是 bundle 版本」；
    // 网络 / 5xx 吞掉的话，恢复 / 克隆出来的父版本会被当成普通版本，推出引用缺失对象的 delta
    const parentRecord = await api.getSyncVersion(browserId, parentVersion).catch((err) => {
      if (err instanceof ApiHttpError && err.status === 404)
        return null
      throw err
    })
    if (parentRecord && isBundleManifestVersion(parentRecord))
      effectiveMode = 'full'
  }

  if (effectiveMode === 'full') {
    // 先确定版本号，bundle 以它为名传到暂存区，push 成功后由服务端提升
    const version = buildVersionRecord({
      browserId,
      type: 'full',
      parentVersion,
      files: currentManifest,
      deleted: [],
      uploadedBytes: Object.values(currentManifest).reduce((n, f) => n + f.size, 0),
      previous: local,
    })

    onProgress?.('packing_bundle')
    const bundleDir = join(browserDir, '..', 'bundles')
    await mkdir(bundleDir, { recursive: true })
    const tarPath = join(bundleDir, `${browserId}.tar.gz`)
    try {
      await createBundleTarGzip(browserDir, tarPath)
      onProgress?.('uploading_bundle')
      await sync.uploadBundleStaging(browserId, version.version, tarPath, { signal })

      // 全量也要写 sync/objects：后续 delta 物化与全量拉取对账需要基线对象
      for (const [relPath, entry] of Object.entries(currentManifest)) {
        signal?.throwIfAborted()
        const absolutePath = join(browserDir, relPath)
        await uploadObject(api, browserId, entry.hash, absolutePath, instanceId, signal)
      }
    }
    finally {
      await rm(tarPath, { force: true }).catch(() => {})
    }

    signal?.throwIfAborted()
    await stageStorageState(sync, browserId, version.version, pendingState, signal)
    signal?.throwIfAborted()
    await api.pushSyncVersion(browserId, version, instanceId, { force, signal })
    await saveLocalSyncState(browserDir, toLocalState(version, currentManifest, 0))
    await clearPendingStorageState(browserDir)
    onProgress?.('done')
    return version
  }

  const diff = diffManifests(local?.files ?? null, currentManifest)
  const toUpload = { ...diff.added, ...diff.changed }

  onProgress?.('uploading_bundle')
  for (const [relPath, entry] of Object.entries(toUpload)) {
    signal?.throwIfAborted()
    const absolutePath = join(browserDir, relPath)
    await uploadObject(api, browserId, entry.hash, absolutePath, instanceId, signal)
  }
  signal?.throwIfAborted()

  const version = buildVersionRecord({
    browserId,
    type: 'delta',
    parentVersion,
    files: currentManifest,
    deleted: diff.deleted,
    uploadedBytes: diff.uploadBytes,
    previous: local,
  })

  await stageStorageState(sync, browserId, version.version, pendingState, signal)
  signal?.throwIfAborted()
  await api.pushSyncVersion(browserId, version, instanceId, { signal })
  await saveLocalSyncState(browserDir, toLocalState(version, currentManifest, local?.postponeFullDeltasRemaining ?? 0))
  await clearPendingStorageState(browserDir)
  onProgress?.('done')
  return version
}

/**
 * 暂存失败不阻断 profile 的上传（与此前直接上传失败时的处理一致）——
 * 云端 storage-state 保持上一次的内容，跨 OS 登录态可能偏旧，但 profile 数据不丢。
 */
async function stageStorageState(
  sync: SyncClient,
  browserId: string,
  versionId: string,
  storageState: unknown | null | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (storageState == null)
    return
  try {
    await sync.uploadStorageStateStaging(browserId, versionId, storageState, { signal })
    coreChild({ phase: 'SyncAgent', browserId }).info(LOG_EVENTS.syncStorageUploadSuccess, 'staged storage state', { versionId })
  }
  catch (err) {
    coreChild({ phase: 'SyncAgent', browserId }).error(LOG_EVENTS.syncStorageUploadFail, 'storage state staging failed', { err, versionId })
  }
}

function toLocalState(
  version: BrowserSyncVersion,
  files: BrowserSyncVersion['files'],
  postponeFullDeltasRemaining: number,
): LocalSyncState {
  return {
    version: version.version,
    lastFullVersion: version.lastFullVersion,
    lastFullAt: version.lastFullAt,
    deltaBytesSinceLastFull: version.deltaBytesSinceLastFull,
    deltaCountSinceLastFull: version.deltaCountSinceLastFull,
    postponeFullDeltasRemaining,
    files,
    updatedAt: version.createdAt,
  }
}

export async function recordPostponeFullBackup(browserDir: string): Promise<void> {
  const local = await loadLocalSyncState(browserDir)
  if (!local)
    return
  local.postponeFullDeltasRemaining = nextPostponeFullDeltasRemaining(local.postponeFullDeltasRemaining)
  local.updatedAt = new Date().toISOString()
  await saveLocalSyncState(browserDir, local)
}

/** 下载一个同步对象、校验 hash，经「临时文件 → rename」写到 root 内的 relPath。404 → SyncIntegrityError。 */
async function downloadObjectInto(
  api: ApiClient,
  browserId: string,
  root: string,
  relPath: string,
  hash: string,
): Promise<number> {
  const dest = resolveInsideBrowserDir(root, relPath)
  const data = await api.downloadSyncObject(browserId, hash)
  if (!data)
    throw new SyncIntegrityError(`Missing sync object ${hash} for ${relPath}`)
  const buf = Buffer.from(data)
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== hash.toLowerCase())
    throw new SyncIntegrityError(`Sync object hash mismatch for ${relPath}`)
  await mkdir(dirname(dest), { recursive: true })
  // 写临时文件再 rename，避免中途失败留下半个文件
  const tmp = `${dest}.mb-tmp-${randomUUID()}`
  try {
    await writeFile(tmp, buf)
    await rename(tmp, dest)
  }
  catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  return buf.byteLength
}

/** 对账下载超过该字节数时记 warn：说明 bundle 长期落后（物化失败），便于定位。 */
const RECONCILE_WARN_BYTES = 20 * 1024 * 1024

/**
 * 把 dir（bundle 解包结果）对账到目标 manifest：
 * 缺失或 hash 不同的文件从 sync/objects 下载，多余文件按排除规则删除。
 * 正确性优先：需要下载很多也继续，只记日志。
 */
async function reconcileToManifest(
  api: ApiClient,
  browserId: string,
  dir: string,
  target: BrowserSyncVersion,
  headVersion: string,
): Promise<void> {
  // 先校验全部路径，越界在下载前就中止
  for (const relPath of Object.keys(target.files))
    resolveInsideBrowserDir(dir, relPath)

  const seeded = await buildBrowserManifest(dir)
  let downloadedBytes = 0
  let downloadedFiles = 0
  for (const [relPath, entry] of Object.entries(target.files)) {
    // 旧客户端的 manifest 可能含排除路径（如带节点凭据的 .proxy-core/），不下载、不落盘
    if (shouldExcludeBrowserSyncPath(relPath))
      continue
    if (seeded[relPath]?.hash === entry.hash)
      continue
    downloadedBytes += await downloadObjectInto(api, browserId, dir, relPath, entry.hash)
    downloadedFiles++
  }
  await pruneToManifest(dir, target.files)

  if (downloadedBytes > RECONCILE_WARN_BYTES) {
    const status = await api.getSyncStatus(browserId).catch(() => null)
    coreChild({ phase: 'SyncPull', browserId }).warn(
      LOG_EVENTS.syncPullReconcileLarge,
      'full pull needed many objects beyond the bundle; bundle is likely stale',
      { headVersion, bundleVersion: status?.bundleVersion ?? null, downloadedBytes, downloadedFiles },
    )
  }
}

/** 把暂存目录里的文件逐个 rename 进目标目录（同一文件系统，覆盖同名文件）。 */
async function moveTreeInto(srcRoot: string, destRoot: string): Promise<void> {
  const entries = await readdir(srcRoot, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile())
      continue
    // parentPath 要 Node ≥ 20.12；更早的 20.x 只有 path
    const src = join(entry.parentPath ?? entry.path, entry.name)
    const dest = resolveInsideBrowserDir(destRoot, relative(srcRoot, src).split('\\').join('/'))
    await mkdir(dirname(dest), { recursive: true })
    await rename(src, dest)
  }
}

/** 删除同步范围内的本地文件（沿用 manifest 的排除规则，缓存等排除路径不动）。 */
async function clearSyncScope(browserDir: string): Promise<void> {
  const current = await buildBrowserManifest(browserDir)
  for (const relPath of Object.keys(current)) {
    let target: string
    try {
      target = resolveInsideBrowserDir(browserDir, relPath)
    }
    catch {
      continue
    }
    await rm(target, { force: true })
  }
}

async function collectVersionsToApply(
  api: ApiClient,
  browserId: string,
  fromVersion: string,
  toVersion: string,
): Promise<BrowserSyncVersion[]> {
  const chain: BrowserSyncVersion[] = []
  let currentId: string | null = toVersion

  while (currentId && currentId !== fromVersion) {
    const record = await api.getSyncVersion(browserId, currentId)
    chain.unshift(record)
    currentId = record.parentVersion
    if (chain.length > 64)
      break
  }

  return chain
}

export async function pullBrowserSync(options: {
  api: ApiClient
  browserId: string
  browserDir: string
  instanceId?: string
  /**
   * 冲突处置「保留云端」：忽略本地基线强制全量，但在拉取成功前不动影子与同步目录
   *（旧做法先删影子再拉，拉取失败会留下无基线的目录）。
   */
  discardLocalBaseline?: boolean
}): Promise<'full' | 'delta' | 'noop'> {
  const { api, browserId, browserDir, instanceId } = options
  assertSafeLocalId('browserId', browserId)
  const sync = createSyncClient({ api, instanceId })
  const stored = await loadLocalSyncState(browserDir)
  // 上次拉取中断过——影子与磁盘已不对应，忽略影子走全量并对账到 head
  const pending = await readPullPending(browserDir)
  const local = options.discardLocalBaseline || pending ? null : stored
  // getSyncHead 只有 404 返回 null；网络 / 5xx 抛出，不再当作「云端为空」
  const head = await api.getSyncHead(browserId)

  if (!head) {
    // 目录是半应用状态而云端已无 head 可对账：不能当作「云端为空」放行
    if (pending)
      throw new SyncIntegrityError('The last pull did not finish and the cloud head is gone', 'sync_pull_incomplete')
    return 'noop'
  }

  if (local && local.version === head.version)
    return 'noop'

  let chain: BrowserSyncVersion[] = []
  let chainComplete = true
  let pendingPullBytes = 0
  let chainDepth = 0

  if (local) {
    try {
      chain = await collectVersionsToApply(api, browserId, local.version, head.version)
      if (chain.length === 0 && local.version !== head.version)
        chainComplete = false

      // 链上出现以 bundle 为准的版本（恢复 / 克隆）即视为链断，回退全量
      if (chain.some(isBundleManifestVersion))
        chainComplete = false

      chainDepth = chain.filter(v => v.type === 'delta').length
      for (const version of chain) {
        for (const [path, entry] of Object.entries(version.files)) {
          if (local.files[path]?.hash !== entry.hash)
            pendingPullBytes += entry.size
        }
      }
    }
    catch {
      chainComplete = false
    }
  }

  const pullPlan = evaluatePullPlan({
    hasLocalBaseline: !!local,
    hasCompleteVersionChain: chainComplete,
    pendingPullBytes,
    deltaChainDepth: chainDepth,
  })

  // head 记录是全量对账的目标，取不到必须抛出（不再「取不到就跳过」）
  const headRecord = chain.length > 0 && chain[chain.length - 1]!.version === head.version
    ? chain[chain.length - 1]!
    : await api.getSyncVersion(browserId, head.version)
  const headFromBundle = isBundleManifestVersion(headRecord)

  if (!local || pullPlan.mode === 'full' || headFromBundle) {
    const bundleDir = join(browserDir, '..', 'bundles')
    await mkdir(bundleDir, { recursive: true })
    const tarPath = join(bundleDir, `${browserId}-pull.tar.gz`)
    const stagingDir = join(bundleDir, `${browserId}-pull-staging`)
    // bundle 为准的版本没有 manifest 可对账，bundle 必须正是 head 那一版；
    // 下载前后各查一次——下载与读标记不是同一个请求，只查一次挡不住中途被替换
    const assertBundleIsHead = async () => {
      const { bundleVersion } = await api.getSyncStatus(browserId)
      if (bundleVersion !== head.version) {
        throw new SyncIntegrityError(
          `Bundle belongs to version ${bundleVersion ?? 'unknown'}, not sync head ${head.version}`,
        )
      }
    }
    try {
      await rm(stagingDir, { recursive: true, force: true })
      await mkdir(stagingDir, { recursive: true })
      if (headFromBundle)
        await assertBundleIsHead()
      const ok = await sync.downloadBundle(browserId, tarPath)
      if (ok && headFromBundle)
        await assertBundleIsHead()
      if (ok) {
        // 先在暂存目录解包与对账，确认完整后再替换同步目录：任何一步失败时本地目录与影子不动
        await extractBundleTarGzip(tarPath, stagingDir)
      }
      else if (headFromBundle) {
        // bundle 为准的版本只有 bundle 这一份内容
        throw new SyncIntegrityError(`Bundle missing for sync head ${head.version}`)
      }
      // bundle 只是种子；client 版本以 head manifest 为准对账（bundle 缺失时从空目录全部下载）
      if (!headFromBundle)
        await reconcileToManifest(api, browserId, stagingDir, headRecord, head.version)

      // 从这里开始改动 browserDir；标记在影子落盘后才删除
      await writePullPending(browserDir, head.version)
      // bundle 为准时先清空同步范围内的本地文件（排除路径与缓存不动），再放入
      if (headFromBundle)
        await clearSyncScope(browserDir)
      await moveTreeInto(stagingDir, browserDir)
    }
    finally {
      await rm(tarPath, { force: true }).catch(() => {})
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    }

    // full pull 只覆盖/新增文件，需按 head 的 manifest 清掉本地旧文件，
    // 否则「保留云端」后本地增量仍会残留并在下次上传时带回。
    // bundle 为准的版本 files 不是权威 manifest，不能拿它 prune（否则清空 profile）。
    if (!headFromBundle)
      await pruneToManifest(browserDir, headRecord.files)

    // client 版本的影子用目标 manifest（磁盘已与之一致）；bundle 版本只能以磁盘为准
    const manifest = headFromBundle ? await buildBrowserManifest(browserDir) : headRecord.files
    await saveLocalSyncState(browserDir, {
      version: head.version,
      lastFullVersion: head.lastFullVersion,
      lastFullAt: head.lastFullAt,
      deltaBytesSinceLastFull: head.deltaBytesSinceLastFull,
      deltaCountSinceLastFull: head.deltaCountSinceLastFull,
      postponeFullDeltasRemaining: stored?.postponeFullDeltasRemaining ?? 0,
      files: manifest,
      updatedAt: head.updatedAt,
    })
    await clearPullPending(browserDir)
    // 本机换成了云端的版本，没提交的那份 storage-state 属于被覆盖的会话
    await clearPendingStorageState(browserDir)
    return 'full'
  }

  if (!local)
    return 'noop'

  if (chain.length === 0)
    chain = await collectVersionsToApply(api, browserId, local.version, head.version)

  // 落盘前先校验整条链的所有路径，任何越界都在动手前中止，避免半应用
  for (const version of chain) {
    for (const relPath of version.deleted)
      resolveInsideBrowserDir(browserDir, relPath)
    for (const relPath of Object.keys(version.files))
      resolveInsideBrowserDir(browserDir, relPath)
  }

  // 「是否跳过下载」与当前工作状态比较，而不是拉取前的影子——
  // 否则文件在链中途变回旧值（V2: X=h2 → V3: X=h1，本地 X=h1）时会停在 h2
  // 起点取磁盘而不是影子——未运行期间本地少了文件（杀软隔离、手工删除）时，
  // 以影子为起点会认为它「已是目标 hash」而跳过，随后影子按磁盘重建，下次 Stop 把删除推到云端
  const working: BrowserSyncVersion['files'] = await buildBrowserManifest(browserDir)
  // 增量链原地写入，中途失败会留下混合状态
  await writePullPending(browserDir, head.version)
  for (const version of chain) {
    for (const relPath of version.deleted) {
      // 排除路径（拉取标记、影子、本地缓存）不归云端记录管
      if (shouldExcludeBrowserSyncPath(relPath))
        continue
      await rm(resolveInsideBrowserDir(browserDir, relPath), { force: true }).catch(() => {})
      delete working[relPath]
    }

    for (const [relPath, entry] of Object.entries(version.files)) {
      // 同全量对账，排除路径不写回本机
      if (shouldExcludeBrowserSyncPath(relPath))
        continue
      if (working[relPath]?.hash === entry.hash)
        continue
      await downloadObjectInto(api, browserId, browserDir, relPath, entry.hash)
      working[relPath] = entry
    }
  }

  // chain 最后一个版本的 files 即完整目标 manifest；清掉本地多余文件后再落盘 state
  const lastVersion = chain.length > 0 ? chain[chain.length - 1] : null
  if (lastVersion)
    await pruneToManifest(browserDir, lastVersion.files)

  const manifest = await buildBrowserManifest(browserDir)
  // head 里被跳过的排除路径仍记进影子（与全量分支一致），下次上传的 deleted 才会带上它
  for (const [relPath, entry] of Object.entries(lastVersion?.files ?? {})) {
    if (shouldExcludeBrowserSyncPath(relPath))
      manifest[relPath] = entry
  }
  await saveLocalSyncState(browserDir, {
    version: head.version,
    lastFullVersion: head.lastFullVersion,
    lastFullAt: head.lastFullAt,
    deltaBytesSinceLastFull: head.deltaBytesSinceLastFull,
    deltaCountSinceLastFull: head.deltaCountSinceLastFull,
    postponeFullDeltasRemaining: local?.postponeFullDeltasRemaining ?? 0,
    files: manifest,
    updatedAt: head.updatedAt,
  })
  await clearPullPending(browserDir)
  await clearPendingStorageState(browserDir)
  return 'delta'
}
