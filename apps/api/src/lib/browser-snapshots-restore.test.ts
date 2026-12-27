import { describe, expect, it } from 'vitest'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { restoreBrowserSnapshotToCloud } from './browser-snapshots.js'
import { readSyncHead, syncVersionKey } from './sync-keys.js'

describe('restoreBrowserSnapshotToCloud', () => {
  it('writes a bundle-sourced full version as the new head', async () => {
    const bucket = createMockObjectStore()
    await bucket.put('browsers/b1/snapshots/s1.tar.gz', 'tar')
    const stmt = {
      bind: () => stmt,
      first: async () => ({ r2_key: 'browsers/b1/snapshots/s1.tar.gz' }),
      run: async () => ({ meta: { changes: 1 } }),
    }
    await restoreBrowserSnapshotToCloud(bucket, { prepare: () => stmt } as unknown as D1Database, 'b1', 's1')
    const head = await readSyncHead(bucket, 'b1')
    const version = await (await bucket.get(syncVersionKey('b1', head!.version)))!.json<BrowserSyncVersion>()
    expect(version).toMatchObject({ type: 'full', files: {}, manifestSource: 'bundle' })
    expect((await bucket.head('browsers/b1/bundle.tar.gz'))!.customMetadata).toEqual({ syncVersion: head!.version })
  })
})
