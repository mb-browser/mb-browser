import { describe, expect, it } from 'vitest'
import { gcOrphanExtensions } from './extension-gc.js'
import type { ObjectStore } from '../ports/object-store.js'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

class FakeBucket {
  objects = new Map<string, { uploaded: Date }>()
  deleted: string[] = []

  put(key: string, uploaded: Date): void {
    this.objects.set(key, { uploaded })
  }

  async list(options: { prefix: string, cursor?: string, limit?: number }): Promise<{
    objects: Array<{ key: string, uploaded: Date }>
    truncated: boolean
    cursor?: string
  }> {
    const keys = [...this.objects.keys()].filter(k => k.startsWith(options.prefix)).sort()
    const start = options.cursor ? Number(options.cursor) : 0
    const limit = options.limit ?? 1000
    const page = keys.slice(start, start + limit)
    const truncated = start + page.length < keys.length
    return {
      objects: page.map(key => ({ key, uploaded: this.objects.get(key)!.uploaded })),
      truncated,
      cursor: truncated ? String(start + page.length) : undefined,
    }
  }

  async delete(key: string): Promise<void> {
    this.deleted.push(key)
    this.objects.delete(key)
  }
}

function fakeDb(sha256s: string[]): D1Database {
  return {
    prepare: () => ({
      all: async () => ({ results: sha256s.map(sha256 => ({ sha256 })) }),
    }),
  } as unknown as D1Database
}

describe('gcOrphanExtensions', () => {
  const now = Date.parse('2026-11-23T12:00:00Z')
  const shaA = 'a'.repeat(64)
  const shaB = 'b'.repeat(64)
  const shaC = 'c'.repeat(64)

  it('deletes unreferenced old final objects, keeps referenced and fresh ones', async () => {
    const bucket = new FakeBucket()
    bucket.put(`extensions/${shaA}.zip`, new Date(now - 30 * DAY)) // 被引用
    bucket.put(`extensions/${shaB}.zip`, new Date(now - 2 * DAY)) // 无引用、旧
    bucket.put(`extensions/${shaC}.zip`, new Date(now - 10 * 60 * 1000)) // 无引用、刚写入

    const result = await gcOrphanExtensions(bucket as unknown as ObjectStore, fakeDb([shaA]), now)
    expect(result.finalDeleted).toBe(1)
    expect(bucket.deleted).toEqual([`extensions/${shaB}.zip`])
    expect(result.retainedFinal).toBe(2)
  })

  it('prunes stale staging objects and ignores misnamed keys', async () => {
    const bucket = new FakeBucket()
    bucket.put('extensions/not-a-sha.zip', new Date(now - 100 * DAY))
    bucket.put(`extensions/${shaA}.zip`, new Date(now - 100 * DAY))
    bucket.put(`extensions-staging/b1/${shaB}.zip`, new Date(now - 2 * DAY)) // 残留
    bucket.put(`extensions-staging/b1/${shaC}.zip`, new Date(now - HOUR)) // 最近

    const result = await gcOrphanExtensions(bucket as unknown as ObjectStore, fakeDb([shaA]), now)
    expect(result.stagingDeleted).toBe(1)
    expect(bucket.deleted).toEqual([`extensions-staging/b1/${shaB}.zip`])
    expect(bucket.objects.has('extensions/not-a-sha.zip')).toBe(true)
    expect(bucket.objects.has(`extensions/${shaA}.zip`)).toBe(true)
  })

  it('paginates through large listings', async () => {
    const bucket = new FakeBucket()
    for (let i = 0; i < 5; i++) {
      const sha = String(i).padStart(64, 'f')
      bucket.put(`extensions/${sha}.zip`, new Date(now - 5 * DAY))
    }
    // 把 fake 的分页页大小压小以走 cursor 分支
    const originalList = bucket.list.bind(bucket)
    bucket.list = (options: { prefix: string, cursor?: string, limit?: number }) =>
      originalList({ ...options, limit: 2 })

    const result = await gcOrphanExtensions(bucket as unknown as ObjectStore, fakeDb([]), now)
    expect(result.scannedFinal).toBe(5)
    expect(result.finalDeleted).toBe(5)
  })
})