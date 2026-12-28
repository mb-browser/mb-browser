import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { BrowserSyncHead, BrowserSyncVersion, SyncFailureReport } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { createSnapshotFromCurrentBundle } from '../lib/browser-snapshots.js'
import { gcOrphanSyncObjects, pruneOldVersionManifests } from '../lib/sync-gc.js'
import { materializeFromHead, type MaterializeResult } from '../lib/sync-materialize.js'
import { apiLogger } from '../lib/logger.js'
import {
  bundleKey,
  bundleStagingKey,
  readSyncHead,
  readSyncHeadWithEtag,
  storageStateStagingKey,
  syncObjectKey,
  syncVersionKey,
  writeSyncHeadCas,
  writeSyncVersion,
} from '../lib/sync-keys.js'
import {
  cleanupStaleStaging,
  deleteStagingBundle,
  deleteStagingStorageState,
  promoteStagingBundle,
  promoteStagingStorageState,
} from '../lib/bundle-staging.js'
import { ensureSyncLockHolder } from '../lib/sync-lock-holder.js'
import { isSyncLockRevoked } from '../lib/sync-lock-revocations.js'
import { insertSyncLog } from '../lib/sync-log.js'
import { buildBrowserSyncStatus } from '../lib/sync-status.js'
import { checkSyncPushStorage, validateSyncPush, validateSyncPushPayload } from '../lib/sync-push.js'
import {
  clearSyncFailureAlert,
  normalizeSyncFailurePhase,
  recordSyncFailure,
  SYNC_FAIL_REPORT_MAX,
  SYNC_FAIL_REPORT_WINDOW_MS,
} from '../lib/sync-failures.js'
import { consumeD1Bucket } from '../lib/rate-limit.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { TrialLimitError } from '../lib/trial.js'
import { assertTrialStorageQuota } from '../lib/trial-storage.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const browserSyncRouter = new Hono<AppEnv>()

// ADR-018：同步接口随「使用」权限授予（共享池 / 分享用户可同步）。
const guardUse: MiddlewareHandler<AppEnv> = async (c, next) => {
  const browserId = c.req.param('id')
  if (!browserId)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  await next()
}
browserSyncRouter.use('/:id/sync/*', guardUse)

browserSyncRouter.get('/:id/sync/status', async (c) => {
  const browserId = c.req.param('id')
  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  const status = await buildBrowserSyncStatus(c.env.STORAGE, browserId)
  return c.json(status)
})

browserSyncRouter.post('/:id/sync/fail', async (c) => {
  const browserId = c.req.param('id')
  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  // 按 (Browser, 用户) 限流，超出的上报不落库也不参与告警计数
  const decision = await consumeD1Bucket(
    c.env.DB,
    `sync-fail:${browserId}:${c.get('authUser')?.sub ?? 'unknown'}`,
    Date.now(),
    SYNC_FAIL_REPORT_WINDOW_MS,
    SYNC_FAIL_REPORT_MAX,
  )
  if (!decision.allowed) {
    c.header('Retry-After', String(decision.retryAfterSeconds))
    return apiError(c, 429, 'rate_limited', 'Too many sync failure reports; try again later')
  }

  const body = await c.req.json<Partial<SyncFailureReport>>().catch(() => null)
  const result = await recordSyncFailure(c.env.DB, c.env, {
    browserId,
    instanceId: c.req.header('X-Instance-Id') ?? 'unknown',
    phase: normalizeSyncFailurePhase(body?.phase),
    message: typeof body?.message === 'string' ? body.message : '',
  })
  return c.json(result)
})

browserSyncRouter.get('/:id/sync/head', async (c) => {
  const browserId = c.req.param('id')
  const head = await readSyncHead(c.env.STORAGE, browserId)
  if (!head)
    return c.json({ error: 'Sync head not found' }, 404)
  return c.json(head)
})

browserSyncRouter.get('/:id/sync/versions/:versionId', async (c) => {
  const browserId = c.req.param('id')
  const versionId = c.req.param('versionId')
  const obj = await c.env.STORAGE.get(`browsers/${browserId}/sync/versions/${versionId}.json`)
  if (!obj)
    return c.json({ error: 'Version not found' }, 404)
  return c.json(await obj.json() as BrowserSyncVersion)
})

browserSyncRouter.get('/:id/sync/objects/:hash', async (c) => {
  const browserId = c.req.param('id')
  const hash = c.req.param('hash')
  if (!/^[a-f0-9]{64}$/i.test(hash))
    return c.json({ error: 'Invalid object hash' }, 400)

  const obj = await c.env.STORAGE.get(syncObjectKey(browserId, hash.toLowerCase()))
  if (!obj)
    return c.json({ error: 'Object not found' }, 404)

  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, no-store',
    },
  })
})

/**
 * 写同步数据要求调用方持有未过期的锁；返回 null 表示通过。
 * 无人持锁时为调用方隐式获取（见 ensureSyncLockHolder）。
 */
async function requireLockHolder(c: Context<AppEnv>, browserId: string): Promise<Response | null> {
  const instanceId = c.req.header('X-Instance-Id')
  if (await ensureSyncLockHolder(c.env.DB, browserId, instanceId, c.get('authUser')?.sub))
    return null
  // 被管理员吊销的实例拿终态错误码，客户端不必等到下一次续期才知道
  if (instanceId && await isSyncLockRevoked(c.env.DB, browserId, instanceId))
    return apiError(c, 409, 'lock_revoked', 'Lock was revoked by an administrator')
  return apiError(c, 409, 'lock_not_held', 'Sync lock is not held by this instance')
}

browserSyncRouter.put('/:id/sync/objects/:hash', async (c) => {
  const browserId = c.req.param('id')
  const hash = c.req.param('hash').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(hash))
    return c.json({ error: 'Invalid object hash' }, 400)
  const denied = await requireLockHolder(c, browserId)
  if (denied)
    return denied

  const body = await c.req.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', body)
  const computed = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
  if (computed !== hash)
    return c.json({ error: 'Hash mismatch' }, 400)

  // D1：已存在也重新 put，刷新 uploaded，避免复用一个即将被 GC 回收的孤儿对象
  await c.env.STORAGE.put(syncObjectKey(browserId, hash), body, {
    httpMetadata: { contentType: 'application/octet-stream' },
  })

  return c.json({ ok: true, hash })
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** 全量上传第一阶段（worker_proxy 模式）；直连模式用 upload-credentials 预签同名对象。 */
browserSyncRouter.put('/:id/sync/bundle-staging/:versionId', async (c) => {
  const browserId = c.req.param('id')
  const versionId = c.req.param('versionId')
  if (!UUID_RE.test(versionId))
    return apiError(c, 400, 'invalid_body', 'versionId must be a UUID')
  const denied = await requireLockHolder(c, browserId)
  if (denied)
    return denied
  // 全量包可能有数 GB：直接把请求流交给存储，不在内存里整包缓冲。
  // R2 要求流有已知长度——客户端总是带 Content-Length（core 以 Blob 上传）
  const stored = await c.env.STORAGE.put(bundleStagingKey(browserId, versionId), c.req.raw.body ?? new ArrayBuffer(0), {
    httpMetadata: { contentType: 'application/gzip' },
  })
  return c.json({ ok: true, size: stored?.size ?? 0 })
})

/**
 * 随版本暂存的 storage-state（worker_proxy 模式；直连模式预签同名对象）。
 * 只有 push 成功才会提升为正式 storage-state.json：push 被拒（冲突后用户选「保留云端」）时
 * 云端的 profile 与 storage-state 仍属于同一个会话。
 */
browserSyncRouter.put('/:id/sync/storage-state-staging/:versionId', async (c) => {
  const browserId = c.req.param('id')
  const versionId = c.req.param('versionId')
  if (!UUID_RE.test(versionId))
    return apiError(c, 400, 'invalid_body', 'versionId must be a UUID')
  const denied = await requireLockHolder(c, browserId)
  if (denied)
    return denied
  const body = await c.req.text()
  try {
    JSON.parse(body)
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'storage state must be JSON')
  }
  await c.env.STORAGE.put(storageStateStagingKey(browserId, versionId), body, {
    httpMetadata: { contentType: 'application/json' },
  })
  return c.json({ ok: true })
})

/** 每一步独立 try/catch，一步失败不阻断后续（尤其不能跳过 prune / GC）。 */
async function step(name: string, browserId: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  }
  catch (err) {
    apiLogger.error(LOG_EVENTS.syncPostPushStepFail, 'post-push step failed', { phase: name, browserId, err })
  }
}

async function runPostPushTasks(
  env: Env,
  ctx: {
    browserId: string
    instanceId: string
    version: BrowserSyncVersion
    force: boolean
    previousHead: string | null
    /** 本次 full push 提升的暂存 bundle 大小（没有暂存或提升失败时为 null） */
    promotedBundleSize: number | null
  },
): Promise<void> {
  const { browserId, instanceId, version, force, previousHead, promotedBundleSize } = ctx
  const bucket = env.STORAGE

  await step('sync_log', browserId, async () => {
    await insertSyncLog(env.DB, browserId, instanceId, 'upload', `sync_${version.type}_v${version.version}`)
    if (force)
      await insertSyncLog(env.DB, browserId, instanceId, 'conflict_overwrite', `prev=${previousHead ?? 'none'} new=${version.version}`)
    // 上传成功即打断连续失败序列，下一次连续失败可再次告警
    await clearSyncFailureAlert(env.DB, browserId)
  })

  // prune / GC / 暂存清理排在物化之前。物化是唯一可能把 isolate 拖到内存或时限上限的步骤，
  // isolate 被杀时 try/catch 与 finally 都不执行，排在它后面的步骤会一起丢
  await step('prune', browserId, () => pruneOldVersionManifests(bucket, browserId))
  await step('gc', browserId, () => gcOrphanSyncObjects(bucket, browserId))
  await step('staging_cleanup', browserId, () => cleanupStaleStaging(bucket, browserId))

  if (version.type === 'delta') {
    let materialized: MaterializeResult | null = null
    await step('materialize', browserId, async () => {
      try {
        materialized = await materializeFromHead(bucket, browserId, version.version, env)
      }
      finally {
        // logger + notifyAlert 在 sync-materialize；此处写 sync_log 供 metrics 与 Admin「bundle 落后」
        const result = materialized as MaterializeResult | null
        // superseded 是 head 已被恢复 / 新 push 推进后的主动放弃，不算失败
        if (!result?.ok && result?.reason !== 'superseded') {
          const detail = result?.reason
            ? `${result.reason}${result.missingCount ? `:${result.missingCount}` : ''}`
            : 'exception'
          await insertSyncLog(env.DB, browserId, instanceId, 'materialize_fail', detail)
        }
      }
    })
    const result = materialized as MaterializeResult | null
    if (result?.ok) {
      await step('snapshot', browserId, () => createSnapshotFromCurrentBundle(
        bucket,
        env.DB,
        browserId,
        bundleKey(browserId),
        instanceId,
        result.bundleSize,
      ))
    }
  }

  if (version.type === 'full' && promotedBundleSize !== null) {
    await step('snapshot', browserId, () => createSnapshotFromCurrentBundle(
      bucket,
      env.DB,
      browserId,
      bundleKey(browserId),
      instanceId,
      promotedBundleSize,
    ))
  }
}

browserSyncRouter.post('/:id/sync/push', async (c) => {
  const browserId = c.req.param('id')
  const instanceId = c.req.header('X-Instance-Id') ?? 'unknown'
  const bucket = c.env.STORAGE

  // 路径 / hash / size / version id 的运行时校验，防止推送含 ../ 的版本记录
  const parsed = validateSyncPushPayload(await parseJsonObject<object>(c), browserId)
  if (!parsed.ok)
    return apiError(c, parsed.status, parsed.code, parsed.error)
  const version = parsed.version
  // 持锁者的 push 被拒时删掉该版本的暂存 bundle（没有暂存时是空操作）
  const discardStaging = async () => {
    await deleteStagingBundle(bucket, browserId, version.version).catch(() => {})
    await deleteStagingStorageState(bucket, browserId, version.version).catch(() => {})
  }

  const browser = await c.env.DB.prepare('SELECT id, owner_user_id FROM browsers WHERE id = ?').bind(browserId).first<{ id: string, owner_user_id: string | null }>()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  // 未持锁的请求不清理暂存——version id 来自请求体，否则任何有「使用」权限的人
  // 都能删掉持锁者正在上传的那份
  const denied = await requireLockHolder(c, browserId)
  if (denied)
    return denied

  const current = await readSyncHeadWithEtag(bucket, browserId)
  const currentHead = current?.head ?? null

  // ?force=1 仅接受 full，跳过 parent 校验并记 conflict_overwrite；
  // force 不跳过并发保护，同样走下面的 CAS
  const force = c.req.query('force') === '1'
  // 客户端重试的 push——同一版本已经生效（首个请求成功但响应丢失）。幂等返回成功，
  // 也不能清理暂存：首个请求可能正在提升它
  if (currentHead?.version === version.version)
    return c.json({ ok: true, head: currentHead })
  const check = validateSyncPush(version, currentHead, force)
  if (!check.ok) {
    await discardStaging()
    return c.json({
      error: check.error,
      code: check.code,
      headVersion: check.headVersion,
    }, check.status)
  }

  const storageCheck = await checkSyncPushStorage(bucket, browserId, version)
  if (!storageCheck.ok) {
    await discardStaging()
    return apiError(c, storageCheck.status, storageCheck.code, storageCheck.error)
  }

  // ADR-023：owner 是试用账号时按「提交后」的存储量校验（R2 记录的对象大小，见 trial-storage.ts）。
  // 谁推送不重要——共享给别人用的试用 Browser 同样算在 owner 名下。
  try {
    await assertTrialStorageQuota(bucket, c.env.DB, browser.owner_user_id, {
      projection: {
        browserId,
        files: version.files,
        stagedBundleKey: version.type === 'full' ? bundleStagingKey(browserId, version.version) : undefined,
      },
    })
  }
  catch (err) {
    if (err instanceof TrialLimitError) {
      await discardStaging()
      return apiError(c, 403, err.code, err.message, err.details)
    }
    throw err
  }

  // 不信任客户端时钟：版本时间以服务端为准（GC 排序依赖它）
  version.createdAt = new Date().toISOString()
  // 条件写。预检之后若有同 id 的并发请求先写入，这里不覆盖、也不清理
  // （版本 JSON 与暂存都可能属于那个请求）
  if (!await writeSyncVersion(bucket, browserId, version, { onlyIfAbsent: true }))
    return apiError(c, 400, 'invalid_body', 'Version already exists')

  const head: BrowserSyncHead = {
    browserId,
    version: version.version,
    type: version.type,
    lastFullVersion: version.lastFullVersion,
    lastFullAt: version.lastFullAt,
    deltaBytesSinceLastFull: version.deltaBytesSinceLastFull,
    deltaCountSinceLastFull: version.deltaCountSinceLastFull,
    updatedAt: version.createdAt,
  }
  // head 条件写——读到 head 之后若有别人先推进，CAS 失败，本次版本作废
  if (!await writeSyncHeadCas(bucket, head, current?.etag ?? null)) {
    // 走到这里版本 JSON 一定是本请求写的（上面的条件写成功）
    await bucket.delete(syncVersionKey(browserId, version.version)).catch(() => {})
    await discardStaging()
    const latest = await readSyncHead(bucket, browserId).catch(() => null)
    apiLogger.warn(LOG_EVENTS.syncPushCasConflict, 'sync head moved during push', {
      browserId,
      version: version.version,
      headVersion: latest?.version ?? null,
    })
    return c.json({
      error: 'Sync head changed concurrently',
      code: 'sync_conflict',
      headVersion: latest?.version ?? null,
    }, 409)
  }

  // full push 成功后提升暂存 bundle。失败不回滚 head（版本已生效），
  // 客户端全量拉取时会按 head manifest 对账，所以 bundle 落后仍安全
  let promotedBundleSize: number | null = null
  if (version.type === 'full') {
    try {
      promotedBundleSize = (await promoteStagingBundle(bucket, browserId, version.version))?.bundleSize ?? null
    }
    catch (err) {
      apiLogger.error(LOG_EVENTS.syncBundlePromoteFail, 'failed to promote staging bundle', { browserId, version: version.version, err })
    }
  }

  // storage-state 随版本生效。失败不回滚 head（与 bundle 提升一致），正式对象保持上一版
  try {
    await promoteStagingStorageState(bucket, browserId, version.version)
  }
  catch (err) {
    apiLogger.error(LOG_EVENTS.syncBundlePromoteFail, 'failed to promote staging storage state', { browserId, version: version.version, err })
  }

  c.executionCtx.waitUntil(runPostPushTasks(c.env, {
    browserId,
    instanceId,
    version,
    force,
    previousHead: currentHead?.version ?? null,
    promotedBundleSize,
  }))

  return c.json({ ok: true, head })
})
