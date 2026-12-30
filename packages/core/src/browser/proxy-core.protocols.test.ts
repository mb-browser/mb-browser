import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createConnection, createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetchThroughProxy } from '../geo/proxy-fetch.js'
import { startProxyCore, type ProxyCoreSource } from './proxy-core.js'

/**
 * 各协议端到端：本机起一个 mihomo 当「节点」（vless / vmess / trojan / ss / hysteria2 / socks5 入站），
 * 客户端经 startProxyCore 起真实内核连过去，再经本地 HTTP 端口访问本机 HTTP 服务。
 * 需要真实 mihomo 与 openssl（TLS 入站的自签证书），默认跳过：
 *   MB_PROXY_CORE_IT_BIN=apps/desktop/vendor/proxy-core/mihomo pnpm --filter @mb-browser/core exec vitest run src/browser/proxy-core.protocols.test.ts
 */

const BIN = process.env.MB_PROXY_CORE_IT_BIN?.trim()
const enabled = Boolean(BIN && existsSync(BIN))

const UUID = '6f0b5b0e-3c0b-4a4b-9d3e-0b8c7f1a2d3e'
const PASSWORD = 'it-pass-0123456789'

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      srv.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port')))
    })
  })
}

describe.skipIf(!enabled)('proxy core protocols (real mihomo)', () => {
  let root: string
  let target: Server
  let targetUrl: string
  let node: ChildProcess
  let nodeLog = ''
  const ports: Record<string, number> = {}

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'mb-proxy-it-'))
    const marker = `marker-${Date.now()}`
    target = createServer((_, res) => res.end(marker))
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
    const address = target.address()
    targetUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`

    // TLS 入站（vless / trojan / hysteria2）用自签证书，客户端 skip-cert-verify
    const cert = join(root, 'cert.pem')
    const key = join(root, 'key.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' })

    for (const name of ['vless', 'vmess', 'trojan', 'ss', 'hysteria2', 'socks', 'vmessWs', 'trojanGrpc'])
      ports[name] = await freePort()
    const listen = '127.0.0.1'
    const config = {
      'log-level': 'warning',
      'allow-lan': false,
      listeners: [
        { name: 'vless-in', type: 'vless', listen, port: ports.vless, users: [{ username: 'u', uuid: UUID }], certificate: cert, 'private-key': key },
        { name: 'vmess-in', type: 'vmess', listen, port: ports.vmess, users: [{ username: 'u', uuid: UUID, alterId: 0 }] },
        { name: 'trojan-in', type: 'trojan', listen, port: ports.trojan, users: [{ username: 'u', password: PASSWORD }], certificate: cert, 'private-key': key },
        { name: 'ss-in', type: 'shadowsocks', listen, port: ports.ss, cipher: 'aes-128-gcm', password: PASSWORD, udp: true },
        { name: 'hy2-in', type: 'hysteria2', listen, port: ports.hysteria2, users: { u: PASSWORD }, certificate: cert, 'private-key': key },
        { name: 'socks-in', type: 'socks', listen, port: ports.socks, users: [{ username: 'su', password: PASSWORD }] },
        { name: 'vmess-ws-in', type: 'vmess', listen, port: ports.vmessWs, users: [{ username: 'u', uuid: UUID, alterId: 0 }], 'ws-path': '/ray' },
        { name: 'trojan-grpc-in', type: 'trojan', listen, port: ports.trojanGrpc, users: [{ username: 'u', password: PASSWORD }], certificate: cert, 'private-key': key, 'grpc-service-name': 'tunnel' },
      ],
      rules: ['MATCH,DIRECT'],
    }
    const configPath = join(root, 'node.json')
    await writeFile(configPath, JSON.stringify(config))
    node = spawn(BIN!, ['-f', configPath, '-d', root], { stdio: ['ignore', 'pipe', 'pipe'] })
    node.stdout?.on('data', (d: Buffer) => { nodeLog += d.toString() })
    node.stderr?.on('data', (d: Buffer) => { nodeLog += d.toString() })
    // 等 TCP 入站全部可连（hysteria2 是 UDP，跟着一起就绪）
    const deadline = Date.now() + 10_000
    for (const name of ['vless', 'vmess', 'trojan', 'ss', 'socks', 'vmessWs', 'trojanGrpc']) {
      while (true) {
        const open = await new Promise<boolean>((resolve) => {
          const sock = createConnection({ host: listen, port: ports[name] }, () => { sock.destroy(); resolve(true) })
          sock.once('error', () => resolve(false))
        })
        if (open)
          break
        if (Date.now() > deadline)
          throw new Error(`node listener ${name} not ready:\n${nodeLog}`)
        await new Promise(r => setTimeout(r, 100))
      }
    }
    expect(await readFile(cert, 'utf8')).toContain('BEGIN CERTIFICATE')
  }, 30_000)

  afterAll(async () => {
    node?.kill('SIGKILL')
    await new Promise<void>(resolve => target?.close(() => resolve()))
    if (root)
      await rm(root, { recursive: true, force: true })
  })

  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const cases: Array<[string, () => ProxyCoreSource]> = [
    ['vless (link)', () => ({ protocol: 'vless', link: `vless://${UUID}@127.0.0.1:${ports.vless}?security=tls&sni=localhost&allowInsecure=1&type=tcp#it` })],
    ['vmess (link)', () => ({ protocol: 'vmess', link: `vmess://${b64(JSON.stringify({ v: '2', ps: 'it', add: '127.0.0.1', port: ports.vmess, id: UUID, aid: 0, scy: 'auto', net: 'tcp' }))}` })],
    ['trojan (link)', () => ({ protocol: 'trojan', link: `trojan://${PASSWORD}@127.0.0.1:${ports.trojan}?sni=localhost&allowInsecure=1#it` })],
    ['shadowsocks (link)', () => ({ protocol: 'ss', link: `ss://${b64(`aes-128-gcm:${PASSWORD}`)}@127.0.0.1:${ports.ss}#it` })],
    ['hysteria2 (link)', () => ({ protocol: 'hysteria2', link: `hy2://${PASSWORD}@127.0.0.1:${ports.hysteria2}/?sni=localhost&insecure=1#it` })],
    ['hysteria2 (node)', () => ({ protocol: 'hysteria2', node: { server: '127.0.0.1', port: ports.hysteria2!, password: PASSWORD, sni: 'localhost', skipCertVerify: true } })],
    ['vmess over ws (link)', () => ({ protocol: 'vmess', link: `vmess://${b64(JSON.stringify({ add: '127.0.0.1', port: ports.vmessWs, id: UUID, aid: 0, net: 'ws', path: '/ray', host: 'localhost' }))}` })],
    ['trojan over grpc (link)', () => ({ protocol: 'trojan', link: `trojan://${PASSWORD}@127.0.0.1:${ports.trojanGrpc}?type=grpc&serviceName=tunnel&sni=localhost&allowInsecure=1` })],
    ['socks5 with auth', () => ({ protocol: 'socks5', node: { server: '127.0.0.1', port: ports.socks!, username: 'su', password: PASSWORD } })],
  ]

  for (const [label, source] of cases) {
    it(`reaches the target through ${label}`, async () => {
      const handle = await startProxyCore({ bin: BIN!, dir: join(root, `client-${label.replace(/\W+/g, '-')}`), profile: source() })
      try {
        const res = await fetchThroughProxy(targetUrl, { server: `http://127.0.0.1:${handle.port}` }, { timeoutMs: 10_000 })
        expect(res.status).toBe(200)
        expect(await res.text()).toMatch(/^marker-/)
      }
      catch (err) {
        throw new Error(`${label} failed: ${String(err)}\nclient log:\n${handle.logTail().join('\n')}\nnode log:\n${nodeLog.slice(-2000)}`)
      }
      finally {
        await handle.stop()
      }
    }, 30_000)
  }

  it('fails a wrong socks5 password instead of connecting', async () => {
    const handle = await startProxyCore({ bin: BIN!, dir: join(root, 'client-bad-socks'), profile: { protocol: 'socks5', node: { server: '127.0.0.1', port: ports.socks!, username: 'su', password: 'wrong-password' } } })
    try {
      const res = await fetchThroughProxy(targetUrl, { server: `http://127.0.0.1:${handle.port}` }, { timeoutMs: 8_000 }).catch(() => null)
      expect(res === null || res.status >= 500).toBe(true)
    }
    finally {
      await handle.stop()
    }
  }, 30_000)
})
