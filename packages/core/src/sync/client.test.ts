import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '../api/client.js'
import { createSyncClient } from './client.js'

/** storage-state 下载是三态（有 / 404 / 失败抛出），不把失败当作「云端没有」。 */
describe('SyncClient.downloadStorageState', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function presignedClient(objects: Record<string, { url: string }>) {
    const api = {
      requestDownloadCredentials: vi.fn(async () => ({ mode: 'presigned', objects })),
      downloadStorageState: vi.fn(),
    }
    return createSyncClient({ api: api as unknown as ApiClient, instanceId: 'i1' })
  }

  const withUrl = { 'storage-state.json': { url: 'https://r2.test/storage-state.json' } }
  const stubFetch = (impl: () => Promise<Response>) => vi.stubGlobal('fetch', vi.fn(impl))

  it('presigned 200 → parsed content', async () => {
    stubFetch(async () => new Response(JSON.stringify({ cookies: [] }), { status: 200 }))
    expect(await presignedClient(withUrl).downloadStorageState('b1')).toEqual({ cookies: [] })
  })

  it('presigned 404 → null', async () => {
    stubFetch(async () => new Response('', { status: 404 }))
    expect(await presignedClient(withUrl).downloadStorageState('b1')).toBeNull()
  })

  it('presigned 5xx, network error, bad JSON or missing URL → throws', async () => {
    stubFetch(async () => new Response('', { status: 503 }))
    await expect(presignedClient(withUrl).downloadStorageState('b1')).rejects.toThrow(/503/)

    stubFetch(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(presignedClient(withUrl).downloadStorageState('b1')).rejects.toThrow('fetch failed')

    stubFetch(async () => new Response('<html>', { status: 200 }))
    await expect(presignedClient(withUrl).downloadStorageState('b1')).rejects.toThrow()

    await expect(presignedClient({}).downloadStorageState('b1')).rejects.toThrow(/Missing presigned URL/)
  })

  it('worker proxy: errors from the API client propagate', async () => {
    const api = {
      requestDownloadCredentials: vi.fn(async () => ({ mode: 'worker_proxy', objects: {} })),
      downloadStorageState: vi.fn(async () => {
        throw new Error('API 502')
      }),
    }
    const sync = createSyncClient({ api: api as unknown as ApiClient })
    await expect(sync.downloadStorageState('b1')).rejects.toThrow('API 502')
  })
})
