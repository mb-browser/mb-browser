import { isIP } from 'node:net'

/**
 * ADR-025：Node 入口决定「对端 IP」。默认只信 socket 地址；
 * 部署在反向代理后面时用 MB_TRUST_PROXY=n 取 X-Forwarded-For 倒数第 n 项——
 * 每层代理在末尾追加它看到的地址，倒数第 n 项正是最外层可信代理看到的客户端，
 * 更靠前的项客户端可以随意伪造。
 */
export function normalizeIp(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed)
    return undefined
  const unmapped = trimmed.startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed
  return isIP(unmapped) ? unmapped : undefined
}

export function resolvePeerIp(socketAddress: string | undefined, forwardedFor: string | null | undefined, trustProxyHops: number): string | undefined {
  const socketIp = normalizeIp(socketAddress)
  if (trustProxyHops <= 0 || !forwardedFor)
    return socketIp
  const chain = forwardedFor.split(',').map(part => part.trim()).filter(Boolean)
  const candidate = chain[chain.length - trustProxyHops]
  // 链比声明的层数短：说明请求没经过那么多代理，退回 socket 地址
  return normalizeIp(candidate) ?? socketIp
}
