import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiHttpError } from '../api/client.js'
import { configureNetworkRetry, fetchWithRetry, onNetworkRetry, parseRetryAfterMs, type NetworkRetryEvent } from './retry.js'

/** 临时网络故障的退避重试。 */

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })

function scripted(...steps: Array<Response | Error>) {
  const fetchMock = vi.fn(async () => {
    const step = steps.shift()
    if (!step)
      throw new Error('unexpected extra request')
    if (step instanceof Error)
      throw step
    return step
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('fetchWithRetry', () => {
  let events: NetworkRetryEvent[]
  let unsubscribe: () => void

  beforeEach(() => {
    // 随机数固定为 0.5：抖动系数恰好为 1，延迟可断言
    configureNetworkRetry({ delaysMs: [10, 20, 30], random: () => 0.5 })
    events = []
    unsubscribe = onNetworkRetry(e => events.push(e))
  })

  afterEach(() => {
    unsubscribe()
    configureNetworkRetry({ delaysMs: [], random: Math.random })
    vi.unstubAllGlobals()
  })

  it('retries network errors and gateway statuses, then reports recovery', async () => {
    const fetchMock = scripted(new TypeError('fetch failed'), json({}, 503), json({ ok: true }))
    const res = await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(events.map(e => [e.phase, e.attempt, e.delayMs])).toEqual([
      ['retrying', 1, 10],
      ['retrying', 2, 20],
      ['recovered', 2, undefined],
    ])
  })

  it('business errors and 500 are returned at once', async () => {
    for (const status of [400, 403, 404, 409, 500]) {
      const fetchMock = scripted(json({ code: 'x' }, status))
      const res = await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })
      expect(res.status).toBe(status)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
    expect(events).toEqual([])
  })

  it('gives up after the configured attempts: last response is returned, last network error is thrown', async () => {
    scripted(json({}, 502), json({}, 502), json({}, 502), json({}, 502))
    expect((await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })).status).toBe(502)
    expect(events.at(-1)).toMatchObject({ phase: 'gave_up', attempt: 3, maxAttempts: 3 })

    const err = new TypeError('fetch failed')
    scripted(err, err, err, err)
    await expect(fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })).rejects.toBe(err)
  })

  it('retry: false sends exactly once', async () => {
    const fetchMock = scripted(json({}, 503))
    expect((await fetchWithRetry('https://x.test/a', { method: 'POST' }, { retry: false, target: '/a' })).status).toBe(503)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('honours Retry-After (capped) when it is longer than the backoff step', async () => {
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs('999')).toBe(10_000)
    expect(parseRetryAfterMs(new Date(Date.now() + 3000).toUTCString())).toBeGreaterThan(1000)
    expect(parseRetryAfterMs('soon')).toBe(0)

    vi.useFakeTimers()
    try {
      scripted(json({}, 429, { 'Retry-After': '1' }), json({ ok: true }))
      const pending = fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })
      await vi.advanceTimersByTimeAsync(0)
      expect(events[0]).toMatchObject({ phase: 'retrying', delayMs: 1000 })
      await vi.advanceTimersByTimeAsync(1000)
      expect((await pending).status).toBe(200)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('an abort during the backoff wait ends the request without further attempts', async () => {
    configureNetworkRetry({ delaysMs: [60_000] })
    const fetchMock = scripted(json({}, 503), json({ ok: true }))
    const controller = new AbortController()
    const pending = fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a', signal: controller.signal })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    controller.abort(new Error('skip sync'))
    await expect(pending).rejects.toThrow('skip sync')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // 提示条要收到结束事件，不能挂着
    expect(events.at(-1)).toMatchObject({ phase: 'gave_up', attempt: 1 })
  })

  it('aborted while the failing request was in flight: never re-sent', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn(async () => {
      controller.abort(new Error('skip sync'))
      return json({}, 503)
    })
    vi.stubGlobal('fetch', fetchMock)
    configureNetworkRetry({ delaysMs: [0, 0] })
    await expect(fetchWithRetry('https://x.test/push', { method: 'POST' }, { retry: true, target: '/push', signal: controller.signal }))
      .rejects.toThrow('skip sync')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('passes the caller abort signal into the in-flight fetch, not only into the backoff wait', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | null | undefined
    vi.stubGlobal('fetch', vi.fn(async (_input: string, init?: RequestInit) => {
      seen = init?.signal
      return json({ ok: true })
    }))
    await fetchWithRetry('https://x.test/a', { method: 'POST' }, { retry: true, target: '/a', signal: controller.signal })
    expect(seen).toBeDefined()
    expect(seen?.aborted).toBe(false)
    controller.abort()
    expect(seen?.aborted).toBe(true)
  })

  it('a hung in-flight request is cut off by the caller abort and not retried, with or without a per-attempt timeout', async () => {
    configureNetworkRetry({ delaysMs: [0, 0] })
    for (const timeoutMs of [undefined, 60_000]) {
      const controller = new AbortController()
      // 永不返回的请求：只有传进来的 signal 能让它结束
      const fetchMock = vi.fn((_input: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      }))
      vi.stubGlobal('fetch', fetchMock)
      const pending = fetchWithRetry('https://x.test/push', { method: 'POST' }, { retry: true, target: '/push', signal: controller.signal, timeoutMs })
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      controller.abort(new Error('skip sync'))
      await expect(pending).rejects.toThrow('skip sync')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })

  it('an aborted init.signal is not retried even when a different options.signal is given', async () => {
    configureNetworkRetry({ delaysMs: [0, 0] })
    const initController = new AbortController()
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      initController.abort(new DOMException('total budget', 'TimeoutError'))
      throw init!.signal!.reason
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchWithRetry('https://x.test/a', { signal: initController.signal }, { retry: true, target: '/a', signal: new AbortController().signal }))
      .rejects.toMatchObject({ name: 'TimeoutError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('an init.signal aborted during the backoff wait ends it at once without another send', async () => {
    configureNetworkRetry({ delaysMs: [60_000] })
    const initController = new AbortController()
    const fetchMock = vi.fn(async () => json({}, 503))
    vi.stubGlobal('fetch', fetchMock)
    const pending = fetchWithRetry('https://x.test/a', { signal: initController.signal }, { retry: true, target: '/a', signal: new AbortController().signal })
    await vi.waitFor(() => expect(events.some(e => e.phase === 'retrying')).toBe(true))
    initController.abort(new Error('stop'))
    // 不睡满 60s，也不再发第二次
    await expect(pending).rejects.toThrow('stop')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('every request that started retrying ends with exactly one terminal event (the desktop notice counts on it)', async () => {
    const terminal = () => events.filter(e => e.phase !== 'retrying').length
    const started = () => events.filter(e => e.phase === 'retrying' && e.attempt === 1).length

    scripted(json({}, 503), json({ ok: true })) // 恢复
    await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })
    scripted(json({}, 503), json({}, 503), json({}, 503), json({}, 503)) // 状态码耗尽
    await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })
    const err = new TypeError('fetch failed')
    scripted(err, err, err, err) // 网络错误耗尽
    await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' }).catch(() => {})
    const c1 = new AbortController() // 等待中被中止
    configureNetworkRetry({ delaysMs: [60_000] })
    scripted(json({}, 503))
    const waiting = fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a', signal: c1.signal })
    await vi.waitFor(() => expect(started()).toBe(4))
    c1.abort(new Error('stop'))
    await waiting.catch(() => {})
    const c2 = new AbortController() // 请求在途时被中止
    configureNetworkRetry({ delaysMs: [0, 0] })
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (events.length > 0 && started() === 5)
        c2.abort(new Error('stop'))
      return json({}, 503)
    }))
    await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a', signal: c2.signal }).catch(() => {})

    expect(started()).toBe(5)
    expect(terminal()).toBe(5)
  })

  it('application throttling with a long Retry-After is not treated as a network blip', async () => {
    const fetchMock = scripted(json({ code: 'rate_limited' }, 429, { 'Retry-After': '60' }))
    expect((await fetchWithRetry('https://x.test/a', undefined, { retry: true, target: '/a' })).status).toBe(429)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(events).toEqual([])
  })
})

describe('ApiClient retry policy', () => {
  const client = () => new ApiClient({ baseUrl: 'https://api.test', token: 't' })

  beforeEach(() => configureNetworkRetry({ delaysMs: [1, 1], random: () => 0.5 }))
  afterEach(() => {
    configureNetworkRetry({ delaysMs: [], random: Math.random })
    vi.unstubAllGlobals()
  })

  it('GET retries by default; a non-idempotent write does not', async () => {
    let fetchMock = scripted(json({}, 503), json({ id: 'b1' }))
    await expect(client().getBrowser('b1')).resolves.toMatchObject({ id: 'b1' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    fetchMock = scripted(json({ error: 'down' }, 503))
    await expect(client().createBrowser({ name: 'x' } as never)).rejects.toBeInstanceOf(ApiHttpError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('lock acquire retries, lock renew does not (the keeper retries on its next tick)', async () => {
    let fetchMock = scripted(new TypeError('fetch failed'), json({ ok: true, lock: {} }))
    await client().acquireLock({ browserId: 'b1', instanceId: 'i1' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    fetchMock = scripted(new TypeError('fetch failed'))
    await expect(client().renewLock('b1', 'i1')).rejects.toThrow('fetch failed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('push whose first attempt landed but whose response was lost: head shows our version → success', async () => {
    const head = { browserId: 'b1', version: 'v-mine' }
    const fetchMock = scripted(
      new TypeError('socket hang up'), // 请求已在服务端生效，响应丢失
      json({ error: 'parent mismatch', code: 'sync_conflict', headVersion: 'v-mine' }, 409),
      json(head), // getSyncHead
    )
    const result = await client().pushSyncVersion('b1', { version: 'v-mine' } as never, 'i1')
    expect(result).toEqual({ ok: true, head })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('periodic running heartbeats are not retried; the final stopped heartbeat is', async () => {
    const beat = (status: 'running' | 'stopped') => ({ instanceId: 'i1', browserId: 'b1', machineId: 'm', status })
    let fetchMock = scripted(new TypeError('fetch failed'))
    await expect(client().heartbeat(beat('running') as never)).rejects.toThrow('fetch failed')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock = scripted(new TypeError('fetch failed'), json({ id: 'i1' }))
    await client().heartbeat(beat('stopped') as never)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retried push answered "already exists" while the first attempt is still landing: head is re-checked', async () => {
    const fetchMock = scripted(
      json({}, 504), // 网关超时，但 Worker 仍在执行第一次请求
      json({ error: 'Version already exists', code: 'invalid_body' }, 400),
      json({ browserId: 'b1', version: 'v-parent' }), // head 还没推进
      json({ browserId: 'b1', version: 'v-mine' }), // 第一次请求写完 head
    )
    const result = await client().pushSyncVersion('b1', { version: 'v-mine' } as never, 'i1')
    expect(result.head.version).toBe('v-mine')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('abort while re-checking head after a retried push ends at once without further head reads', async () => {
    configureNetworkRetry({ delaysMs: [1, 60_000], random: () => 0.5 })
    const controller = new AbortController()
    const fetchMock = scripted(
      json({}, 502),
      json({ error: 'Version already exists', code: 'invalid_body' }, 400),
      json({ browserId: 'b1', version: 'v-parent' }), // 第一次复查：还没推进
      json({ browserId: 'b1', version: 'v-parent' }), // 第二次复查：还没推进，接下来等 60s
    )
    const pending = client().pushSyncVersion('b1', { version: 'v-mine' } as never, 'i1', { signal: controller.signal })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    controller.abort(new Error('skip sync'))
    // 不再等 60s、不再读 head，原错误立即抛出
    await expect(pending).rejects.toMatchObject({ code: 'invalid_body' })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('push conflict without a retry is a real conflict; head is not consulted', async () => {
    const fetchMock = scripted(json({ error: 'parent mismatch', code: 'sync_conflict', headVersion: 'v-theirs' }, 409))
    await expect(client().pushSyncVersion('b1', { version: 'v-mine' } as never, 'i1'))
      .rejects.toMatchObject({ code: 'sync_conflict' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retried push that still conflicts with someone else\'s head stays a conflict', async () => {
    scripted(
      json({}, 502),
      json({ error: 'parent mismatch', code: 'sync_conflict', headVersion: 'v-theirs' }, 409),
      json({ browserId: 'b1', version: 'v-theirs' }),
    )
    await expect(client().pushSyncVersion('b1', { version: 'v-mine' } as never, 'i1'))
      .rejects.toMatchObject({ code: 'sync_conflict' })
  })
})
