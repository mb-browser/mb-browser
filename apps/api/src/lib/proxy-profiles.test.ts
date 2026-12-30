import { describe, expect, it } from 'vitest'
import {
  maskProfileServer,
  ProxyProfileValidationError,
  validateProxyProfileInput,
  validateProxyProfileUpdate,
} from './proxy-profiles.js'

describe('validateProxyProfileInput', () => {
  it('normalizes an endpoint profile', () => {
    const result = validateProxyProfileInput({
      name: '  Residential US  ',
      kind: 'endpoint',
      config: { server: ' socks5://1.2.3.4:1080 ', username: 'u', password: ' p ', bypass: '' },
    })
    expect(result.name).toBe('Residential US')
    expect(result.config).toEqual({
      server: 'socks5://1.2.3.4:1080',
      username: 'u',
      password: 'p',
      bypass: null,
    })
  })

  it('rejects endpoint servers with embedded credentials', () => {
    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'endpoint',
      config: { server: 'http://user:pass@host:8080' },
    })).toThrow(/must not embed credentials/)
  })

  it('accepts a vless link for core profiles', () => {
    const result = validateProxyProfileInput({
      name: 'HK vless',
      kind: 'core',
      config: { protocol: 'vless', link: 'vless://uuid@example.com:443?security=reality&pbk=PUB' },
    })
    expect(result.config).toEqual({
      protocol: 'vless',
      link: 'vless://uuid@example.com:443?security=reality&pbk=PUB',
    })
  })

  it('rejects mismatched protocol links and unknown protocols', () => {
    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      config: { protocol: 'vless', link: 'trojan://uuid@example.com:443' },
    })).toThrow(/must start with vless:\/\//)

    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      // @ts-expect-error 非法协议
      config: { protocol: 'wireguard', link: 'wireguard://a' },
    })).toThrow(/unsupported protocol/)
  })

  it('rejects empty names and unknown kinds', () => {
    expect(() => validateProxyProfileInput({
      name: '   ',
      kind: 'endpoint',
      config: { server: 'http://h:1' },
    })).toThrow(/name is required/)

    expect(() => validateProxyProfileInput({
      name: 'x',
      // @ts-expect-error 非法 kind
      kind: 'tun',
      config: { server: 'http://h:1' },
    })).toThrow(/unsupported kind/)
  })

  it('keeps the existing kind when only the name changes', () => {
    const existing = validateProxyProfileInput({
      name: 'old',
      kind: 'core',
      config: { protocol: 'vless', link: 'vless://u@h:443' },
    })
    const next = validateProxyProfileUpdate({ name: 'new' }, existing)
    expect(next.name).toBe('new')
    expect(next.kind).toBe('core')
    expect(next.config).toEqual(existing.config)
  })

  it('validates replacement config against the existing kind', () => {
    const existing = validateProxyProfileInput({
      name: 'p',
      kind: 'endpoint',
      config: { server: 'http://h:1' },
    })
    expect(() => validateProxyProfileUpdate({
      config: { protocol: 'vless', link: 'vless://u@h:443' } as never,
    }, existing)).toThrow(ProxyProfileValidationError)
  })
})

describe('maskProfileServer', () => {
  it('strips embedded userinfo defensively', () => {
    expect(maskProfileServer('http://u:p@host:8080')).toBe('***@host:8080')
    expect(maskProfileServer('socks5://host:1080')).toBe('socks5://host:1080')
    expect(maskProfileServer(null)).toBeNull()
  })
})
describe('validateProxyProfileInput — 明文 VLESS 节点（ADR-021）', () => {
  const node = {
    server: '1.2.3.4',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000000',
    tls: true,
    servername: 'cdn.example.com',
    network: 'ws' as const,
    wsPath: '/ws',
    wsHost: 'cdn.example.com',
    clientFingerprint: 'chrome',
    skipCertVerify: true,
  }

  it('normalizes a plaintext vless node and drops unknown fields', () => {
    const result = validateProxyProfileInput({
      name: 'yaml node',
      kind: 'core',
      config: {
        protocol: 'vless',
        node: { ...node, 'external-controller': '0.0.0.0:9090', tun: { enable: true } },
      } as never,
    })
    expect(result.kind).toBe('core')
    expect(result.config).toMatchObject({
      protocol: 'vless',
      node: {
        server: '1.2.3.4',
        port: 443,
        uuid: '00000000-0000-4000-8000-000000000000',
        tls: true,
        servername: 'cdn.example.com',
        network: 'ws',
        wsPath: '/ws',
        wsHost: 'cdn.example.com',
        clientFingerprint: 'chrome',
        skipCertVerify: true,
      },
    })
    expect(JSON.stringify(result.config)).not.toContain('external-controller')
    expect(JSON.stringify(result.config)).not.toContain('tun')
  })

  it('rejects ambiguous, missing and inconsistent node input', () => {
    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      config: { protocol: 'vless', link: 'vless://u@h:443', node } as never,
    })).toThrow(/either link or node/)

    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      config: { protocol: 'vless' } as never,
    })).toThrow(/link or node is required/)

    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      config: { protocol: 'vless', node: { ...node, realityPublicKey: 'PUB', tls: false } } as never,
    })).toThrow(/reality requires tls/)

    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      config: { protocol: 'vless', node: { ...node, port: 70000 } } as never,
    })).toThrow(/port must be an integer/)

    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      config: { protocol: 'vless', node: { ...node, wsPath: 'ws' } } as never,
    })).toThrow(/wsPath must start with \//)

    expect(() => validateProxyProfileInput({
      name: 'x',
      kind: 'core',
      // 节点形状随协议变：vless 的字段拿去当 trojan 缺 password
      config: { protocol: 'trojan', node } as never,
    })).toThrow(/node.password is required/)
  })
})

describe('validateProxyProfileInput — 其他协议', () => {
  it('accepts links and nodes for vmess / trojan / ss / hysteria2', () => {
    const links: Array<[string, string]> = [
      ['vmess', `vmess://${btoa(JSON.stringify({ add: 'h.example.com', port: 443, id: '00000000-0000-4000-8000-000000000000', net: 'ws', path: '/v', tls: 'tls' }))}`],
      ['trojan', 'trojan://pw@h.example.com:443?sni=h.example.com'],
      ['ss', `ss://${btoa('aes-256-gcm:pw')}@h.example.com:8388`],
      ['hysteria2', 'hy2://pw@h.example.com:443?obfs=salamander&obfs-password=o'],
    ]
    for (const [protocol, link] of links) {
      const result = validateProxyProfileInput({ name: protocol, kind: 'core', config: { protocol, link } as never })
      expect(result.config).toEqual({ protocol, link })
    }
    const node = validateProxyProfileInput({
      name: 'ss node',
      kind: 'core',
      config: { protocol: 'ss', node: { server: 'h', port: 8388, cipher: 'aes-128-gcm', password: 'pw', 'dialer-proxy': 'x' } } as never,
    })
    expect(node.config).toEqual({ protocol: 'ss', node: { server: 'h', port: 8388, cipher: 'aes-128-gcm', password: 'pw' } })
  })

  it('rejects broken links at save time instead of at launch', () => {
    expect(() => validateProxyProfileInput({ name: 'x', kind: 'core', config: { protocol: 'ss', link: `ss://${btoa('rc4-md5:pw')}@h:1` } })).toThrow(/unsupported node.cipher/)
    expect(() => validateProxyProfileInput({ name: 'x', kind: 'core', config: { protocol: 'trojan', link: 'trojan://pw@h:443?security=none' } })).toThrow(/requires tls/)
    expect(() => validateProxyProfileInput({ name: 'x', kind: 'core', config: { protocol: 'vmess', link: 'vmess://%%%' } })).toThrow(ProxyProfileValidationError)
  })
})
