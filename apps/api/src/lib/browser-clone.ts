import type {
  Browser,
  BrowserCloneInput,
  BrowserPlatform,
  BrowserSyncHead,
  BrowserSyncVersion,
} from '@mb-browser/shared'
import {
  cloneFromTagSlug,
  collectCloneTagIds,
  isBrowserPlatform,
  PLATFORM_TAG_SLUGS,
} from '@mb-browser/shared'
import type { AuthActor } from './browser-config.js'
import {
  capabilitiesForAccessRole,
  findActiveUserById,
  recordBrowserAccessAudit,
} from './browser-access.js'
import { rowToBrowser } from './browser-row.js'
import { ensureTagDefinitionBySlug, getTagsForBrowser, getTagsForBrowsers } from './browser-tags.js'
import { ensureBundleMatchesHead, withBrowserQuiesced } from './browser-snapshots.js'
import { purgeBrowserObjects } from './browser-purge.js'
import { insertSyncLog } from './sync-log.js'
import { assertTrialBrowserQuota, trialOwnerOf } from './trial.js'
import { assertTrialStorageQuota } from './trial-storage.js'
import {
  bundleKey,
  manifestKey,
  resolveBundleKey,
  storageStateKey,
  writeSyncHead,
  writeSyncVersion,
} from './sync-keys.js'
import type { ObjectStore } from '../ports/object-store.js'

async function assignCloneTags(
  db: D1Database,
  newBrowserId: string,
  sourceBrowserId: string,
  targetPlatform: BrowserPlatform,
): Promise<void> {
  const sourceTags = await getTagsForBrowser(db, sourceBrowserId)
  const platformTagId = await ensureTagDefinitionBySlug(
    db,
    PLATFORM_TAG_SLUGS[targetPlatform],
    `Platform: ${targetPlatform}`,
  )
  const cloneTagId = await ensureTagDefinitionBySlug(
    db,
    cloneFromTagSlug(sourceBrowserId),
    `Cloned from ${sourceBrowserId.slice(0, 8)}`,
  )
  const tagIds = collectCloneTagIds(sourceTags, platformTagId, cloneTagId)

  await db.prepare(
    'DELETE FROM browser_tag_assignments WHERE browser_id = ?',
  ).bind(newBrowserId).run()

  for (const tagId of tagIds) {
    await db.prepare(
      'INSERT INTO browser_tag_assignments (browser_id, tag_id) VALUES (?, ?)',
    ).bind(newBrowserId, tagId).run()
  }
}

export async function cloneBrowserFromSource(
  bucket: ObjectStore,
  db: D1Database,
  sourceBrowserId: string,
  input: BrowserCloneInput,
  actor: AuthActor,
  env?: Env,
): Promise<Browser> {
  const source = await db.prepare('SELECT * FROM browsers WHERE id = ?').bind(sourceBrowserId).first()
  if (!source)
    throw new Error('Source browser not found')

  const targetPlatform = input.targetPlatform && isBrowserPlatform(input.targetPlatform)
    ? input.targetPlatform
    : 'darwin'

  const newId = crypto.randomUUID()
  const storagePrefix = `browsers/${newId}/`
  const now = new Date().toISOString()
  const name = input.name?.trim() || `${source.name as string} (clone)`
  const sourceGroupId = (source.group_id as string | null) ?? null

  const copyConfig = input.copyConfig !== false

  // ADR-018：普通用户克隆归自己；Admin 默认继承源 owner，可显式指定 / 收回归池。
  let ownerUserId: string | null
  if (actor.role !== 'admin') {
    ownerUserId = actor.sub
  }
  else if (input.ownerUserId === undefined) {
    ownerUserId = (source.owner_user_id as string | null) ?? null
  }
  else if (input.ownerUserId === null) {
    ownerUserId = null
  }
  else {
    const target = await findActiveUserById(db, input.ownerUserId)
    if (!target)
      throw new Error('Owner user not found or inactive')
    ownerUserId = target.id
  }

  // ADR-023：新 Browser 的 owner 是试用账号时，数量与存储（复制的源 bundle 计入）都要在配额内
  await assertTrialBrowserQuota(db, ownerUserId)
  if (await trialOwnerOf(db, ownerUserId)) {
    const sourceBundle = await bucket.head(bundleKey(sourceBrowserId))
    await assertTrialStorageQuota(bucket, db, ownerUserId, { extraBytes: sourceBundle?.size ?? 0 })
  }

  // 分叉默认轮换指纹，避免同 seed 双活会话；显式 seed 优先
  const fingerprintSeed = input.fingerprintSeed !== undefined
    ? input.fingerprintSeed
    : input.rotateFingerprintSeed
      ? crypto.randomUUID()
      : (copyConfig ? source.fingerprint_seed : null)

  const destKey = bundleKey(newId)
  const versionId = crypto.randomUUID()
  // 从这里起任何一步失败都回滚（删 D1 行 + 清新前缀），不留下没有 head / bundle 的空壳 Browser
  let wrote = false
  try {
    // 复制期间以服务端身份持有源 Browser 的同步锁，并先确认 bundle 就是 head 的内容
    const copied = await withBrowserQuiesced(db, sourceBrowserId, 'clone', async () => {
      await ensureBundleMatchesHead(bucket, sourceBrowserId, env)
      const sourceKey = await resolveBundleKey(bucket, sourceBrowserId)
      if (!sourceKey)
        throw new Error('Source browser has no bundle in storage')
      const sourceObj = await bucket.get(sourceKey)
      if (!sourceObj)
        throw new Error('Source bundle missing in storage')

      wrote = true
      await bucket.put(destKey, sourceObj.body, {
        httpMetadata: { contentType: 'application/gzip' },
        customMetadata: { syncVersion: versionId },
      })

      // 复制 portable storageState（跨 OS 登录恢复依赖此对象，非密文 Cookies）
      let stateUpdatedAt: string | null = null
      const sourceStorageState = await bucket.get(storageStateKey(sourceBrowserId))
      if (sourceStorageState) {
        await bucket.put(storageStateKey(newId), sourceStorageState.body, {
          httpMetadata: { contentType: 'application/json' },
        })
        stateUpdatedAt = now
      }
      return { uploadedBytes: sourceObj.size ?? 0, storageStateUpdatedAt: stateUpdatedAt }
    })
    const { uploadedBytes, storageStateUpdatedAt } = copied

    const version: BrowserSyncVersion = {
      version: versionId,
      parentVersion: null,
      type: 'full',
      browserId: newId,
      lastFullVersion: versionId,
      lastFullAt: now,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      uploadedBytes,
      createdAt: now,
      files: {},
      deleted: [],
      // 内容以 bundle 为准，files 不是权威 manifest，客户端须走全量拉取
      manifestSource: 'bundle',
    }

    const head: BrowserSyncHead = {
      browserId: newId,
      version: versionId,
      type: 'full',
      lastFullVersion: versionId,
      lastFullAt: now,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      updatedAt: now,
    }

    await writeSyncVersion(bucket, newId, version)
    await writeSyncHead(bucket, head)

    await bucket.put(manifestKey(newId), JSON.stringify({
      browserId: newId,
      bundleKey: destKey,
      storageStateKey: storageStateKey(newId),
      bundleSize: uploadedBytes,
      bundleUpdatedAt: now,
      storageStateUpdatedAt,
      updatedAt: now,
    }), {
      httpMetadata: { contentType: 'application/json' },
    })

    // R2 全部就绪后才写 D1：列表里出现的克隆一定有 head 与 bundle
    await db.prepare(
      `INSERT INTO browsers (
        id, name, user_agent, fingerprint_seed, storage_prefix, notes, group_id, owner_user_id,
        proxy_server, proxy_username, proxy_password_enc, proxy_bypass,
        geo_mode, timezone, locale, geo_lookup_template_id, humanize, viewport_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      newId,
      name,
      copyConfig ? source.user_agent : null,
      fingerprintSeed,
      storagePrefix,
      null,
      sourceGroupId,
      ownerUserId,
      copyConfig ? source.proxy_server : null,
      copyConfig ? source.proxy_username : null,
      copyConfig ? source.proxy_password_enc : null,
      copyConfig ? source.proxy_bypass : null,
      copyConfig ? source.geo_mode : 'auto_lookup',
      copyConfig ? source.timezone : null,
      copyConfig ? source.locale : null,
      copyConfig ? source.geo_lookup_template_id : null,
      copyConfig ? source.humanize : 0,
      copyConfig ? source.viewport_json : null,
      now,
      now,
    ).run()

    // 克隆/分叉继承源 Browser 的使用级分享；新 owner 不再出现在 share 行。
    // 共享池（owner 为空）由 Admin 管理，不复制 share。
    if (ownerUserId) {
      await db.prepare(
        `INSERT INTO browser_shares (browser_id, user_id, granted_by_user_id, created_at)
         SELECT ?, s.user_id, ?, ?
         FROM browser_shares s
         WHERE s.browser_id = ? AND s.user_id != ?
       ON CONFLICT DO NOTHING`,
      ).bind(newId, actor.sub, now, sourceBrowserId, ownerUserId).run()
    }

    await assignCloneTags(db, newId, sourceBrowserId, targetPlatform)

    await insertSyncLog(
      db,
      newId,
      actor.sub,
      'browser_clone',
      `from_${sourceBrowserId}`,
    )

    await db.prepare(
      `INSERT INTO browser_metadata_audit (
        id, browser_id, browser_name, user_id, username, action, changed_fields_json,
        before_json, after_json, client, instance_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      newId,
      name,
      actor.sub,
      actor.username,
      'browser_clone',
      JSON.stringify(['tags', 'groupId', 'created']),
      JSON.stringify({ sourceBrowserId, groupId: sourceGroupId }),
      JSON.stringify({ sourceBrowserId, targetPlatform, name, groupId: sourceGroupId }),
      'admin',
      null,
      // 显式写 ISO 时间，与 access 审计 / sync_log 同一格式（列默认值是 `YYYY-MM-DD HH:MM:SS`）
      now,
    ).run()

    const row = await db.prepare(
      `SELECT b.*, g.name AS group_name, u.username AS owner_username
       FROM browsers b
       LEFT JOIN browser_groups g ON g.id = b.group_id
       LEFT JOIN users u ON u.id = b.owner_user_id
       WHERE b.id = ?`,
    ).bind(newId).first()
    const tagMap = await getTagsForBrowsers(db, [newId])
    const accessRole = actor.role === 'admin' ? 'admin' : 'owner'
    const ownerUsername = ((row as Record<string, unknown>).owner_username as string | null) ?? null

    await recordBrowserAccessAudit(db, {
      browserId: newId,
      browserName: name,
      action: 'clone',
      actorUserId: actor.sub,
      actorUsername: actor.username,
      fromUserId: null,
      fromUsername: null,
      toUserId: ownerUserId,
      toUsername: ownerUsername,
      details: {
        sourceBrowserId,
        sourceBrowserName: source.name as string,
        copyConfig,
        targetPlatform,
      },
    })

    return rowToBrowser(
      row as Record<string, unknown>,
      tagMap.get(newId) ?? [],
      null,
      {
        ownerUserId,
        ownerUsername,
        isPool: ownerUserId === null,
        accessRole,
        capabilities: capabilitiesForAccessRole(accessRole),
      },
    )
  }
  catch (err) {
    if (wrote)
      await rollbackClone(bucket, db, newId)
    throw err
  }
}

/** 克隆中途失败的清理。清理本身失败不掩盖原错误，残留对象由每日孤儿清扫兜底。 */
async function rollbackClone(bucket: ObjectStore, db: D1Database, newId: string): Promise<void> {
  // browser_shares / browser_tag_assignments / sync_log 随 browsers 行级联删除
  await db.prepare('DELETE FROM browsers WHERE id = ?').bind(newId).run().catch(() => {})
  await purgeBrowserObjects(bucket, newId).catch(() => {})
}
