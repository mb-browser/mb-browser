import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { gracefulShutdown } from './shutdown.js'

function listen(handler: Parameters<typeof createServer>[1]): Promise<Server> {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function get(server: Server): Promise<{ status: number, body: string } | { error: string }> {
  const { port } = server.address() as AddressInfo
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
      let body = ''
      res.on('data', (c: Buffer) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode!, body }))
      res.on('error', err => resolve({ error: err.message }))
    })
    req.on('error', err => resolve({ error: err.message }))
    req.end()
  })
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('gracefulShutdown', () => {
  it('closes the database only after in-flight requests and scheduled tasks finish', async () => {
    const events: string[] = []
    let arrived!: () => void
    const inFlight = new Promise<void>(r => (arrived = r))
    const server = await listen(async (_req, res) => {
      arrived()
      await sleep(200)
      events.push('request done')
      res.end('ok')
    })
    const response = get(server)
    await inFlight
    const outcome = await gracefulShutdown({
      server,
      scheduler: {
        stop: () => events.push('scheduler stopped'),
        idle: async () => {
          await sleep(300)
          events.push('task done')
        },
      },
      runtime: {
        close: async () => {
          events.push('db closed')
          return true
        },
      },
    }, 5000)
    expect(await response).toEqual({ status: 200, body: 'ok' })
    expect(outcome).toEqual({ requestsDrained: true, backgroundDrained: true })
    expect(events).toEqual(['scheduler stopped', 'request done', 'task done', 'db closed'])
  })

  it('cuts remaining connections at the deadline but still closes the database last', async () => {
    const events: string[] = []
    let arrived!: () => void
    const inFlight = new Promise<void>(r => (arrived = r))
    const server = await listen(() => {
      arrived()
      // 永不响应
    })
    const response = get(server)
    await inFlight
    const t0 = Date.now()
    const outcome = await gracefulShutdown({
      server,
      scheduler: null,
      runtime: {
        close: async (ms) => {
          events.push(`db closed (budget ${ms >= 0 ? 'ok' : 'negative'})`)
          return true
        },
      },
    }, 200)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(outcome.requestsDrained).toBe(false)
    expect(events).toEqual(['db closed (budget ok)'])
    expect(await response).toHaveProperty('error')
  })
})
