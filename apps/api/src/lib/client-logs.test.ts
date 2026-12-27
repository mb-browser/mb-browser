import { describe, expect, it, vi } from 'vitest'
import {
  CLIENT_LOG_MAX_BODY_BYTES,
  CLIENT_LOG_PREFIX,
  clientLogKey,
  exceedsClientLogBodyLimit,
  isClientLogKey,
  isZipBundle,
  listClientLogUploads,
  pruneClientLogUploads,
} from './client-logs.js'
import type { ObjectStore } from '../ports/object-store.js'

describe('client log keys', () => {
  it('builds a dated prefix and validates keys', () => {
    const key = clientLogKey('u1', new Date('2026-11-22T10:00:00.000Z'), 'abcd1234')
    expect(key).toBe('client-logs/20261122/u1/1795341600000-abcd1234.zip')
    expect(isClientLogKey(key)).toBe(true)
    expect(isClientLogKey('backups/evil.zip')).toBe(false)
    expect(isClientLogKey('client-logs/a/../b.zip')).toBe(false)
    expect(isClientLogKey('client-logs/a/b.txt')).toBe(false)
  })

  it('sanitizes unsafe user segments instead of escaping the prefix', () => {
    const key = clientLogKey('u/../x', new Date('2026-11-22T10:00:00.000Z'), 'abcd1234')
    expect(key).not.toContain('..')
    expect(key).toContain('/u____x/')
    expect(isClientLogKey(key)).toBe(true)
  })

  it('rejects oversized declared bodies before parsing', () => {
    expect(exceedsClientLogBodyLimit(undefined)).toBe(false)
    expect(exceedsClientLogBodyLimit('not-a-number')).toBe(false)
    expect(exceedsClientLogBodyLimit(String(CLIENT_LOG_MAX_BODY_BYTES))).toBe(false)
    expect(exceedsClientLogBodyLimit(String(CLIENT_LOG_MAX_BODY_BYTES + 1))).toBe(true)
    expect(exceedsClientLogBodyLimit('Infinity')).toBe(true)
  })

  it('accepts only zip payloads', () => {
    expect(isZipBundle(new Uint8Array([0x50, 0x4B, 0x03, 0x04]).buffer)).toBe(true)
    expect(isZipBundle(new Uint8Array([0x50]).buffer)).toBe(false)
    expect(isZipBundle(new Uint8Array([0x7B, 0x7D]).buffer)).toBe(false)
  })
})

describe('listClientLogUploads', () => {
  it('maps custom metadata and sorts newest first', async () => {
    const bucket = {
      list: vi.fn(async () => ({
        objects: [
          {
            key: `${CLIENT_LOG_PREFIX}20261120/u1/1700000000000-old.zip`,
            size: 10,
            uploaded: new Date('2026-11-20T00:00:00.000Z'),
            customMetadata: { reason: 'crash', userId: 'u1' },
          },
          {
            key: `${CLIENT_LOG_PREFIX}20261122/u2/1700000000000-new.zip`,
            size: 20,
            uploaded: new Date('2026-11-22T00:00:00.000Z'),
            customMetadata: {
              reason: 'manual',
              userId: 'u2',
              machineId: 'm1',
              appVersion: '0.1.0',
              platform: 'win32',
            },
          },
          {
            key: `${CLIENT_LOG_PREFIX}notes.txt`,
            size: 5,
            uploaded: new Date('2026-11-22T00:00:00.000Z'),
            customMetadata: {},
          },
        ],
        truncated: false,
      })),
    } as unknown as ObjectStore

    const items = await listClientLogUploads(bucket)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      key: `${CLIENT_LOG_PREFIX}20261122/u2/1700000000000-new.zip`,
      reason: 'manual',
      userId: 'u2',
      machineId: 'm1',
      appVersion: '0.1.0',
      platform: 'win32',
    })
    expect(items[1]).toMatchObject({ reason: 'crash', userId: 'u1', machineId: null })
  })

  it('reads every page so the newest uploads are not hidden behind older keys', async () => {
    const list = vi.fn(async ({ cursor }: { cursor?: string }) => {
      if (!cursor) {
        return {
          objects: [{
            key: `${CLIENT_LOG_PREFIX}20261120/u1/1-old.zip`,
            size: 1,
            uploaded: new Date('2026-11-20T00:00:00.000Z'),
            customMetadata: {},
          }],
          truncated: true,
          cursor: 'next',
        }
      }
      return {
        objects: [{
          key: `${CLIENT_LOG_PREFIX}20261122/u2/2-new.zip`,
          size: 1,
          uploaded: new Date('2026-11-22T00:00:00.000Z'),
          customMetadata: {},
        }],
        truncated: false,
      }
    })
    const bucket = { list } as unknown as ObjectStore

    const items = await listClientLogUploads(bucket)
    expect(items.map(item => item.key)).toEqual([
      `${CLIENT_LOG_PREFIX}20261122/u2/2-new.zip`,
      `${CLIENT_LOG_PREFIX}20261120/u1/1-old.zip`,
    ])
    expect(list).toHaveBeenCalledTimes(2)
    expect(list.mock.calls[1]![0]).toMatchObject({ cursor: 'next', limit: 1000 })
  })
})

describe('pruneClientLogUploads', () => {
  it('deletes only objects older than the 30-day cutoff', async () => {
    const now = Date.parse('2026-11-22T00:00:00.000Z')
    const oldKey = `${CLIENT_LOG_PREFIX}old.zip`
    const newKey = `${CLIENT_LOG_PREFIX}new.zip`
    const list = vi.fn(async () => ({
      objects: [
        { key: oldKey, size: 1, uploaded: new Date(now - 31 * 24 * 60 * 60 * 1000) },
        { key: newKey, size: 1, uploaded: new Date(now - 10 * 24 * 60 * 60 * 1000) },
      ],
      truncated: false,
    }))
    const del = vi.fn(async () => {})
    const bucket = { list, delete: del } as unknown as ObjectStore

    await expect(pruneClientLogUploads(bucket, now)).resolves.toEqual({ deleted: 1 })
    expect(del).toHaveBeenCalledWith([oldKey])
  })

  it('chunks R2 deletes at 1000 keys', async () => {
    const now = Date.parse('2026-11-22T00:00:00.000Z')
    const objects = Array.from({ length: 1001 }, (_, i) => ({
      key: `${CLIENT_LOG_PREFIX}old-${i}.zip`,
      size: 1,
      uploaded: new Date(0),
    }))
    const del = vi.fn(async (_keys: string[]) => {})
    const bucket = {
      list: vi.fn(async () => ({ objects, truncated: false })),
      delete: del,
    } as unknown as ObjectStore

    await expect(pruneClientLogUploads(bucket, now)).resolves.toEqual({ deleted: 1001 })
    expect(del).toHaveBeenCalledTimes(2)
    expect(del.mock.calls[0]![0]).toHaveLength(1000)
    expect(del.mock.calls[1]![0]).toHaveLength(1)
  })
})