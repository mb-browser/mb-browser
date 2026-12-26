import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiHttpError, createApiClient } from './client.js'
import { runWithTrace } from '../diagnostics/trace.js'

const TRACE_ID = '22222222-2222-4222-8222-222222222222'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ApiClient trace propagation', () => {
  it('sends X-Request-Id from the active trace context', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('X-Request-Id')).toBe(TRACE_ID)
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Request-Id': TRACE_ID },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't' })
    await runWithTrace({ traceId: TRACE_ID }, () => api.listBrowsers())

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('captures traceId from response header/body on errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'boom',
      code: 'test_fail',
      traceId: TRACE_ID,
    }), {
      status: 500,
      headers: { 'content-type': 'application/json', 'X-Request-Id': TRACE_ID },
    })))

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't' })
    const error = await api.listBrowsers().catch(err => err)

    expect(error).toBeInstanceOf(ApiHttpError)
    expect((error as ApiHttpError).traceId).toBe(TRACE_ID)
  })

  it('does not send X-Request-Id without a trace context', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('X-Request-Id')).toBeNull()
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't' })
    await api.listBrowsers()

    expect(fetchMock).toHaveBeenCalledOnce()
  })
})
