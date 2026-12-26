import type {
  BrowserManifest,
  BrowserSyncHead,
  BrowserSyncStatus,
  BrowserSyncVersion,
  SyncLock,
} from '@mb-browser/shared'
import { randomUUID } from 'node:crypto'
import { ApiHttpError } from '../api/client.js'

/** 假服务端可拦截的请求种类（注入失败 / 延迟用）。 */
export type SyncRequestKind
  = | 'acquireLock'
    | 'renewLock'
    | 'releaseLock'
    | 'getHead'
    | 'getVersion'
    | 'push'
    /** push 已通过校验、尚未写 head：在这里延迟可构造「读 head 之后被别人推进」的交错 */
    | 'pushCommit'
    | 'uploadObject'
    | 'downloadObject'
    | 'uploadStaging'
    | 'uploadBundle'
    | 'downloadBundle'

export interface SyncFaultOptions {
  /** 只匹配该 Browser；省略则匹配全部。 */
  browserId?: string
  /** 从注册起第几次匹配的请求触发（1 起，默认 1）。 */
  nth?: number
  /** 触发后是否保留（默认一次性）。 */
  persistent?: boolean
}

interface SyncFault {
  kind: SyncRequestKind
  browserId?: string
  nth: number
  persistent: boolean
  seen: number
  action: () => Promise<void> | void
}

/** 测试里所有请求共用的调用方用户（真实服务端取自 JWT）。 */
export const TEST_SYNC_USER_ID = 'test-user'

function conflict(message: string, headVersion?: string): ApiHttpError {
  return new ApiHttpError(409, message, 'sync_conflict', { error: message, code: 'sync_conflict', headVersion })
}

/**
 * core 单测用的假同步服务端。语义对齐 apps/api 的 sync.ts / browser-sync.ts：
 * 锁互斥与过期、写入要求持锁（无人持锁时隐式获取）、push 的 parent / CAS / 对象存在性校验。
 * 不模拟的部分：stale 心跳抢锁（用 dropLock 代替）、delta 物化 bundle、GC。
 */
export class InMemorySyncStore {
  private locks = new Map<string, SyncLock & { holderUserId: string }>()
  private heads = new Map<string, BrowserSyncHead>()
  private versions = new Map<string, BrowserSyncVersion>()
  private objects = new Map<string, Uint8Array>()
  private bundles = new Map<string, Uint8Array>()
  /** bundle 对应的同步版本（R2 customMetadata.syncVersion）；直接覆盖写入的 bundle 没有标记。 */
  private bundleVersions = new Map<string, string | null>()
  /** `browserId:versionId` → 暂存 bundle，push 成功后提升 */
  private stagingBundles = new Map<string, Uint8Array>()
  private stagingStorageStates = new Map<string, unknown>()
  private storageStates = new Map<string, unknown>()
  private clockOffsetMs = 0
  private faults: SyncFault[] = []

  // ---- 可控时钟 ----

  /** 服务端时间；叠加在 Date.now() 上，所以也跟随 vitest 的 fake timers。 */
  now(): number {
    return Date.now() + this.clockOffsetMs
  }

  /** 只拨快服务端时钟（客户端定时器不动）：模拟休眠 / 断网后锁已过期。 */
  advanceClock(ms: number): void {
    this.clockOffsetMs += ms
  }

  // ---- 注入点 ----

  /** 在第 nth 次匹配的请求执行前运行 action：抛错即该请求失败，返回 Promise 即延迟。 */
  injectFault(kind: SyncRequestKind, action: () => Promise<void> | void, options: SyncFaultOptions = {}): void {
    this.faults.push({
      kind,
      browserId: options.browserId,
      nth: options.nth ?? 1,
      persistent: options.persistent === true,
      seen: 0,
      action,
    })
  }

  /** 让第 nth 次请求失败（默认抛普通 Error，等同网络错误）。 */
  failNth(kind: SyncRequestKind, nth: number, error: Error = new Error(`injected ${kind} failure`), browserId?: string): void {
    this.injectFault(kind, () => {
      throw error
    }, { nth, browserId })
  }

  /** 让第 nth 次请求等到 gate 完成后再执行。 */
  delayNth(kind: SyncRequestKind, nth: number, gate: Promise<unknown> | number, browserId?: string): void {
    this.injectFault(kind, async () => {
      if (typeof gate === 'number')
        await new Promise(resolve => setTimeout(resolve, gate))
      else
        await gate
    }, { nth, browserId })
  }

  clearFaults(): void {
    this.faults = []
  }

  /** mock API 在每次请求落到 store 之前调用。 */
  async intercept(kind: SyncRequestKind, browserId: string): Promise<void> {
    const due: SyncFault[] = []
    for (const fault of this.faults) {
      if (fault.kind !== kind || (fault.browserId && fault.browserId !== browserId))
        continue
      fault.seen++
      if (fault.persistent ? fault.seen >= fault.nth : fault.seen === fault.nth)
        due.push(fault)
    }
    this.faults = this.faults.filter(f => f.persistent || !due.includes(f))
    for (const fault of due)
      await fault.action()
  }

  // ---- 锁 ----

  private activeLock(browserId: string): (SyncLock & { holderUserId: string }) | null {
    const lock = this.locks.get(browserId)
    if (!lock || Date.parse(lock.expiresAt) <= this.now())
      return null
    return lock
  }

  private writeLock(browserId: string, instanceId: string, ttlSeconds: number, userId: string): SyncLock {
    const now = this.now()
    const lock = {
      browserId,
      holderInstanceId: instanceId,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
      holderUserId: userId,
    }
    this.locks.set(browserId, lock)
    return this.publicLock(lock)
  }

  private publicLock(lock: SyncLock): SyncLock {
    return {
      browserId: lock.browserId,
      holderInstanceId: lock.holderInstanceId,
      acquiredAt: lock.acquiredAt,
      expiresAt: lock.expiresAt,
    }
  }

  /** 他人持有且未过期 → 409 lock_held；过期或本实例重入 → 覆盖。 */
  acquireLock(browserId: string, instanceId: string, ttlSeconds: number, userId = TEST_SYNC_USER_ID): SyncLock {
    const active = this.activeLock(browserId)
    if (active && (active.holderInstanceId !== instanceId || active.holderUserId !== userId)) {
      throw new ApiHttpError(409, 'Lock held by another instance', 'lock_held', {
        error: 'Lock held by another instance',
        code: 'lock_held',
        lock: this.publicLock(active),
      })
    }
    return this.writeLock(browserId, instanceId, ttlSeconds, userId)
  }

  releaseLock(browserId: string, instanceId: string, userId = TEST_SYNC_USER_ID): boolean {
    const lock = this.locks.get(browserId)
    if (!lock)
      return false
    if (lock.holderInstanceId !== instanceId || lock.holderUserId !== userId)
      throw new ApiHttpError(403, 'Not lock holder')
    this.locks.delete(browserId)
    return true
  }

  /** 原始锁行（含已过期的）；测试断言用。 */
  getLock(browserId: string): SyncLock | null {
    const lock = this.locks.get(browserId)
    return lock ? this.publicLock(lock) : null
  }

  /**
   * 仅续期：行不存在或持有者不符时返回 null（mock API 转成 409 lock_lost）。
   * 行仍属调用方时即使已过期也续期成功——没有别人拿走它。
   */
  renewLock(browserId: string, instanceId: string, ttlSeconds: number, userId = TEST_SYNC_USER_ID): SyncLock | null {
    const lock = this.locks.get(browserId)
    if (!lock || lock.holderInstanceId !== instanceId || lock.holderUserId !== userId)
      return null
    const renewed = {
      ...lock,
      expiresAt: new Date(this.now() + ttlSeconds * 1000).toISOString(),
    }
    this.locks.set(browserId, renewed)
    return this.publicLock(renewed)
  }

  /** 测试辅助：模拟被接管 / Admin 强制释放。 */
  dropLock(browserId: string): void {
    this.locks.delete(browserId)
  }

  /**
   * 写同步数据的前置检查：调用方持有未过期的锁 → 通过；
   * 当前无人持有未过期的锁 → 为调用方隐式获取；他人持有或缺实例 id → 409 lock_not_held。
   */
  requireLockHolder(browserId: string, instanceId: string | undefined, userId = TEST_SYNC_USER_ID): void {
    const deny = () => new ApiHttpError(409, 'Sync lock is not held by this instance', 'lock_not_held')
    if (!instanceId)
      throw deny()
    const active = this.activeLock(browserId)
    if (!active) {
      this.writeLock(browserId, instanceId, 600, userId)
      return
    }
    if (active.holderInstanceId !== instanceId || active.holderUserId !== userId)
      throw deny()
  }

  // ---- 对象 / bundle ----

  objectKey(browserId: string, hash: string): string {
    return `${browserId}:${hash}`
  }

  /** 直接写对象（测试种数据，不校验锁）。 */
  putObject(browserId: string, hash: string, data: Uint8Array): void {
    this.objects.set(this.objectKey(browserId, hash), data)
  }

  /** 客户端路径：要求持锁。 */
  putObjectAs(instanceId: string | undefined, browserId: string, hash: string, data: Uint8Array): void {
    this.requireLockHolder(browserId, instanceId)
    this.putObject(browserId, hash, data)
  }

  getObject(browserId: string, hash: string): Uint8Array | null {
    return this.objects.get(this.objectKey(browserId, hash)) ?? null
  }

  /** 测试辅助：模拟对象被 GC / 丢失。 */
  deleteObject(browserId: string, hash: string): void {
    this.objects.delete(this.objectKey(browserId, hash))
  }

  /** 直接写 bundle（测试种数据，不校验锁）；syncVersion 省略表示没有版本标记。 */
  putBundle(browserId: string, data: Uint8Array, syncVersion: string | null = null): BrowserManifest {
    this.bundles.set(browserId, data)
    this.bundleVersions.set(browserId, syncVersion)
    const now = new Date(this.now()).toISOString()
    return {
      browserId,
      bundleKey: `browsers/${browserId}/bundle.tar.gz`,
      storageStateKey: `browsers/${browserId}/storage-state.json`,
      bundleSize: data.byteLength,
      bundleUpdatedAt: now,
      storageStateUpdatedAt: null,
      updatedAt: now,
    }
  }

  /** 客户端路径（旧的直接覆盖 bundle）：要求持锁。 */
  putBundleAs(instanceId: string | undefined, browserId: string, data: Uint8Array): BrowserManifest {
    this.requireLockHolder(browserId, instanceId)
    return this.putBundle(browserId, data)
  }

  getBundle(browserId: string): Uint8Array | null {
    return this.bundles.get(browserId) ?? null
  }

  putStorageState(browserId: string, data: unknown): void {
    this.storageStates.set(browserId, data)
  }

  getStorageState(browserId: string): unknown | null {
    return this.storageStates.get(browserId) ?? null
  }

  /** 随版本暂存的 storage-state，要求持锁；push 成功才提升。 */
  putStagingStorageStateAs(instanceId: string | undefined, browserId: string, versionId: string, data: unknown): void {
    this.requireLockHolder(browserId, instanceId)
    this.stagingStorageStates.set(`${browserId}:${versionId}`, data)
  }

  /** 直接写暂存 bundle（不校验锁）。 */
  putStagingBundle(browserId: string, versionId: string, data: Uint8Array): void {
    this.stagingBundles.set(`${browserId}:${versionId}`, data)
  }

  /** 客户端路径：要求持锁。 */
  putStagingBundleAs(instanceId: string | undefined, browserId: string, versionId: string, data: Uint8Array): void {
    this.requireLockHolder(browserId, instanceId)
    this.putStagingBundle(browserId, versionId, data)
  }

  hasStagingBundle(browserId: string, versionId: string): boolean {
    return this.stagingBundles.has(`${browserId}:${versionId}`)
  }

  // ---- push ----

  /** 与服务端 validateSyncPush 一致的 parent / type 校验。 */
  private validatePush(version: BrowserSyncVersion, current: BrowserSyncHead | null, force: boolean): void {
    const type = version.type as string
    if (type !== 'full' && type !== 'delta')
      throw new ApiHttpError(400, `Unsupported version type: ${type}`)
    if (force) {
      if (type !== 'full')
        throw new ApiHttpError(400, 'Force push requires a full version')
      return
    }
    if (type === 'delta' && !current)
      throw conflict('Cannot push delta without existing head')
    if (current && version.parentVersion !== current.version)
      throw conflict('parentVersion does not match head', current.version)
  }

  private commitHead(version: BrowserSyncVersion): BrowserSyncHead {
    const stagingKey = `${version.browserId}:${version.version}`
    const staged = this.stagingBundles.get(stagingKey)
    if (version.type === 'full' && staged) {
      this.putBundle(version.browserId, staged, version.version)
      this.stagingBundles.delete(stagingKey)
    }
    if (this.stagingStorageStates.has(stagingKey)) {
      this.storageStates.set(version.browserId, this.stagingStorageStates.get(stagingKey))
      this.stagingStorageStates.delete(stagingKey)
    }

    this.versions.set(stagingKey, version)
    const head: BrowserSyncHead = {
      browserId: version.browserId,
      version: version.version,
      type: version.type,
      lastFullVersion: version.lastFullVersion,
      lastFullAt: version.lastFullAt,
      deltaBytesSinceLastFull: version.deltaBytesSinceLastFull,
      deltaCountSinceLastFull: version.deltaCountSinceLastFull,
      updatedAt: version.createdAt,
    }
    this.heads.set(version.browserId, head)
    return head
  }

  /**
   * 直接写入一个版本并推进 head（测试种数据 / 模拟另一端已推送）：
   * 只做 parent / type 校验，不要求持锁、不检查对象是否存在。
   */
  pushVersion(version: BrowserSyncVersion, options?: { force?: boolean }): BrowserSyncHead {
    const current = this.heads.get(version.browserId) ?? null
    try {
      this.validatePush(version, current, options?.force === true)
    }
    catch (err) {
      this.stagingBundles.delete(`${version.browserId}:${version.version}`)
      this.stagingStorageStates.delete(`${version.browserId}:${version.version}`)
      throw err
    }
    return this.commitHead(version)
  }

  /**
   * 客户端 push 的第一阶段：持锁、parent / type、版本号未被占用、delta 引用的新对象已上传。
   * 返回读到的 head 版本，供 commitPush 做 CAS。任何拒绝都丢弃该版本的暂存 bundle。
   */
  preparePush(
    instanceId: string | undefined,
    version: BrowserSyncVersion,
    options?: { force?: boolean },
  ): { expectedHead: string | null } {
    const { browserId } = version
    const stagingKey = `${browserId}:${version.version}`
    try {
      this.requireLockHolder(browserId, instanceId)
      const current = this.heads.get(browserId) ?? null
      this.validatePush(version, current, options?.force === true)

      if (this.versions.has(stagingKey))
        throw new ApiHttpError(400, 'Version already exists', 'invalid_body')

      if (version.type === 'delta') {
        const parentFiles = version.parentVersion
          ? (this.versions.get(`${browserId}:${version.parentVersion}`)?.files ?? {})
          : {}
        for (const [path, entry] of Object.entries(version.files)) {
          if (parentFiles[path]?.hash === entry.hash)
            continue
          if (!this.objects.has(this.objectKey(browserId, entry.hash)))
            throw new ApiHttpError(400, `Sync object missing: ${entry.hash}`, 'sync_object_missing')
        }
      }
      return { expectedHead: current?.version ?? null }
    }
    catch (err) {
      this.stagingBundles.delete(stagingKey)
      throw err
    }
  }

  /** 客户端 push 的第二阶段：head 仍是 prepare 时读到的那个才推进（CAS），否则 409 sync_conflict。 */
  commitPush(version: BrowserSyncVersion, expectedHead: string | null): BrowserSyncHead {
    const latest = this.heads.get(version.browserId)?.version ?? null
    if (latest !== expectedHead) {
      this.stagingBundles.delete(`${version.browserId}:${version.version}`)
      throw conflict('Sync head changed concurrently', latest ?? undefined)
    }
    // 服务端不信任客户端时钟
    return this.commitHead({ ...version, createdAt: new Date(this.now()).toISOString() })
  }

  /**
   * 服务端克隆（browser-clone.ts）：复制源 bundle，新 Browser 的 head 是一条以 bundle 为准的 full 版本。
   * 源没有 bundle 时不建 head。
   */
  cloneBrowser(sourceBrowserId: string, newBrowserId: string): void {
    const bundle = this.bundles.get(sourceBrowserId)
    if (!bundle)
      return
    const versionId = randomUUID()
    this.putBundle(newBrowserId, new Uint8Array(bundle), versionId)
    const storageState = this.storageStates.get(sourceBrowserId)
    if (storageState !== undefined)
      this.storageStates.set(newBrowserId, storageState)
    const now = new Date(this.now()).toISOString()
    this.commitHead({
      version: versionId,
      parentVersion: null,
      type: 'full',
      browserId: newBrowserId,
      lastFullVersion: versionId,
      lastFullAt: now,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      uploadedBytes: bundle.byteLength,
      createdAt: now,
      files: {},
      deleted: [],
      manifestSource: 'bundle',
    })
  }

  getHead(browserId: string): BrowserSyncHead | null {
    return this.heads.get(browserId) ?? null
  }

  getVersion(browserId: string, versionId: string): BrowserSyncVersion | null {
    return this.versions.get(`${browserId}:${versionId}`) ?? null
  }

  getSyncStatus(browserId: string): BrowserSyncStatus {
    const head = this.getHead(browserId)
    const bundle = this.getBundle(browserId)
    const bundleVersion = bundle ? (this.bundleVersions.get(browserId) ?? null) : null
    let objectCount = 0
    let versionCount = 0

    for (const key of this.objects.keys()) {
      if (key.startsWith(`${browserId}:`))
        objectCount++
    }
    for (const key of this.versions.keys()) {
      if (key.startsWith(`${browserId}:`))
        versionCount++
    }

    return {
      browserId,
      head,
      bundleSize: bundle?.byteLength ?? null,
      bundleUpdatedAt: bundle ? new Date().toISOString() : null,
      objectCount,
      versionCount,
      materialized: bundle != null,
      bundleVersion,
      bundleStale: head != null && bundleVersion != null && bundleVersion !== head.version,
    }
  }
}
