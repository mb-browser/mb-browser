import { describe, expect, it } from 'vitest'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { createTestD1, seedUserAndBrowser } from '../test/sqlite-d1.js'
import { bundleStagingKey } from './sync-keys.js'
import { BUNDLE_STAGING_MAX_AGE_MS, cleanupStaleStaging, sweepStaleStaging } from './bundle-staging.js'

const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'

describe('bundle staging cleanup', () => {
  it('removes only staging older than 24h', async () => {
    const bucket = createMockObjectStore()
    const now = Date.now()
    await bucket.put(bundleStagingKey('b1', V1), 'old')
    bucket.setUploaded(bundleStagingKey('b1', V1), new Date(now - BUNDLE_STAGING_MAX_AGE_MS - 1))
    await bucket.put(bundleStagingKey('b1', V2), 'fresh')
    expect(await cleanupStaleStaging(bucket, 'b1', now)).toBe(1)
    expect(bucket.allKeys('browsers/b1/bundle-staging/')).toEqual([bundleStagingKey('b1', V2)])
  })

  it('cron sweep visits browsers from D1', async () => {
    const bucket = createMockObjectStore()
    const d1 = createTestD1()
    seedUserAndBrowser(d1, { browserId: 'b1' })
    seedUserAndBrowser(d1, { browserId: 'b2' })
    for (const id of ['b1', 'b2']) {
      await bucket.put(bundleStagingKey(id, V1), 'old')
      bucket.setUploaded(bundleStagingKey(id, V1), new Date(0))
    }
    expect(await sweepStaleStaging(bucket, d1)).toEqual({ browsers: 2, deleted: 2 })
  })
})
