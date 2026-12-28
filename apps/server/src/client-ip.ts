import { BlockList, isIP } from 'node:net'

/**
 * ADR-025：Node 入口决定「对端 IP」。默认只信 socket 地址；
 * 部署在反向代理后面时用 MB_TRUST_PROXY=n 取 X-Forwarded-For 倒数第 n 项——
 * 每层代理在末尾追加它看到的地址，倒数第 n 项正是最外层可信代理看到的客户端，
 * 更靠前的项客户端可以随意伪造。
 *
 * 只有 socket 对端属于受信代理（MB_TRUSTED_PROXIES，默认本机与内网地址）时才看 X-Forwarded-For：
 * 端口误暴露在公网时，直连的客户端不能靠伪造这个头绕过按 IP 的登录锁定与限流。
 */

/** 默认受信代理：回环、私有网段、链路本地（同机 / Docker 网络 / 内网里的反向代理）。 */
export const DEFAULT_TRUSTED_PROXIES = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
]

export type TrustedProxies = BlockList | 'any'

export class TrustedProxiesError extends Error {
  constructor(entry: string) {
    super(`MB_TRUSTED_PROXIES: invalid entry ${JSON.stringify(entry)} (use IP addresses or CIDR ranges, or "any")`)
    this.name = 'TrustedProxiesError'
  }
}

/** 解析 IP / CIDR 列表；`any` 表示任何对端都可信（仅当端口只对代理可达时使用）。 */
export function parseTrustedProxies(entries: string[]): TrustedProxies {
  if (entries.length === 1 && entries[0]!.toLowerCase() === 'any')
    return 'any'
  const list = new BlockList()
  for (const entry of entries) {
    const [address, bits, extra] = entry.split('/')
    const family = isIP(address ?? '')
    const type = family === 6 ? 'ipv6' : 'ipv4'
    if (!family || extra !== undefined)
      throw new TrustedProxiesError(entry)
    if (bits === undefined) {
      list.addAddress(address!, type)
      continue
    }
    const prefix = Number(bits)
    if (!/^\d+$/.test(bits) || prefix > (family === 6 ? 128 : 32))
      throw new TrustedProxiesError(entry)
    list.addSubnet(address!, prefix, type)
  }
  return list
}

export function normalizeIp(value: string | undefined | null): string | undefined {
  let trimmed = value?.trim()
  if (!trimmed)
    return undefined
  // 部分代理写入带端口的形式：`[2001:db8::1]:443`、`198.51.100.7:5678`
  const bracketed = trimmed.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketed)
    trimmed = bracketed[1]!
  else if (/^[\d.]+:\d+$/.test(trimmed))
    trimmed = trimmed.slice(0, trimmed.lastIndexOf(':'))
  const unmapped = trimmed.toLowerCase().startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed
  return isIP(unmapped) ? unmapped : undefined
}

function isTrusted(ip: string, trusted: TrustedProxies): boolean {
  if (trusted === 'any')
    return true
  return trusted.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}

export function resolvePeerIp(
  socketAddress: string | undefined,
  forwardedFor: string | null | undefined,
  trustProxyHops: number,
  trusted: TrustedProxies = parseTrustedProxies(DEFAULT_TRUSTED_PROXIES),
): string | undefined {
  const socketIp = normalizeIp(socketAddress)
  if (trustProxyHops <= 0 || !forwardedFor || !socketIp || !isTrusted(socketIp, trusted))
    return socketIp
  const chain = forwardedFor.split(',').map(part => part.trim()).filter(Boolean)
  const candidate = chain[chain.length - trustProxyHops]
  // 链比声明的层数短：说明请求没经过那么多代理，退回 socket 地址
  return normalizeIp(candidate) ?? socketIp
}
