import { afterEach, describe, expect, it, vi } from 'vitest'
import { API_ROUTES } from '@mb-browser/shared'
import { createApiClient } from '../api/client.js'

describe('browser metadata API client', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('getBrowserMetadata fetches metadata route with auth', async () => {
    const api = createApiClient({ baseUrl: 'http://test', token: 'token-1' })
    const payload = {
      browserId: 'browser-1',
      notes: 'CF account: prod',
      tags: [{ id: 'tag-1', slug: 'prod', label: 'Production', color: null }],
      updatedAt: '2026-06-05T00:00:00.000Z',
    }

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => payload,
    }))

    const result = await api.getBrowserMetadata('browser-1')

    expect(result).toEqual(payload)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = vi.mocked(fetch).mock.calls[0]!
    expect(url).toBe(`http://test${API_ROUTES.browserData.metadata('browser-1')}`)
    expect((init?.headers as Headers).get('Authorization')).toBe('Bearer token-1')
  })

  it('updateBrowserMetadata PUTs payload with client field', async () => {
    const api = createApiClient({ baseUrl: 'http://test', token: 'token-1' })
    const updated = {
      browserId: 'browser-1',
      notes: 'updated',
      tags: [],
      updatedAt: '2026-06-05T01:00:00.000Z',
    }

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => updated,
    }))

    const result = await api.updateBrowserMetadata('browser-1', {
      notes: 'updated',
      tagIds: [],
      client: 'cli',
    })

    expect(result).toEqual(updated)
    const [, init] = vi.mocked(fetch).mock.calls[0]!
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(init?.body as string)).toEqual({
      notes: 'updated',
      tagIds: [],
      client: 'cli',
    })
  })

  it('listBrowserTags reads active tag vocabulary', async () => {
    const api = createApiClient({ baseUrl: 'http://test', token: 'token-1' })
    const tags = [{ id: 'tag-1', slug: 'prod', label: 'Production', color: '#336699' }]

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => tags,
    }))

    const result = await api.listBrowserTags()

    expect(result).toEqual(tags)
    expect(fetch).toHaveBeenCalledWith(
      `http://test${API_ROUTES.browserTags.list}`,
      expect.any(Object),
    )
  })

  it('listBrowserMetadataAudit appends limit query when not default', async () => {
    const api = createApiClient({ baseUrl: 'http://test', token: 'token-1' })

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [],
    }))

    await api.listBrowserMetadataAudit('browser-1', 10)

    expect(fetch).toHaveBeenCalledWith(
      `http://test${API_ROUTES.browserData.metadataAudit('browser-1')}?limit=10`,
      expect.any(Object),
    )
  })
})
