import { createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createPgPoolExecutor } from './pg-executor.js'

let server: Server | undefined
const sockets: Socket[] = []

afterEach(async () => {
  for (const s of sockets.splice(0))
    s.destroy()
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
})

describe('pg pool executor', () => {
  it('fails a query when PostgreSQL accepts the socket but never answers', async () => {
    // 只收连接不回包：模拟 PG 卡死或中间设备吞包，没有连接超时时请求会永远挂着
    server = createServer(socket => sockets.push(socket))
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const executor = createPgPoolExecutor(`postgres://u:p@127.0.0.1:${port}/db`, { connectionTimeoutMs: 200 })
    try {
      const started = Date.now()
      await expect(executor.query('SELECT 1', [])).rejects.toThrow(/timeout/i)
      expect(Date.now() - started).toBeLessThan(5_000)
    }
    finally {
      await executor.end()
    }
  })
})
