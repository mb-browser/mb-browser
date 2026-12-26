import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { GeoResolver } from './geo-resolver.js'
import { fetchThroughProxy } from './proxy-fetch.js'

interface Socks5Stub {
  port: number
  /** 每条经代理建立的隧道：目标 host:port */
  tunnels: string[]
  authSeen: Array<{ username: string, password: string }>
  close: () => Promise<void>
}

/** 最小 SOCKS5 桩：支持无认证 / 用户名口令，CONNECT 到 IPv4 或域名。 */
async function startSocks5Stub(auth?: { username: string, password: string }): Promise<Socks5Stub> {
  const tunnels: string[] = []
  const authSeen: Socks5Stub['authSeen'] = []
  const sockets = new Set<Socket>()
  const server: Server = createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})
    let stage: 'greeting' | 'auth' | 'request' | 'piping' = 'greeting'
    let buffered = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      if (stage === 'greeting') {
        if (buffered.length < 2 || buffered.length < 2 + buffered[1]!)
          return
        buffered = buffered.subarray(2 + buffered[1]!)
        if (auth) {
          client.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        }
        else {
          client.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
      }
      if (stage === 'auth') {
        if (buffered.length < 2)
          return
        const ulen = buffered[1]!
        if (buffered.length < 3 + ulen)
          return
        const plen = buffered[2 + ulen]!
        if (buffered.length < 3 + ulen + plen)
          return
        const username = buffered.subarray(2, 2 + ulen).toString()
        const password = buffered.subarray(3 + ulen, 3 + ulen + plen).toString()
        authSeen.push({ username, password })
        buffered = buffered.subarray(3 + ulen + plen)
        const ok = username === auth!.username && password === auth!.password
        client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
        if (!ok) {
          client.end()
          return
        }
        stage = 'request'
      }
      if (stage === 'request') {
        if (buffered.length < 5)
          return
        const atyp = buffered[3]!
        let host: string
        let offset: number
        if (atyp === 0x01) {
          if (buffered.length < 10)
            return
          host = [...buffered.subarray(4, 8)].join('.')
          offset = 8
        }
        else if (atyp === 0x03) {
          const len = buffered[4]!
          if (buffered.length < 7 + len)
            return
          host = buffered.subarray(5, 5 + len).toString()
          offset = 5 + len
        }
        else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }
        const port = buffered.readUInt16BE(offset)
        const rest = buffered.subarray(offset + 2)
        stage = 'piping'
        client.off('data', onData)
        tunnels.push(`${host}:${port}`)
        // 桩里域名一律解析到本机，测试不出外网
        const upstream = connect(port, '127.0.0.1', () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (rest.length > 0)
            upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        sockets.add(upstream)
        upstream.on('close', () => sockets.delete(upstream))
        upstream.on('error', () => client.destroy())
      }
    }
    client.on('data', onData)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    tunnels,
    authSeen,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets)
        socket.destroy()
      server.close(() => resolve())
    }),
  }
}

async function startGeoServer(): Promise<{ port: number, hits: string[], close: () => Promise<void> }> {
  const hits: string[] = []
  const server: HttpServer = createHttpServer((req, res) => {
    hits.push(`${req.method} ${req.url} host=${req.headers.host}`)
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/geo' })
      res.end()
      return
    }
    if (req.url === '/fail') {
      res.writeHead(503)
      res.end('down')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ip: '203.0.113.7', timezone: 'Asia/Tokyo', countryCode: 'JP', echo: req.headers['x-test'] ?? null }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

// SOCKS 代理下 geo 查询必须真的经代理发出去
describe('fetchThroughProxy via SOCKS5', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0)
      await cleanups.pop()!()
  })

  async function setup(auth?: { username: string, password: string }) {
    const geo = await startGeoServer()
    const socks = await startSocks5Stub(auth)
    cleanups.push(geo.close, socks.close)
    return { geo, socks }
  }

  it('sends the request through a socks5:// proxy', async () => {
    const { geo, socks } = await setup()
    const response = await fetchThroughProxy(
      `http://127.0.0.1:${geo.port}/geo`,
      { server: `socks5://127.0.0.1:${socks.port}` },
      { timeoutMs: 5_000, headers: { 'X-Test': 'yes' } },
    )
    expect(response.ok).toBe(true)
    expect(await response.json()).toMatchObject({ timezone: 'Asia/Tokyo', echo: 'yes' })
    expect(socks.tunnels).toEqual([`127.0.0.1:${geo.port}`])
  })

  it('lets the proxy resolve hostnames (no local DNS for the target)', async () => {
    const { geo, socks } = await setup()
    const response = await fetchThroughProxy(
      `http://geo.invalid:${geo.port}/geo`,
      { server: `socks5://127.0.0.1:${socks.port}` },
      { timeoutMs: 5_000 },
    )
    expect(response.status).toBe(200)
    expect(socks.tunnels).toEqual([`geo.invalid:${geo.port}`])
  })

  it('authenticates with the proxy credentials', async () => {
    const { geo, socks } = await setup({ username: 'u ser', password: 'p@ss:word' })
    const response = await fetchThroughProxy(
      `http://127.0.0.1:${geo.port}/geo`,
      { server: `socks5://127.0.0.1:${socks.port}`, username: 'u ser', password: 'p@ss:word' },
      { timeoutMs: 5_000 },
    )
    expect(response.status).toBe(200)
    expect(socks.authSeen).toEqual([{ username: 'u ser', password: 'p@ss:word' }])
  })

  it('fails instead of bypassing the proxy when the credentials are rejected', async () => {
    const { geo, socks } = await setup({ username: 'u', password: 'right' })
    await expect(fetchThroughProxy(
      `http://127.0.0.1:${geo.port}/geo`,
      { server: `socks5://127.0.0.1:${socks.port}`, username: 'u', password: 'wrong' },
      { timeoutMs: 5_000 },
    )).rejects.toThrow()
    expect(geo.hits).toEqual([])
  })

  it('follows redirects through the proxy and returns HTTP errors as responses', async () => {
    const { geo, socks } = await setup()
    const proxy = { server: `socks5://127.0.0.1:${socks.port}` }
    const redirected = await fetchThroughProxy(`http://127.0.0.1:${geo.port}/redirect`, proxy, { timeoutMs: 5_000 })
    expect(await redirected.json()).toMatchObject({ countryCode: 'JP' })
    const failed = await fetchThroughProxy(`http://127.0.0.1:${geo.port}/fail`, proxy, { timeoutMs: 5_000 })
    expect(failed.status).toBe(503)
    expect(socks.tunnels.length).toBeGreaterThanOrEqual(3)
  })

  it('GeoResolver.lookup works end to end over SOCKS5', async () => {
    const { geo, socks } = await setup()
    const result = await new GeoResolver().lookup({
      id: 't',
      name: 'local',
      url: `http://127.0.0.1:${geo.port}/geo`,
      method: 'GET',
      fieldMap: { ip: 'ip', timezone: 'timezone', countryCode: 'countryCode' },
    } as never, { proxy: { server: `socks5://127.0.0.1:${socks.port}` }, timeoutMs: 5_000, retries: 0 })
    expect(result.timezone).toBe('Asia/Tokyo')
    expect(socks.tunnels).toHaveLength(1)
  })
})
