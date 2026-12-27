import { describe, expect, it } from 'vitest'
import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { syncObjectKey, writeSyncVersion } from './sync-keys.js'
import { checkSyncPushStorage, validateSyncPush, validateSyncPushPayload } from './sync-push.js'

function makeHead(version: string): BrowserSyncHead {
  return {
    browserId: 'b1',
    version,
    type: 'delta',
    lastFullVersion: 'v-full',
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 1,
    updatedAt: '2026-11-21T10:00:00.000Z',
  }
}

function makeVersion(overrides: Partial<BrowserSyncVersion> = {}): BrowserSyncVersion {
  return {
    version: 'v2',
    parentVersion: 'v1',
    type: 'delta',
    browserId: 'b1',
    lastFullVersion: 'v-full',
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 1,
    uploadedBytes: 0,
    createdAt: '2026-11-21T10:00:00.000Z',
    files: {},
    deleted: [],
    ...overrides,
  }
}

describe('validateSyncPush', () => {
  it('accepts a first full version without head', () => {
    expect(validateSyncPush(makeVersion({ type: 'full', parentVersion: null }), null, false))
      .toEqual({ ok: true })
  })

  it('accepts a full version whose parent matches head', () => {
    expect(validateSyncPush(makeVersion({ type: 'full' }), makeHead('v1'), false))
      .toEqual({ ok: true })
  })

  it('rejects a full version whose parent lags head with sync_conflict', () => {
    expect(validateSyncPush(makeVersion({ type: 'full' }), makeHead('v9'), false))
      .toEqual({
        ok: false,
        error: 'parentVersion does not match head',
        status: 409,
        code: 'sync_conflict',
        headVersion: 'v9',
      })
  })

  it('rejects delta without head', () => {
    expect(validateSyncPush(makeVersion(), null, false))
      .toEqual({
        ok: false,
        error: 'Cannot push delta without existing head',
        status: 409,
        code: 'sync_conflict',
      })
  })

  it('rejects delta whose parent does not match head', () => {
    const result = validateSyncPush(makeVersion(), makeHead('v9'), false)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(409)
      expect(result.code).toBe('sync_conflict')
      expect(result.headVersion).toBe('v9')
    }
  })

  it('rejects unsupported version types instead of skipping checks', () => {
    const result = validateSyncPush(
      makeVersion({ type: 'bogus' as BrowserSyncVersion['type'] }),
      makeHead('v1'),
      false,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(400)
      expect(result.error).toContain('Unsupported version type')
    }
  })

  it('allows force full to skip the parent check', () => {
    expect(validateSyncPush(makeVersion({ type: 'full', parentVersion: 'stale' }), makeHead('v9'), true))
      .toEqual({ ok: true })
  })

  it('rejects force delta (delta relies on a baseline)', () => {
    const result = validateSyncPush(makeVersion(), makeHead('v9'), true)
    expect(result.ok).toBe(false)
    if (!result.ok)
      expect(result.error).toContain('Force push requires a full version')
  })
})

// ---- push 结构校验与存储侧校验 ----
const VID = '11111111-1111-4111-8111-111111111111'
const PARENT = '22222222-2222-4222-8222-222222222222'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...makeVersion({ version: VID, parentVersion: PARENT, files: { 'Default/Preferences': { hash: HASH_A, size: 3 } } }),
    ...overrides,
  }
}

describe('validateSyncPushPayload', () => {
  it('accepts a well-formed payload', () => {
    const r = validateSyncPushPayload(payload(), 'b1')
    expect(r.ok).toBe(true)
  })

  it.each<[string, Record<string, unknown>]>([
    ['non-uuid version', { version: 'v2' }],
    ['../ file key', { files: { '../x': { hash: HASH_A, size: 1 } } }],
    ['absolute file key', { files: { '/etc/passwd': { hash: HASH_A, size: 1 } } }],
    ['windows drive key', { files: { 'C:/x': { hash: HASH_A, size: 1 } } }],
    ['backslash key', { files: { 'a\\b': { hash: HASH_A, size: 1 } } }],
    ['bad hash', { files: { 'a': { hash: 'zz', size: 1 } } }],
    ['uppercase hash', { files: { 'a': { hash: HASH_A.toUpperCase(), size: 1 } } }],
    ['negative size', { files: { 'a': { hash: HASH_A, size: -1 } } }],
    ['fractional size', { files: { 'a': { hash: HASH_A, size: 1.5 } } }],
    ['files array', { files: [] }],
    ['files null', { files: null }],
    ['deleted ../', { deleted: ['../../evil'] }],
    ['deleted non-array', { deleted: '../x' }],
    ['deleted non-string', { deleted: [1] }],
  ])('rejects %s', (_label, overrides) => {
    const r = validateSyncPushPayload(payload(overrides), 'b1')
    expect(r).toMatchObject({ ok: false, status: 400, code: 'invalid_body' })
  })

  it('rejects non-object bodies', () => {
    for (const body of [null, [], 'x', 1])
      expect(validateSyncPushPayload(body, 'b1')).toMatchObject({ ok: false, status: 400 })
  })

  it('rejects browserId mismatch', () => {
    expect(validateSyncPushPayload(payload({ browserId: 'other' }), 'b1')).toMatchObject({ ok: false, status: 400 })
  })
})

describe('checkSyncPushStorage', () => {
  async function seed() {
    const bucket = createMockObjectStore()
    const parent = makeVersion({
      version: PARENT,
      parentVersion: null,
      type: 'full',
      files: { 'Default/Preferences': { hash: HASH_A, size: 3 } },
    })
    await writeSyncVersion(bucket, 'b1', parent)
    await bucket.put(syncObjectKey('b1', HASH_A), 'aaa')
    return bucket
  }

  it('accepts a delta whose changed objects exist', async () => {
    const bucket = await seed()
    await bucket.put(syncObjectKey('b1', HASH_B), 'bbb')
    const v = makeVersion({ version: VID, parentVersion: PARENT, files: { 'Default/Preferences': { hash: HASH_A, size: 3 }, 'x': { hash: HASH_B, size: 3 } } })
    expect(await checkSyncPushStorage(bucket, 'b1', v)).toEqual({ ok: true })
  })

  it('rejects overwriting an existing version id', async () => {
    const bucket = await seed()
    const v = makeVersion({ version: PARENT, parentVersion: PARENT, type: 'full' })
    expect(await checkSyncPushStorage(bucket, 'b1', v)).toMatchObject({ ok: false, status: 400, code: 'invalid_body' })
  })

  it('rejects a delta referencing a missing object', async () => {
    const bucket = await seed()
    const v = makeVersion({ version: VID, parentVersion: PARENT, files: { 'x': { hash: HASH_B, size: 3 } } })
    expect(await checkSyncPushStorage(bucket, 'b1', v)).toMatchObject({ ok: false, status: 400, code: 'sync_object_missing' })
  })

  it('does not head-check unchanged entries inherited from parent', async () => {
    const bucket = await seed()
    await bucket.delete(syncObjectKey('b1', HASH_A))
    const v = makeVersion({ version: VID, parentVersion: PARENT, files: { 'Default/Preferences': { hash: HASH_A, size: 3 } } })
    expect(await checkSyncPushStorage(bucket, 'b1', v)).toEqual({ ok: true })
  })
})
