import { describe, expect, it } from 'vitest'
import {
  clashProxyToNode,
  normalizeProxyNode,
  parseProxyLink,
  proxyNodeSecrets,
  proxyNodeToClash,
  proxyProtocolOfLink,
  ProxyNodeError,
  resolveProxyCoreConfig,
} from './proxy-nodes.js'

const UUID = '11111111-2222-3333-4444-555555555555'
const b64 = (s: string) => btoa(s)
const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

describe('parseProxyLink: vless', () => {
  it('parses tls + ws and keeps the transport fields', () => {
    const parsed = parseProxyLink(`vless://${UUID}@example.com:443?security=tls&type=ws&path=%2Fws&host=cdn.example.com&sni=sni.example.com#JP-01`)
    expect(parsed).toEqual({
      protocol: 'vless',
      node: {
        server: 'example.com',
        port: 443,
        uuid: UUID,
        name: 'JP-01',
        tls: true,
        servername: 'sni.example.com',
        network: 'ws',
        wsPath: '/ws',
        wsHost: 'cdn.example.com',
      },
    })
  })

  it('parses reality and defaults the fingerprint to chrome in mihomo output', () => {
    const parsed = parseProxyLink(`vless://${UUID}@1.2.3.4:443?security=reality&pbk=PUBKEY&sid=ab&flow=xtls-rprx-vision&sni=www.apple.com`)
    expect(proxyNodeToClash(parsed)).toMatchObject({
      type: 'vless',
      tls: true,
      flow: 'xtls-rprx-vision',
      servername: 'www.apple.com',
      'client-fingerprint': 'chrome',
      'reality-opts': { 'public-key': 'PUBKEY', 'short-id': 'ab' },
    })
  })

  it('rejects reality without pbk, missing parts and unknown transports', () => {
    expect(() => parseProxyLink(`vless://${UUID}@h:443?security=reality`)).toThrow(/requires pbk/)
    expect(() => parseProxyLink('vless://@h:443')).toThrow(/missing uuid/)
    expect(() => parseProxyLink(`vless://${UUID}@h:443?type=kcp`)).toThrow(/unsupported transport/)
  })
})

describe('parseProxyLink: vmess', () => {
  it('decodes the v2rayN base64 JSON form', () => {
    const json = { v: '2', ps: 'HK', add: 'vm.example.com', port: '8443', id: UUID, aid: '0', scy: 'auto', net: 'ws', type: 'none', host: 'cdn.example.com', path: '/ray', tls: 'tls', sni: '' }
    const parsed = parseProxyLink(`vmess://${b64(JSON.stringify(json))}`)
    expect(parsed).toEqual({
      protocol: 'vmess',
      node: {
        server: 'vm.example.com',
        port: 8443,
        uuid: UUID,
        alterId: 0,
        cipher: 'auto',
        name: 'HK',
        tls: true,
        servername: 'cdn.example.com',
        network: 'ws',
        wsPath: '/ray',
        wsHost: 'cdn.example.com',
      },
    })
    expect(proxyNodeToClash(parsed)).toMatchObject({ type: 'vmess', alterId: 0, cipher: 'auto', tls: true, 'ws-opts': { path: '/ray', headers: { Host: 'cdn.example.com' } } })
  })

  it('handles grpc via path and rejects unsupported transports or headers', () => {
    const grpc = parseProxyLink(`vmess://${b64(JSON.stringify({ add: 'h', port: 443, id: UUID, net: 'grpc', path: 'svc', tls: 'tls' }))}`)
    expect(grpc.node).toMatchObject({ network: 'grpc', grpcServiceName: 'svc' })
    expect(() => parseProxyLink(`vmess://${b64(JSON.stringify({ add: 'h', port: 443, id: UUID, net: 'kcp' }))}`)).toThrow(/unsupported vmess transport/)
    expect(() => parseProxyLink(`vmess://${b64(JSON.stringify({ add: 'h', port: 443, id: UUID, net: 'tcp', type: 'http' }))}`)).toThrow(/tcp header/)
    expect(() => parseProxyLink('vmess://not-base64!!')).toThrow(ProxyNodeError)
  })
})

describe('parseProxyLink: trojan', () => {
  it('parses password, sni and allowInsecure', () => {
    const parsed = parseProxyLink('trojan://p%40ss@tr.example.com:443?sni=tr.example.com&allowInsecure=1#TR')
    expect(parsed).toEqual({
      protocol: 'trojan',
      node: { server: 'tr.example.com', port: 443, password: 'p@ss', name: 'TR', servername: 'tr.example.com', network: 'tcp', skipCertVerify: true },
    })
    expect(proxyNodeToClash(parsed)).toMatchObject({ type: 'trojan', password: 'p@ss', sni: 'tr.example.com', 'skip-cert-verify': true })
  })

  it('rejects security=none', () => {
    expect(() => parseProxyLink('trojan://pw@h:443?security=none')).toThrow(/requires tls/)
  })
})

describe('parseProxyLink: shadowsocks', () => {
  it('parses SIP002 with base64url userinfo and an obfs plugin', () => {
    const parsed = parseProxyLink(`ss://${b64url('aes-256-gcm:secret')}@ss.example.com:8388/?plugin=${encodeURIComponent('obfs-local;obfs=tls;obfs-host=bing.com')}#SS`)
    expect(parsed).toEqual({
      protocol: 'ss',
      node: { server: 'ss.example.com', port: 8388, cipher: 'aes-256-gcm', password: 'secret', name: 'SS', plugin: 'obfs', pluginMode: 'tls', pluginHost: 'bing.com' },
    })
    expect(proxyNodeToClash(parsed)).toMatchObject({ type: 'ss', plugin: 'obfs', 'plugin-opts': { mode: 'tls', host: 'bing.com' } })
  })

  it('parses plain userinfo (2022 ciphers) and the legacy whole-base64 form', () => {
    const plain = parseProxyLink(`ss://2022-blake3-aes-128-gcm:${encodeURIComponent('a2V5a2V5a2V5a2V5a2V5aw==')}@1.2.3.4:443`)
    expect(plain.node).toMatchObject({ cipher: '2022-blake3-aes-128-gcm', password: 'a2V5a2V5a2V5a2V5a2V5aw==' })
    const legacy = parseProxyLink(`ss://${b64('chacha20-ietf-poly1305:pw:with:colons@legacy.example.com:1234')}#Old`)
    expect(legacy.node).toMatchObject({ server: 'legacy.example.com', port: 1234, password: 'pw:with:colons', name: 'Old' })
  })

  it('parses v2ray-plugin and rejects broken stream ciphers', () => {
    const v2 = parseProxyLink(`ss://${b64url('aes-128-gcm:pw')}@h:443?plugin=${encodeURIComponent('v2ray-plugin;tls;host=cdn.example.com;path=/ws')}`)
    expect(proxyNodeToClash(v2)).toMatchObject({ plugin: 'v2ray-plugin', 'plugin-opts': { mode: 'websocket', host: 'cdn.example.com', path: '/ws', tls: true } })
    expect(() => parseProxyLink(`ss://${b64url('rc4-md5:pw')}@h:443`)).toThrow(/unsupported node.cipher/)
  })
})

describe('parseProxyLink: hysteria2', () => {
  it('parses hy2:// with obfs, port hopping and bandwidth', () => {
    const parsed = parseProxyLink('hy2://auth-pass@hy.example.com:443/?sni=hy.example.com&insecure=1&obfs=salamander&obfs-password=ob&mport=20000-30000&upmbps=20&downmbps=100#HY')
    expect(parsed).toEqual({
      protocol: 'hysteria2',
      node: {
        server: 'hy.example.com',
        port: 443,
        password: 'auth-pass',
        name: 'HY',
        ports: '20000-30000',
        sni: 'hy.example.com',
        skipCertVerify: true,
        obfs: 'salamander',
        obfsPassword: 'ob',
        up: '20 Mbps',
        down: '100 Mbps',
      },
    })
    expect(proxyNodeToClash(parsed)).toMatchObject({ type: 'hysteria2', ports: '20000-30000', obfs: 'salamander', 'obfs-password': 'ob' })
  })

  it('defaults the port to 443 and joins user:pass auth', () => {
    expect(parseProxyLink('hysteria2://user:pw@h.example.com/').node).toMatchObject({ port: 443, password: 'user:pw' })
    expect(() => parseProxyLink('hysteria2://pw@h:443?obfs=other')).toThrow(/unsupported node.obfs/)
  })
})

describe('protocol resolution', () => {
  it('maps schemes to protocols and rejects unknown ones', () => {
    expect(proxyProtocolOfLink('HY2://x@h:1')).toBe('hysteria2')
    expect(proxyProtocolOfLink('tuic://x@h:1')).toBeNull()
    expect(() => parseProxyLink('tuic://x@h:1')).toThrow(/unsupported proxy protocol: tuic/)
  })

  it('requires the link to match the declared protocol', () => {
    expect(() => resolveProxyCoreConfig({ protocol: 'vless', link: 'trojan://pw@h:443' })).toThrow(/must start with vless:\/\//)
    expect(() => resolveProxyCoreConfig({ protocol: 'hysteria2', link: 'vless://u@h:443' })).toThrow(/hysteria2:\/\/ or hy2:\/\//)
    expect(resolveProxyCoreConfig({ protocol: 'hysteria2', link: 'hy2://pw@h:443' }).protocol).toBe('hysteria2')
    expect(() => resolveProxyCoreConfig({ protocol: 'vless' })).toThrow(/link or node is required/)
  })
})

describe('clash round trip', () => {
  const cases: Record<string, unknown>[] = [
    { name: 'a', type: 'vless', server: 'h', port: 443, uuid: UUID, udp: true, tls: true, servername: 's', flow: 'xtls-rprx-vision', 'client-fingerprint': 'chrome', 'reality-opts': { 'public-key': 'k', 'short-id': '01' } },
    { name: 'b', type: 'vmess', server: 'h', port: 443, uuid: UUID, alterId: 0, cipher: 'auto', udp: true, tls: true, network: 'grpc', 'grpc-opts': { 'grpc-service-name': 'svc' } },
    { name: 'c', type: 'trojan', server: 'h', port: 443, password: 'pw', udp: true, sni: 's', network: 'ws', 'ws-opts': { path: '/t', headers: { Host: 'cdn' } } },
    { name: 'd', type: 'ss', server: 'h', port: 8388, cipher: 'aes-128-gcm', password: 'pw', udp: true, plugin: 'obfs', 'plugin-opts': { mode: 'http', host: 'bing.com' } },
    { name: 'e', type: 'hysteria2', server: 'h', port: 443, password: 'pw', ports: '443,8443', sni: 's', obfs: 'salamander', 'obfs-password': 'o' },
  ]
  for (const clash of cases) {
    it(`${String(clash.type)} survives clash → node → clash`, () => {
      expect(proxyNodeToClash(clashProxyToNode(clash))).toEqual(clash)
    })
  }

  it('drops unknown keys so mihomo options cannot be injected', () => {
    const parsed = clashProxyToNode({ type: 'trojan', server: 'h', port: 443, password: 'pw', 'dialer-proxy': 'evil', 'interface-name': 'eth0' })
    expect(Object.keys(proxyNodeToClash(parsed))).not.toContain('dialer-proxy')
    expect(Object.keys(parsed.node)).not.toContain('interface-name')
  })
})

describe('normalizeProxyNode', () => {
  it('validates fields per protocol', () => {
    expect(() => normalizeProxyNode('vless', { server: 'h', port: 443, uuid: UUID, realityPublicKey: 'k' })).toThrow(/reality requires tls/)
    expect(() => normalizeProxyNode('vless', { server: 'h', port: 0, uuid: UUID })).toThrow(/port must be an integer/)
    expect(() => normalizeProxyNode('vless', { server: 'h', port: 443, uuid: UUID, network: 'ws', wsPath: 'x' })).toThrow(/wsPath must start with \//)
    expect(() => normalizeProxyNode('vmess', { server: 'h', port: 443, uuid: UUID, cipher: 'rc4' })).toThrow(/unsupported node.cipher/)
    expect(() => normalizeProxyNode('trojan', { server: 'h', port: 443, password: 'a\nb' })).toThrow(/line breaks/)
    expect(() => normalizeProxyNode('hysteria2', { server: 'h', port: 443, password: 'p', ports: '1-2-3' })).toThrow(/node.ports/)
    expect(() => normalizeProxyNode('ss', { server: 'h/x', port: 1, cipher: 'aes-128-gcm', password: 'p' })).toThrow(/hostname/)
  })

  it('lists secrets for log masking', () => {
    expect(proxyNodeSecrets(normalizeProxyNode('hysteria2', { server: 'h', port: 443, password: 'pass-1', obfs: 'salamander', obfsPassword: 'obfs-1' }))).toEqual(['pass-1', 'obfs-1'])
    expect(proxyNodeSecrets(normalizeProxyNode('vless', { server: 'h', port: 443, uuid: UUID }))).toEqual([UUID])
  })
})
