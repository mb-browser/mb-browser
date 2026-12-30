import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserProxyProfileResponse, GeoLookupTemplate } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { stopActiveProxyTests, testBrowserProxyProfile, DEFAULT_PROXY_TEST_PROBE_URLS } from './proxy-test.js'

const VLESS = 'vless://11111111-2222-3333-4444-555555555555@node.example.com:443?security=tls&sni=node.example.com'

const TEMPLATE: GeoLookupTemplate = {
  id: 'tpl',
  name: 'geo.example',
  isDefault: true,
  url: 'https://geo.example/json',
  method: 'GET',
  headers: {},
  fieldMap: { ip: 'ip', timezone: 'tz', countryCode: 'cc', city: 'city' },
  localeMap: {},
  responseDataPath: null,
  successCodePath: null,
  successCodeValue: null,
}

const goodStub = `
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
const args = process.argv.slice(2)
const config = JSON.parse(readFileSync(args[args.indexOf('-f') + 1], 'utf8'))
createServer(() => {}).listen(config['mixed-port'], '127.0.0.1')
console.log('time="t" level=warning msg="[TCP] dial mb-proxy --> www.gstatic.com:443 error: reality handshake timeout"')
setInterval(() => {}, 1000)
`

const dnsOk = {
  fetchImpl: async () => new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }] }), {
    headers: { 'content-type': 'application/dns-json' },
  }),
}

interface CustomProxy { server: string | null, username?: string | null, password?: string | null }

function fakeApi(profile: BrowserProxyProfileResponse | null, custom: CustomProxy = { server: null }): ApiClient {
  return {
    getBrowserProxyProfile: vi.fn(async () => profile),
    getBrowserConfig: vi.fn(async () => ({
      geoLookupTemplateId: null,
      proxy: { server: custom.server, username: custom.username ?? null, bypass: null, hasPassword: Boolean(custom.password) },
    })),
    getBrowserLaunchSecrets: vi.fn(async () => ({ browserId: 'b1', proxyPassword: custom.password ?? null })),
    resolveGeoLookupTemplate: vi.fn(async () => TEMPLATE),
    getGeoLookupTemplate: vi.fn(async () => TEMPLATE),
  } as unknown as ApiClient
}

/** 探测地址回 204，geo 模板回一份 JSON；其余地址视为失败。 */
function okFetch(overrides: { probe?: (url: string) => Promise<Response>, geo?: () => Promise<Response> } = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    if ((DEFAULT_PROXY_TEST_PROBE_URLS as readonly string[]).includes(url))
      return overrides.probe ? overrides.probe(url) : new Response(null, { status: 204 })
    if (url === TEMPLATE.url) {
      return overrides.geo
        ? overrides.geo()
        : Response.json({ ip: '203.0.113.7', tz: 'Asia/Tokyo', cc: 'JP', city: 'Tokyo' })
    }
    throw new Error(`unexpected url ${url}`)
  }) as typeof fetch
}

const coreProfile: BrowserProxyProfileResponse = {
  id: 'p-core',
  name: 'JP VLESS',
  kind: 'core',
  config: { protocol: 'vless', link: VLESS },
}

describe('testBrowserProxyProfile', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mb-proxy-test-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function stub(body: string): Promise<string> {
    const file = join(root, `stub-${Math.random().toString(36).slice(2)}.mjs`)
    await writeFile(file, body, 'utf8')
    return file
  }

  function stagesOf(result: Awaited<ReturnType<typeof testBrowserProxyProfile>>) {
    return Object.fromEntries(result.stages.map(stage => [stage.stage, stage.status]))
  }

  it('core profile: starts a temporary core, reports egress and latency, then cleans up', async () => {
    const api = fakeApi(coreProfile)
    const result = await testBrowserProxyProfile({
      api,
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub(goodStub)],
      browsersRoot: root,
      dns: dnsOk,
      fetchImpl: okFetch(),
      fallbackTemplates: [],
    })
    expect(result.ok).toBe(true)
    if (!result.ok)
      return
    expect(result.egress).toEqual({ ip: '203.0.113.7', countryCode: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo' })
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(stagesOf(result)).toEqual({ core_binary: 'ok', core_start: 'ok', node_connect: 'ok', egress_lookup: 'ok' })
    // 凭据只经启动同款接口读取（服务端在那里写审计）
    expect(api.getBrowserProxyProfile).toHaveBeenCalledWith('b1', { purpose: 'test' })
    // 临时内核目录已回收
    expect(await readdir(join(root, '.mb-proxy-core')).catch(() => [])).toEqual([])
  })

  it('stopActiveProxyTests stops the temporary core of a test in flight', async () => {
    let probeStarted!: () => void
    const started = new Promise<void>(resolve => (probeStarted = resolve))
    const running = testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub(goodStub)],
      browsersRoot: root,
      dns: dnsOk,
      probeTimeoutMs: 20_000,
      // 探测挂住，模拟用户在测试进行中退出 / 登出
      fetchImpl: okFetch({
        probe: async () => {
          probeStarted()
          return new Promise<Response>(() => {})
        },
      }),
      fallbackTemplates: [],
    })
    await started
    const dirs = await readdir(join(root, '.mb-proxy-core'))
    expect(dirs).toHaveLength(1)
    await stopActiveProxyTests()
    expect(await readdir(join(root, '.mb-proxy-core')).catch(() => [])).toEqual([])
    void running
  })

  it('endpoint profile: skips the core stages', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi({ id: 'p-ep', name: 'HTTP', kind: 'endpoint', config: { server: 'http://proxy.example:8080' } }),
      browserId: 'b1',
      getProxyCoreBin: () => { throw new Error('must not be called') },
      browsersRoot: root,
      fetchImpl: okFetch(),
      fallbackTemplates: [],
    })
    expect(result.ok).toBe(true)
    expect(stagesOf(result)).toEqual({ core_binary: 'skipped', core_start: 'skipped', node_connect: 'ok', egress_lookup: 'ok' })
  })

  it('throws when neither a profile nor a custom proxy is set (nothing to test)', async () => {
    await expect(testBrowserProxyProfile({
      api: fakeApi(null),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      browsersRoot: root,
    })).rejects.toThrow(/No proxy is configured/)
  })

  it('custom HTTP proxy: tests the saved server and reads the password with purpose=test', async () => {
    const api = fakeApi(null, { server: 'http://proxy.example:8080', username: 'u', password: 'secret' })
    const result = await testBrowserProxyProfile({
      api,
      browserId: 'b1',
      getProxyCoreBin: () => { throw new Error('must not be called') },
      browsersRoot: root,
      fetchImpl: okFetch(),
      fallbackTemplates: [],
    })
    expect(result).toMatchObject({ ok: true, profileId: null, profileName: null, kind: 'endpoint' })
    expect(stagesOf(result)).toEqual({ core_binary: 'skipped', core_start: 'skipped', node_connect: 'ok', egress_lookup: 'ok' })
    expect(api.getBrowserLaunchSecrets).toHaveBeenCalledWith('b1', { purpose: 'test' })
  })

  it('authenticated SOCKS5 (custom or profile) runs through a temporary core like a real launch', async () => {
    for (const api of [
      fakeApi(null, { server: 'socks5://127.0.0.1:1080', username: 'u', password: 'secret' }),
      fakeApi({ id: 'p-s5', name: 'S5', kind: 'endpoint', config: { server: 'socks5://127.0.0.1:1080', username: 'u', password: 'secret' } }),
    ]) {
      const result = await testBrowserProxyProfile({
        api,
        browserId: 'b1',
        getProxyCoreBin: () => process.execPath,
        binArgs: [await stub(goodStub)],
        browsersRoot: root,
        dns: dnsOk,
        fetchImpl: okFetch(),
        fallbackTemplates: [],
      })
      expect(stagesOf(result)).toEqual({ core_binary: 'ok', core_start: 'ok', node_connect: 'ok', egress_lookup: 'ok' })
    }
    expect(await readdir(join(root, '.mb-proxy-core')).catch(() => [])).toEqual([])
  })

  it('core_binary: lock verification error carries its code and message', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => {
        throw Object.assign(new Error('proxy core binary sha256 mismatch (/x/mihomo)'), { code: 'proxy_core_binary_invalid' })
      },
      browsersRoot: root,
    })
    expect(result).toMatchObject({ ok: false, failedStage: 'core_binary', code: 'proxy_core_binary_invalid' })
    if (!result.ok)
      expect(result.detail).toMatch(/sha256 mismatch/)
    expect(stagesOf(result)).toEqual({ core_binary: 'failed', core_start: 'not_run', node_connect: 'not_run', egress_lookup: 'not_run' })
  })

  it('core_start: includes the core log tail when the core exits', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub('console.log(\'time="t" level=fatal msg="Parse config error: bad reality-opts"\'); process.exit(1)')],
      browsersRoot: root,
      dns: dnsOk,
    })
    expect(result).toMatchObject({ ok: false, failedStage: 'core_start', code: 'proxy_core_start_failed' })
    if (!result.ok)
      expect(result.logTail).toEqual(['[fatal] Parse config error: bad reality-opts'])
  })

  it('node_connect: node hostname that does not resolve is attributed to connecting, not starting', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub(goodStub)],
      browsersRoot: root,
      dns: { fetchImpl: async () => new Response(JSON.stringify({ Status: 3 }), { headers: { 'content-type': 'application/dns-json' } }) },
    })
    expect(result).toMatchObject({ ok: false, failedStage: 'node_connect', code: 'proxy_core_dns_failed' })
    expect(stagesOf(result)).toMatchObject({ core_binary: 'ok', core_start: 'ok', node_connect: 'failed' })
  })

  it('node_connect: probe failure explains the cause and attaches the core log', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub(goodStub)],
      browsersRoot: root,
      dns: dnsOk,
      fetchImpl: okFetch({
        probe: async () => {
          throw new TypeError('fetch failed', { cause: new Error('Proxy response (502) !== 200 when HTTP Tunneling') })
        },
      }),
    })
    expect(result).toMatchObject({ ok: false, failedStage: 'node_connect' })
    if (!result.ok) {
      expect(result.detail).toMatch(/^all probes failed: /)
      expect(result.detail).toContain('www.gstatic.com: fetch failed: Proxy response (502) !== 200 when HTTP Tunneling')
      expect(result.detail).toContain('cp.cloudflare.com: ')
      expect(result.logTail.join('\n')).toMatch(/reality handshake timeout/)
    }
  })

  it('node_connect: passes when only some probe hosts are blocked by the node exit', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub(goodStub)],
      browsersRoot: root,
      dns: dnsOk,
      fetchImpl: okFetch({
        probe: async (url) => {
          if (url.includes('gstatic'))
            throw new TypeError('fetch failed', { cause: new Error('connection reset') })
          return new Response(null, { status: 204 })
        },
      }),
      fallbackTemplates: [],
    })
    expect(result.ok).toBe(true)
  })

  it('egress_lookup: geo failure reports every provider reason', async () => {
    const result = await testBrowserProxyProfile({
      api: fakeApi(coreProfile),
      browserId: 'b1',
      getProxyCoreBin: () => process.execPath,
      binArgs: [await stub(goodStub)],
      browsersRoot: root,
      dns: dnsOk,
      fetchImpl: okFetch({ geo: async () => new Response('nope', { status: 503 }) }),
      fallbackTemplates: [],
    })
    expect(result).toMatchObject({ ok: false, failedStage: 'egress_lookup', code: 'geo_lookup_failed' })
    if (!result.ok)
      expect(result.detail).toMatch(/geo\.example: Geo lookup failed: HTTP 503/)
    expect(stagesOf(result)).toMatchObject({ node_connect: 'ok', egress_lookup: 'failed' })
  })
})
