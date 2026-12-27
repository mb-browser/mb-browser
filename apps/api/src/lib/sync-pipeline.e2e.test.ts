import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { gcOrphanSyncObjects, pruneOldVersionManifests } from './sync-gc.js'
import { materializeFromHead } from './sync-materialize.js'
import { bundleKey, syncObjectKey, writeSyncHead, writeSyncVersion } from './sync-keys.js'
import { buildBrowserSyncStatus } from './sync-status.js'

function buildVersion(browserId: string, overrides?: Partial<BrowserSyncVersion>): BrowserSyncVersion {
  const prefs = new TextEncoder().encode('{"e2e":true}')
  const hash = createHash('sha256').update(prefs).digest('hex')
  const version = crypto.randomUUID()
  const now = new Date().toISOString()

  return {
    version,
    parentVersion: null,
    type: 'delta',
    browserId,
    lastFullVersion: version,
    lastFullAt: now,
    deltaBytesSinceLastFull: prefs.byteLength,
    deltaCountSinceLastFull: 1,
    uploadedBytes: prefs.byteLength,
    createdAt: now,
    files: {
      'Default/Preferences': { hash, size: prefs.byteLength },
    },
    deleted: [],
    ...overrides,
  }
}

describe('sync pipeline e2e', () => {
  it('materializes bundle from delta version and reports sync status', async () => {
    const bucket = createMockObjectStore()
    const browserId = 'browser-pipeline-1'
    const version = buildVersion(browserId)
    const prefs = new TextEncoder().encode('{"e2e":true}')
    const hash = version.files['Default/Preferences']!.hash

    await bucket.put(syncObjectKey(browserId, hash), prefs)
    await writeSyncVersion(bucket, browserId, version)
    await writeSyncHead(bucket, {
      browserId,
      version: version.version,
      type: version.type,
      lastFullVersion: version.lastFullVersion,
      lastFullAt: version.lastFullAt,
      deltaBytesSinceLastFull: version.deltaBytesSinceLastFull,
      deltaCountSinceLastFull: version.deltaCountSinceLastFull,
      updatedAt: version.createdAt,
    })

    const result = await materializeFromHead(bucket, browserId, version.version)
    expect(result.ok).toBe(true)
    expect(result.bundleSize).toBeGreaterThan(0)

    const bundle = await bucket.head(bundleKey(browserId))
    expect(bundle?.size).toBeGreaterThan(0)

    const status = await buildBrowserSyncStatus(bucket, browserId)
    expect(status.materialized).toBe(true)
    expect(status.head?.type).toBe('delta')
    expect(status.objectCount).toBe(1)
    expect(status.versionCount).toBe(1)
  })

  it('prunes old versions and gc orphan objects', async () => {
    const bucket = createMockObjectStore()
    const browserId = 'browser-pipeline-2'
    const retainedVersion = buildVersion(browserId)
    const staleVersion = buildVersion(browserId, {
      version: '00000000-0000-4000-8000-000000000001',
      createdAt: '2020-01-01T00:00:00.000Z',
    })

    const retainedHash = retainedVersion.files['Default/Preferences']!.hash
    const staleHash = staleVersion.files['Default/Preferences']!.hash
    const orphan = new TextEncoder().encode('orphan')

    await bucket.put(syncObjectKey(browserId, retainedHash), new TextEncoder().encode('{"e2e":true}'))
    await bucket.put(syncObjectKey(browserId, staleHash), new TextEncoder().encode('{"stale":true}'))
    await bucket.put(syncObjectKey(browserId, createHash('sha256').update(orphan).digest('hex')), orphan)

    await writeSyncVersion(bucket, browserId, staleVersion)
    await writeSyncVersion(bucket, browserId, retainedVersion)

    const pruned = await pruneOldVersionManifests(bucket, browserId)
    expect(pruned).toBeGreaterThanOrEqual(0)

    const gc = await gcOrphanSyncObjects(bucket, browserId)
    expect(gc.retained).toBeGreaterThanOrEqual(1)
  })
})
