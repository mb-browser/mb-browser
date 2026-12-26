import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accessLogMiddleware } from './access-log.js'
import { apiErrorHandler } from './error-handler.js'
import { requestContextMiddleware, resolveTraceId, type ApiEnv } from './request-context.js'

const TRACE_ID = '11111111-1111-4111-8111-111111111111'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function createEnv() {
  const run = vi.fn(async () => ({ meta: { changes: 1 } }))
  const binds: unknown[][] = []
  const first = vi.fn(async () => null)
  const bind = vi.fn((...args: unknown[]) => {
    binds.push(args)
    return { run, first }
  })
  const prepare = vi.fn(() => ({ bind }))
  return {
    env: { DB: { prepare } as unknown as D1Database } as unknown as Env,
    run,
    prepare,
    binds,
  }
}

function createExecutionCtx() {
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise)
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext
  return { ctx, pending }
}

describe('resolveTraceId', () => {
  it('reuses a valid uuid and generates for invalid/missing values', () => {
    expect(resolveTraceId(TRACE_ID)).toBe(TRACE_ID)
    expect(resolveTraceId('nope')).toMatch(UUID_RE)
    expect(resolveTraceId(undefined)).toMatch(UUID_RE)
  })
})

describe('requestContext + accessLog', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('echoes X-Request-Id and exposes it to the handler', async () => {
    const { env } = createEnv()
    const { ctx } = createExecutionCtx()
    const app = new Hono<ApiEnv>()
    app.use('*', requestContextMiddleware)
    app.get('/x', c => c.json({ traceId: c.get('traceId') }))

    const res = await app.request('/x', {
      headers: { 'X-Request-Id': TRACE_ID },
    }, env, ctx)

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Request-Id')).toBe(TRACE_ID)
    expect(await res.json()).toEqual({ traceId: TRACE_ID })
  })

  it('generates a trace id for an invalid incoming header', async () => {
    const { env } = createEnv()
    const { ctx } = createExecutionCtx()
    const app = new Hono<ApiEnv>()
    app.use('*', requestContextMiddleware)
    app.get('/x', c => c.json({ traceId: c.get('traceId') }))

    const res = await app.request('/x', {
      headers: { 'X-Request-Id': 'not-a-uuid' },
    }, env, ctx)

    const body = await res.json() as { traceId: string }
    expect(body.traceId).toMatch(UUID_RE)
    expect(res.headers.get('X-Request-Id')).toBe(body.traceId)
  })

  it('logs api.request with traceId, status and duration', async () => {
    const { env } = createEnv()
    const { ctx } = createExecutionCtx()
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })
    const app = new Hono<ApiEnv>()
    app.use('*', requestContextMiddleware)
    app.use('*', accessLogMiddleware)
    app.get('/x', c => c.json({ ok: true }))

    await app.request('/x', { headers: { 'X-Request-Id': TRACE_ID } }, env, ctx)

    const record = lines
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .find(item => item.event === 'api.request')
    expect(record).toMatchObject({
      event: 'api.request',
      traceId: TRACE_ID,
      level: 'info',
    })
    expect((record?.ctx as Record<string, unknown>).status).toBe(200)
    expect(typeof record?.durationMs).toBe('number')
  })

  it('logs authz.denied for 403 responses', async () => {
    const { env } = createEnv()
    const { ctx, pending } = createExecutionCtx()
    const lines: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const app = new Hono<ApiEnv>()
    app.use('*', requestContextMiddleware)
    app.use('*', accessLogMiddleware)
    app.get('/forbidden', c => c.json({ error: 'Forbidden' }, 403))

    await app.request('/forbidden', { headers: { 'X-Request-Id': TRACE_ID } }, env, ctx)
    await Promise.all(pending)

    const record = lines
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .find(item => item.event === 'authz.denied')
    expect(record).toMatchObject({
      event: 'authz.denied',
      traceId: TRACE_ID,
      level: 'warn',
    })
    expect((record?.ctx as Record<string, unknown>).status).toBe(403)
  })
})

describe('apiErrorHandler', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns 500 with traceId and persists an api.request.fail record', async () => {
    const { env, prepare, binds } = createEnv()
    const { ctx, pending } = createExecutionCtx()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono<ApiEnv>()
    app.use('*', requestContextMiddleware)
    app.get('/boom', () => {
      throw new Error('boom')
    })
    app.onError(apiErrorHandler)

    const res = await app.request('/boom', {
      headers: { 'X-Request-Id': TRACE_ID },
    }, env, ctx)
    const body = await res.json() as { error: string, code: string, traceId: string }

    expect(res.status).toBe(500)
    expect(body).toMatchObject({ code: 'internal_error', traceId: TRACE_ID })
    expect(res.headers.get('X-Request-Id')).toBe(TRACE_ID)
    await Promise.all(pending)
    expect(prepare).toHaveBeenCalled()
    const insertArgs = binds.find(args => args.length >= 16)
    expect(insertArgs?.[2]).toBe('error')
    expect(insertArgs?.[4]).toBe('api.request.fail')
    expect(insertArgs?.[5]).toBe('request failed')
    expect(insertArgs?.[6]).toBe(TRACE_ID)
    expect(insertArgs?.[9]).toBe('/boom')
    const storedCtx = JSON.parse(String(insertArgs?.[12])) as Record<string, unknown>
    expect(storedCtx.path).toBe('/boom')
    const storedErr = JSON.parse(String(insertArgs?.[13])) as Record<string, unknown>
    expect(storedErr.message).toBe('boom')
  })
})
