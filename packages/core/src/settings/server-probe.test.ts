import { describe, expect, it } from 'vitest'
import { probeServer } from './server-probe.js'

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch
}

const health = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('probeServer', () => {
  it('accepts an MB Browser server and normalizes the address', async () => {
    let requested = ''
    const result = await probeServer('mb.example.com/', {
      fetchImpl: fakeFetch((url) => {
        requested = url
        return health({ product: 'mb-browser', status: 'healthy', version: '0.3.0', checks: {} })
      }),
    })
    expect(requested).toBe('https://mb.example.com/health')
    expect(result).toEqual({ url: 'https://mb.example.com', insecure: false, version: '0.3.0', status: 'healthy' })
  })

  it('accepts an unhealthy server (503 with product id)', async () => {
    const result = await probeServer('http://192.168.1.2:8787', {
      fetchImpl: fakeFetch(() => health({ product: 'mb-browser', status: 'unhealthy', version: '0.3.0' }, 503)),
    })
    expect(result.insecure).toBe(true)
    expect(result.status).toBe('unhealthy')
  })

  // 临时兼容（api/legacy-compat.ts）：旧服务端的 /health 没有 product
  it('accepts a pre-ADR-025 server whose /health has no product id', async () => {
    const result = await probeServer('https://mb.example.com', {
      fetchImpl: fakeFetch(() => health({ status: 'healthy', version: '0.2.2', checks: { d1: true } })),
    })
    expect(result.version).toBe('0.2.2')
  })

  it.each([
    ['other JSON', () => health({ status: 'ok' })],
    ['HTML', () => new Response('<html></html>', { status: 200 })],
    ['404', () => new Response('nope', { status: 404 })],
  ])('rejects a server that is not MB Browser (%s)', async (_name, respond) => {
    await expect(probeServer('https://other.example.com', { fetchImpl: fakeFetch(respond) }))
      .rejects.toMatchObject({ code: 'not_mb_browser' })
  })

  it('rejects addresses before any request', async () => {
    let called = false
    const fetchImpl = fakeFetch(() => {
      called = true
      return health({})
    })
    await expect(probeServer('http://public.example.com', { fetchImpl })).rejects.toMatchObject({ code: 'insecure_public' })
    expect(called).toBe(false)
  })

  it('reports unreachable and timeout', async () => {
    await expect(probeServer('https://down.example.com', {
      fetchImpl: fakeFetch(() => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
      }),
    })).rejects.toMatchObject({ code: 'unreachable', message: expect.stringContaining('ECONNREFUSED') })
    await expect(probeServer('https://slow.example.com', {
      timeoutMs: 10,
      fetchImpl: fakeFetch((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })),
    })).rejects.toMatchObject({ code: 'timeout' })
  })
})
