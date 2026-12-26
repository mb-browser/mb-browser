import { describe, expect, it, vi } from 'vitest'
import { fetchThroughProxy } from './proxy-fetch.js'

describe('fetchThroughProxy', () => {
  it('retries transient network errors', async () => {
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))

    const response = await fetchThroughProxy(
      'https://example.com',
      { server: 'http://proxy.example:8080' },
      { fetchImpl, retries: 1, retryDelayMs: 1, timeoutMs: 5_000 },
    )

    expect(response.status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('does not retry when retries is 0', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'))

    await expect(fetchThroughProxy(
      'https://example.com',
      { server: 'http://proxy.example:8080' },
      { fetchImpl, retries: 0, timeoutMs: 5_000 },
    )).rejects.toThrow('fetch failed')
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('returns HTTP error responses without retrying', async () => {
    const fetchImpl = vi.fn(async () => new Response('fail', { status: 502 }))

    const response = await fetchThroughProxy(
      'https://example.com',
      { server: 'http://proxy.example:8080' },
      { fetchImpl, retries: 1, timeoutMs: 5_000 },
    )

    expect(response.status).toBe(502)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })
})