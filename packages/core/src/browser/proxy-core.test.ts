import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  appendProxyCoreLogTail,
  buildMihomoConfig,
  DEFAULT_PROXY_CORE_DNS_SERVERS,
  formatProxyCoreLogLine,
  ProxyCoreLogBuffer,
  MIHOMO_PROXY_NAME,
  ProxyCoreError,
  resolveProxyCoreDns,
  socks5UpstreamForEndpoint,
  startProxyCore,
} from './proxy-core.js'

const VLESS_TLS = 'vless://11111111-2222-3333-4444-555555555555@node.example.com:443?security=tls&sni=cdn.example.com&type=ws&path=%2Fws&host=cdn.example.com&fp=chrome#HK'
const VLESS_REALITY = 'vless://11111111-2222-3333-4444-555555555555@node.example.com:8443?security=reality&pbk=PUBKEY&sid=ab12&flow=xtls-rprx-vision'
const VLESS_PLAIN = 'vless://11111111-2222-3333-4444-555555555555@node.example.com:80?type=grpc&serviceName=svc'

// 链接解析的完整用例在 shared/proxy-nodes.test.ts；这里只确认 core 生成的 mihomo 条目与旧行为一致
describe('vless links → mihomo proxy', () => {
  const proxyOf = (link: string) => (buildMihomoConfig({ protocol: 'vless', link }, 1) as any).proxies[0]

  it('maps tls + ws params', () => {
    expect(proxyOf(VLESS_TLS)).toMatchObject({
      type: 'vless',
      uuid: '11111111-2222-3333-4444-555555555555',
      server: 'node.example.com',
      port: 443,
      tls: true,
      servername: 'cdn.example.com',
      network: 'ws',
      'ws-opts': { path: '/ws', headers: { Host: 'cdn.example.com' } },
      'client-fingerprint': 'chrome',
    })
  })

  it('maps reality + flow and defaults the fingerprint', () => {
    expect(proxyOf(VLESS_REALITY)).toMatchObject({
      flow: 'xtls-rprx-vision',
      'client-fingerprint': 'chrome',
      'reality-opts': { 'public-key': 'PUBKEY', 'short-id': 'ab12' },
    })
  })

  it('maps the grpc service name without tls', () => {
    expect(proxyOf(VLESS_PLAIN)).toMatchObject({ network: 'grpc', tls: false, 'grpc-opts': { 'grpc-service-name': 'svc' } })
  })

  it('rejects mismatched and incomplete links with a stable code', () => {
    expect(() => proxyOf('trojan://x@h:443')).toThrow(ProxyCoreError)
    expect(() => proxyOf('vless://@h:443')).toThrow(/missing uuid/)
    expect(() => proxyOf('not a url')).toThrow(ProxyCoreError)
    expect(() => proxyOf('vless://uuid@h:443?security=reality')).toThrow(/requires pbk/)
  })
})

describe('buildMihomoConfig', () => {
  it('renders a loopback-only single-outbound config', () => {
    const config = buildMihomoConfig({ protocol: 'vless', link: VLESS_TLS }, 45678) as any
    expect(config['mixed-port']).toBe(45678)
    expect(config['allow-lan']).toBe(false)
    expect(config['bind-address']).toBe('127.0.0.1')
    expect(config.proxies[0]).toMatchObject({ type: 'vless', server: 'node.example.com', port: 443 })
    expect(config.rules).toEqual([`MATCH,${config.proxies[0].name}`])
    expect(config.dns['proxy-server-nameserver']).toEqual([...DEFAULT_PROXY_CORE_DNS_SERVERS])
  })

  it('honors explicit DNS overrides', () => {
    const config = buildMihomoConfig({ protocol: 'vless', link: VLESS_TLS }, 45679, {
      nameservers: ['https://doh.pub/dns-query'],
      proxyServerNameservers: ['https://dns.alidns.com/dns-query'],
    }) as any
    expect(config.dns.nameserver).toEqual(['https://doh.pub/dns-query'])
    expect(config.dns['proxy-server-nameserver']).toEqual(['https://dns.alidns.com/dns-query'])
  })

  it('renders every supported protocol', () => {
    const vmess = `vmess://${btoa(JSON.stringify({ add: 'vm.example.com', port: 443, id: '11111111-2222-3333-4444-555555555555', net: 'tcp', tls: 'tls' }))}`
    const types = [
      { protocol: 'vmess', link: vmess },
      { protocol: 'trojan', link: 'trojan://pw@tr.example.com:443' },
      { protocol: 'ss', link: `ss://${btoa('aes-128-gcm:pw')}@ss.example.com:8388` },
      { protocol: 'hysteria2', link: 'hy2://pw@hy.example.com:443' },
    ].map(profile => (buildMihomoConfig(profile as any, 1) as any).proxies[0].type)
    expect(types).toEqual(['vmess', 'trojan', 'ss', 'hysteria2'])
  })

  it('renders an authenticated socks5 upstream', () => {
    const config = buildMihomoConfig({ protocol: 'socks5', node: { server: 'socks.example.com', port: 1080, username: 'u', password: 'p' } }, 1) as any
    expect(config.proxies[0]).toEqual({ name: MIHOMO_PROXY_NAME, type: 'socks5', server: 'socks.example.com', port: 1080, udp: true, username: 'u', password: 'p' })
    expect(() => buildMihomoConfig({ protocol: 'socks5', node: { server: 'h', port: 0 } }, 1)).toThrow(/requires server and port/)
  })
})

describe('startProxyCore lifecycle', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mb-proxy-core-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function writeStub(name: string, body: string): Promise<string> {
    const file = join(root, `${name}.mjs`)
    await writeFile(file, body, 'utf8')
    return file
  }

  function portOpen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.setTimeout(300)
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('timeout', () => {
        socket.destroy()
        resolve(false)
      })
      socket.once('error', () => resolve(false))
    })
  }

  const goodStub = `
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
const args = process.argv.slice(2)
const configPath = args[args.indexOf('-f') + 1]
const config = JSON.parse(readFileSync(configPath, 'utf8'))
createServer(() => {}).listen(config['mixed-port'], '127.0.0.1')
setInterval(() => {}, 1000)
`

  const badStub = 'process.exit(3)\n'

  const dnsStub = {
    fetchImpl: async () => new Response(JSON.stringify({
      Status: 0,
      Answer: [{ type: 1, data: '127.0.0.1' }],
    }), { headers: { 'content-type': 'application/dns-json' } }),
  }

  it('starts, serves the port, and stops cleanly (config dir removed)', async () => {
    const stub = await writeStub('good', goodStub)
    const dir = join(root, 'instance-1', '.proxy-core')
    const handle = await startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir,
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    })
    expect(await portOpen(handle.port)).toBe(true)
    // 就绪后含凭据的配置文件已删除（stub 在监听前已按配置里的 mixed-port 启动）
    await expect(readFile(join(dir, 'config.json'), 'utf8')).rejects.toThrow()

    await handle.stop()
    expect(await portOpen(handle.port)).toBe(false)
    await expect(readFile(join(dir, 'config.json'), 'utf8')).rejects.toThrow()
  })

  it('starts and stops multiple instances without leaking ports or dirs', async () => {
    const stub = await writeStub('multi', goodStub)
    const handles = await Promise.all(Array.from({ length: 4 }, (_, index) => startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir: join(root, `instance-multi-${index}`, '.proxy-core'),
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    })))

    expect(new Set(handles.map(handle => handle.port)).size).toBe(handles.length)
    for (const handle of handles)
      expect(await portOpen(handle.port)).toBe(true)

    await Promise.all(handles.map(handle => handle.stop()))
    for (const [index, handle] of handles.entries()) {
      expect(await portOpen(handle.port)).toBe(false)
      await expect(readFile(join(root, `instance-multi-${index}`, '.proxy-core', 'config.json'), 'utf8'))
        .rejects.toThrow()
    }
  })

  it('treats repeated and concurrent stop calls as one idempotent teardown', async () => {
    const stub = await writeStub('idempotent', goodStub)
    const dir = join(root, 'instance-idempotent', '.proxy-core')
    const handle = await startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir,
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    })

    await Promise.all([handle.stop(), handle.stop(), handle.stop()])
    expect(await portOpen(handle.port)).toBe(false)
    await expect(readFile(join(dir, 'config.json'), 'utf8')).rejects.toThrow()
    // 回收完成后再次 stop 仍应是幂等的 no-op
    await expect(handle.stop()).resolves.toBeUndefined()
  })

  it('missing binary → ProxyCoreError with a code, not an uncaught error event', async () => {
    const dir = join(root, 'instance-missing', '.proxy-core')
    const err = await startProxyCore({
      bin: join(root, 'does-not-exist', 'mihomo'),
      dir,
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    }).catch(e => e)
    expect(err).toBeInstanceOf(ProxyCoreError)
    expect(err.code).toBe('proxy_core_spawn_failed')
    expect(String(err.message)).toMatch(/ENOENT/)
    await expect(readFile(join(dir, 'config.json'), 'utf8')).rejects.toThrow()
  })

  it('fails fast when the core exits before becoming ready', async () => {
    const stub = await writeStub('bad', badStub)
    await expect(startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir: join(root, 'instance-2', '.proxy-core'),
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    })).rejects.toThrow(/exited before ready/)
  })

  it('keeps the core log and attaches its tail when the core exits before ready', async () => {
    const stub = await writeStub('fatal', `
process.stdout.write('time="2026-12-27T00:00:00Z" level=info msg="Start initial configuration"\\n')
process.stdout.write('time="2026-12-27T00:00:00Z" level=fatal msg="Parse config error: proxy 11111111-2222-3333-4444-555555555555 invalid"')
process.exit(1)
`)
    const err = await startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir: join(root, 'instance-fatal', '.proxy-core'),
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    }).catch(e => e)
    expect(err).toBeInstanceOf(ProxyCoreError)
    expect(err.code).toBe('proxy_core_start_failed')
    // 最后一行没有换行符也要收进来；UUID 打码
    expect(err.logTail).toEqual([
      '[info] Start initial configuration',
      '[fatal] Parse config error: proxy *** invalid',
    ])
    expect(err.message).toMatch(/exited before ready .*proxy core log: .*Parse config error/)
    expect(err.message).not.toContain('11111111-2222')
  })

  it('exposes the running core log through the handle', async () => {
    const stub = await writeStub('logging', `${goodStub}
console.log('time="x" level=warning msg="[TCP] dial mb-proxy --> www.gstatic.com:443 error: reality handshake timeout"')
`)
    const handle = await startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir: join(root, 'instance-logging', '.proxy-core'),
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: dnsStub,
    })
    try {
      await expect.poll(() => handle.logTail().length).toBe(1)
      expect(handle.logTail()[0]).toBe('[warning] [TCP] dial mb-proxy --> www.gstatic.com:443 error: reality handshake timeout')
      const err = appendProxyCoreLogTail(new Error('Geo lookup failed'), handle) as Error
      expect(err.message).toMatch(/^Geo lookup failed; proxy core log: .*reality handshake timeout/)
    }
    finally {
      await handle.stop()
    }
  })

  it('fails fast when a domain node cannot be resolved', async () => {
    const stub = await writeStub('preflight-good', goodStub)
    await expect(startProxyCore({
      bin: process.execPath,
      binArgs: [stub],
      dir: join(root, 'instance-3', '.proxy-core'),
      profile: { protocol: 'vless', link: VLESS_TLS },
      dns: {
        fetchImpl: async () => new Response(JSON.stringify({ Status: 3 }), {
          headers: { 'content-type': 'application/dns-json' },
        }),
      },
    })).rejects.toThrow(/did not resolve/)
  })
})

describe('formatProxyCoreLogLine', () => {
  it('keeps level + msg, unescapes quotes, masks UUIDs and URL credentials', () => {
    expect(formatProxyCoreLogLine('time="t" level=error msg="dial \\"node\\" vless://11111111-2222-3333-4444-555555555555@h:443 failed"'))
      .toBe('[error] dial "node" vless://***@h:443 failed')
  })

  it('passes through unstructured lines and drops blanks', () => {
    expect(formatProxyCoreLogLine('  panic: boom  ')).toBe('panic: boom')
    expect(formatProxyCoreLogLine('   ')).toBeNull()
  })

  it('masks the node credential even when it is not UUID-shaped', () => {
    // mihomo 接受任意字符串作 uuid（映射成 UUIDv5），正则遮不到
    expect(formatProxyCoreLogLine('level=error msg="auth failed for my-secret-id on node"', ['my-secret-id']))
      .toBe('[error] auth failed for *** on node')
  })
})

describe('ProxyCoreLogBuffer', () => {
  it('joins lines split across chunks and masks the credential', () => {
    const buf = new ProxyCoreLogBuffer(['my-secret-id'])
    buf.push('stderr', 'level=info msg="dial my-sec')
    buf.push('stderr', 'ret-id ok"\nlevel=warn msg="second"\n')
    expect(buf.tail()).toEqual(['[info] dial *** ok', '[warn] second'])
  })

  it('caps a line that never ends instead of buffering it forever', () => {
    const buf = new ProxyCoreLogBuffer()
    const chunk = 'x'.repeat(4096)
    for (let i = 0; i < 1000; i++)
      buf.push('stdout', chunk)
    // 约 4 MiB 没有换行：攒着的半行必须有上限
    const pending = (buf as unknown as { partial: Map<string, string> }).partial.get('stdout') ?? ''
    expect(pending.length).toBeLessThanOrEqual(8 * 1024)
    buf.push('stdout', 'tail-of-long-line\nnext line\n')
    const tail = buf.tail()
    expect(tail).toHaveLength(2)
    expect(tail[0]!.length).toBeLessThanOrEqual(401)
    expect(tail[0]).toMatch(/^x+/)
    expect(tail[1]).toBe('next line')
  })
})

describe('resolveProxyCoreDns', () => {
  it('uses built-in defaults and env overrides', () => {
    const defaults = resolveProxyCoreDns({}, {})
    expect(defaults.nameservers).toEqual([...DEFAULT_PROXY_CORE_DNS_SERVERS])
    expect(defaults.proxyServerNameservers).toEqual([...DEFAULT_PROXY_CORE_DNS_SERVERS])

    const fromEnv = resolveProxyCoreDns({}, {
      MB_PROXY_DNS_SERVERS: 'https://doh.pub/dns-query',
      MB_PROXY_SERVER_DNS_SERVERS: 'https://dns.alidns.com/dns-query',
    })
    expect(fromEnv.nameservers).toEqual(['https://doh.pub/dns-query'])
    expect(fromEnv.proxyServerNameservers).toEqual(['https://dns.alidns.com/dns-query'])
  })

  it('lets explicit options win and rejects non-TLS schemes', () => {
    const explicit = resolveProxyCoreDns(
      { nameservers: ['tls://1.1.1.1'] },
      { MB_PROXY_DNS_SERVERS: 'https://doh.pub/dns-query' },
    )
    expect(explicit.nameservers).toEqual(['tls://1.1.1.1'])
    expect(explicit.proxyServerNameservers).toEqual(['tls://1.1.1.1'])

    expect(() => resolveProxyCoreDns({}, { MB_PROXY_DNS_SERVERS: 'http://example.com/dns-query' }))
      .toThrow(/must use https/)
  })
})
describe('buildMihomoConfig — 明文节点字段（ADR-021）', () => {
  it('renders a tls + ws node from structured fields', () => {
    const config = buildMihomoConfig({
      protocol: 'vless',
      node: {
        name: 'yaml-node',
        server: 'node.example.com',
        port: 443,
        uuid: '11111111-2222-3333-4444-555555555555',
        tls: true,
        servername: 'cdn.example.com',
        network: 'ws',
        wsPath: '/ws',
        wsHost: 'cdn.example.com',
        clientFingerprint: 'chrome',
        skipCertVerify: true,
      },
    }, 12345) as any

    expect(config.proxies[0]).toMatchObject({
      // 配置里用固定名，节点名不进配置
      name: MIHOMO_PROXY_NAME,
      type: 'vless',
      server: 'node.example.com',
      port: 443,
      tls: true,
      servername: 'cdn.example.com',
      'client-fingerprint': 'chrome',
      'skip-cert-verify': true,
      'ws-opts': { path: '/ws', headers: { Host: 'cdn.example.com' } },
    })
  })

  it('rejects an empty core config and reality without tls', () => {
    expect(() => buildMihomoConfig({ protocol: 'vless' } as never, 1234))
      .toThrow(/link or node is required/)
    expect(() => buildMihomoConfig({
      protocol: 'vless',
      node: {
        server: 'h',
        port: 443,
        uuid: 'u',
        tls: false,
        realityPublicKey: 'PUB',
      },
    }, 1234)).toThrow(/reality requires tls/)
  })
})

// 节点名来自用户输入，不能进规则字符串
describe('buildMihomoConfig proxy name', () => {
  it('uses a fixed proxy name so a comma in the node name cannot break the rule', () => {
    const config = buildMihomoConfig({
      protocol: 'vless',
      node: { name: 'HK, 01 #premium', server: 'node.example.com', port: 443, uuid: '11111111-1111-4111-8111-111111111111', tls: true },
    } as never, 7890) as { proxies: Array<{ name: string }>, rules: string[] }
    expect(config.proxies).toHaveLength(1)
    expect(config.proxies[0]!.name).toBe(MIHOMO_PROXY_NAME)
    expect(config.rules).toEqual([`MATCH,${MIHOMO_PROXY_NAME}`])
    expect(MIHOMO_PROXY_NAME).toMatch(/^[a-z0-9-]+$/)
  })

  it('proxy core errors carry a stable code', () => {
    try {
      buildMihomoConfig({ protocol: 'vless' } as never, 7890)
      expect.unreachable()
    }
    catch (err) {
      expect(err).toBeInstanceOf(ProxyCoreError)
      expect((err as ProxyCoreError).code).toBe('proxy_core_config_invalid')
    }
  })
})

// Chromium 不支持 SOCKS5 认证：只有这种端点改走内核，其余照旧交给浏览器
describe('socks5UpstreamForEndpoint', () => {
  it('routes authenticated socks5 through the core', () => {
    expect(socks5UpstreamForEndpoint({ server: 'socks5://s.example.com:1081', username: 'u', password: 'p' }))
      .toEqual({ protocol: 'socks5', node: { server: 's.example.com', port: 1081, username: 'u', password: 'p' } })
    expect(socks5UpstreamForEndpoint({ server: 'socks5h://[2001:db8::1]', password: 'p' })?.node)
      .toEqual({ server: '2001:db8::1', port: 1080, username: null, password: 'p' })
  })

  it('leaves http(s) and unauthenticated socks to the browser', () => {
    expect(socks5UpstreamForEndpoint({ server: 'http://h:8080', username: 'u', password: 'p' })).toBeNull()
    expect(socks5UpstreamForEndpoint({ server: 'h:8080', username: 'u', password: 'p' })).toBeNull()
    expect(socks5UpstreamForEndpoint({ server: 'socks5://h:1080' })).toBeNull()
    expect(socks5UpstreamForEndpoint(null)).toBeNull()
  })

  it('rejects credentials embedded in the server', () => {
    expect(() => socks5UpstreamForEndpoint({ server: 'socks5://a:b@h:1080', username: 'u' })).toThrow(ProxyCoreError)
  })
})
