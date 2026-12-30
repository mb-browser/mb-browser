import type {
  ProxyCoreNode,
  ProxyCoreParsedNode,
  ProxyCoreProfileConfig,
  ProxyCoreProtocol,
  ProxyHysteria2Node,
  ProxyShadowsocksNode,
  ProxyTransport,
  ProxyTrojanNode,
  ProxyVlessNode,
  ProxyVmessNode,
} from './types.js'

/**
 * ADR-021：本地内核节点的唯一真源（API 保存时校验、Admin YAML 导入、core 生成 mihomo 配置共用）。
 * - 分享链接 → 节点；Clash/mihomo 代理字典 ↔ 节点。
 * - 节点只保留白名单字段：未知字段一律丢弃，杜绝把 mihomo 配置注入面带进来。
 * 纯函数、浏览器与 Node 通用（只用 URL / atob / TextDecoder）。
 */

export const PROXY_CORE_PROTOCOLS: readonly ProxyCoreProtocol[] = ['vless', 'vmess', 'trojan', 'ss', 'hysteria2']

/** 每种协议接受的链接 scheme（不含 `://`）。 */
export const PROXY_CORE_LINK_SCHEMES: Readonly<Record<ProxyCoreProtocol, readonly string[]>> = {
  vless: ['vless'],
  vmess: ['vmess'],
  trojan: ['trojan'],
  ss: ['ss'],
  hysteria2: ['hysteria2', 'hy2'],
}

export const PROXY_VMESS_CIPHERS: readonly string[] = ['auto', 'aes-128-gcm', 'chacha20-poly1305', 'none', 'zero']

/** mihomo 支持且仍在使用的 Shadowsocks 加密方式；不收已被攻破的流加密。 */
export const PROXY_SS_CIPHERS: readonly string[] = [
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
  'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  '2022-blake3-chacha20-poly1305',
]

export class ProxyNodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyNodeError'
  }
}

export function isProxyCoreProtocol(value: unknown): value is ProxyCoreProtocol {
  return typeof value === 'string' && (PROXY_CORE_PROTOCOLS as readonly string[]).includes(value)
}

/** 链接 scheme → 协议；不认识返回 null。 */
export function proxyProtocolOfLink(link: string): ProxyCoreProtocol | null {
  const scheme = /^([a-z0-9]+):\/\//i.exec(link.trim())?.[1]?.toLowerCase()
  if (!scheme)
    return null
  for (const protocol of PROXY_CORE_PROTOCOLS) {
    if (PROXY_CORE_LINK_SCHEMES[protocol].includes(scheme))
      return protocol
  }
  return null
}

// ---------------------------------------------------------------------------
// 字段校验
// ---------------------------------------------------------------------------

function fail(message: string): never {
  throw new ProxyNodeError(message)
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(`${field} must be an object`)
  return value as Record<string, unknown>
}

function text(value: unknown, field: string, max: number, required: true): string
function text(value: unknown, field: string, max: number, required?: false): string | null
function text(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required)
      fail(`${field} is required`)
    return null
  }
  if (typeof value !== 'string')
    fail(`${field} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) {
    if (required)
      fail(`${field} is required`)
    return null
  }
  if (trimmed.length > max)
    fail(`${field} is too long`)
  return trimmed
}

/** 不含空白的单个 token（主机名、uuid、口令等）。 */
function token(value: unknown, field: string, max: number, required: true): string
function token(value: unknown, field: string, max: number, required?: false): string | null
function token(value: unknown, field: string, max: number, required = false): string | null {
  const v = text(value, field, max, required as false)
  if (v !== null && /\s/.test(v))
    fail(`${field} must not contain whitespace`)
  return v
}

/** 口令不做 trim（首尾字符可能有意义），但不允许换行与 NUL。 */
function secret(value: unknown, field: string, max = 500): string {
  if (typeof value !== 'string' || value === '')
    fail(`${field} is required`)
  if (value.length > max)
    fail(`${field} is too long`)
  if (/[\r\n\0]/.test(value))
    fail(`${field} must not contain line breaks`)
  return value
}

function bool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null)
    return undefined
  if (typeof value !== 'boolean')
    fail(`${field} must be a boolean`)
  return value
}

function port(value: unknown, field: string): number {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 65535)
    fail(`${field} must be an integer between 1 and 65535`)
  return n
}

function host(value: unknown, field: string): string {
  const v = token(value, field, 255, true)
  if (/[/?#@]/.test(v))
    fail(`${field} must be a hostname or IP address`)
  return v
}

function transport(value: unknown, field: string): ProxyTransport {
  const v = value === undefined || value === null || value === '' ? 'tcp' : text(value, field, 10, true)
  if (v !== 'tcp' && v !== 'ws' && v !== 'grpc')
    fail(`unsupported ${field}: ${v}`)
  return v
}

function wsPath(value: unknown, field: string): string | null {
  const v = text(value, field, 500)
  if (v && !v.startsWith('/'))
    fail(`${field} must start with /`)
  return v
}

/** 去掉 undefined / null / false 默认值，存储与比较都稳定。 */
function compact<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null)
      out[key] = value
  }
  return out as T
}

function transportFields(obj: Record<string, unknown>, prefix: string) {
  const network = transport(obj.network, `${prefix}.network`)
  return {
    network,
    wsPath: network === 'ws' ? wsPath(obj.wsPath, `${prefix}.wsPath`) : null,
    wsHost: network === 'ws' ? token(obj.wsHost, `${prefix}.wsHost`, 255) : null,
    grpcServiceName: network === 'grpc' ? text(obj.grpcServiceName, `${prefix}.grpcServiceName`, 200) : null,
  }
}

// ---------------------------------------------------------------------------
// 节点白名单（API 存储 / link 解析结果 / Clash 导入都经过这里）
// ---------------------------------------------------------------------------

function normalizeVless(raw: unknown): ProxyVlessNode {
  const obj = asRecord(raw, 'node')
  const tls = bool(obj.tls, 'node.tls')
  const realityPublicKey = token(obj.realityPublicKey, 'node.realityPublicKey', 200)
  if (realityPublicKey && tls !== true)
    fail('node reality requires tls=true')
  return compact({
    server: host(obj.server, 'node.server'),
    port: port(obj.port, 'node.port'),
    uuid: token(obj.uuid, 'node.uuid', 200, true),
    name: text(obj.name, 'node.name', 100),
    tls,
    servername: token(obj.servername, 'node.servername', 255),
    ...transportFields(obj, 'node'),
    flow: token(obj.flow, 'node.flow', 60),
    realityPublicKey,
    realityShortId: token(obj.realityShortId, 'node.realityShortId', 100),
    clientFingerprint: token(obj.clientFingerprint, 'node.clientFingerprint', 32),
    skipCertVerify: bool(obj.skipCertVerify, 'node.skipCertVerify'),
  })
}

function normalizeVmess(raw: unknown): ProxyVmessNode {
  const obj = asRecord(raw, 'node')
  const alterIdRaw = obj.alterId ?? 0
  const alterId = typeof alterIdRaw === 'string' && alterIdRaw.trim() ? Number(alterIdRaw) : alterIdRaw
  if (typeof alterId !== 'number' || !Number.isInteger(alterId) || alterId < 0 || alterId > 65535)
    fail('node.alterId must be a non-negative integer')
  const cipher = token(obj.cipher, 'node.cipher', 40) ?? 'auto'
  if (!PROXY_VMESS_CIPHERS.includes(cipher))
    fail(`unsupported node.cipher: ${cipher}`)
  return compact({
    server: host(obj.server, 'node.server'),
    port: port(obj.port, 'node.port'),
    uuid: token(obj.uuid, 'node.uuid', 200, true),
    alterId,
    cipher,
    name: text(obj.name, 'node.name', 100),
    tls: bool(obj.tls, 'node.tls'),
    servername: token(obj.servername, 'node.servername', 255),
    ...transportFields(obj, 'node'),
    clientFingerprint: token(obj.clientFingerprint, 'node.clientFingerprint', 32),
    skipCertVerify: bool(obj.skipCertVerify, 'node.skipCertVerify'),
  })
}

function normalizeTrojan(raw: unknown): ProxyTrojanNode {
  const obj = asRecord(raw, 'node')
  return compact({
    server: host(obj.server, 'node.server'),
    port: port(obj.port, 'node.port'),
    password: secret(obj.password, 'node.password'),
    name: text(obj.name, 'node.name', 100),
    servername: token(obj.servername, 'node.servername', 255),
    ...transportFields(obj, 'node'),
    realityPublicKey: token(obj.realityPublicKey, 'node.realityPublicKey', 200),
    realityShortId: token(obj.realityShortId, 'node.realityShortId', 100),
    clientFingerprint: token(obj.clientFingerprint, 'node.clientFingerprint', 32),
    skipCertVerify: bool(obj.skipCertVerify, 'node.skipCertVerify'),
  })
}

function normalizeShadowsocks(raw: unknown): ProxyShadowsocksNode {
  const obj = asRecord(raw, 'node')
  const cipher = token(obj.cipher, 'node.cipher', 60, true).toLowerCase()
  if (!PROXY_SS_CIPHERS.includes(cipher))
    fail(`unsupported node.cipher: ${cipher}`)
  const plugin = text(obj.plugin, 'node.plugin', 30)
  if (plugin !== null && plugin !== 'obfs' && plugin !== 'v2ray-plugin')
    fail(`unsupported node.plugin: ${plugin}`)
  let pluginMode: string | null = null
  if (plugin === 'obfs') {
    pluginMode = text(obj.pluginMode, 'node.pluginMode', 20) ?? 'http'
    if (pluginMode !== 'http' && pluginMode !== 'tls')
      fail(`unsupported obfs mode: ${pluginMode}`)
  }
  else if (plugin === 'v2ray-plugin') {
    pluginMode = text(obj.pluginMode, 'node.pluginMode', 20) ?? 'websocket'
    if (pluginMode !== 'websocket')
      fail(`unsupported v2ray-plugin mode: ${pluginMode}`)
  }
  return compact({
    server: host(obj.server, 'node.server'),
    port: port(obj.port, 'node.port'),
    cipher,
    password: secret(obj.password, 'node.password'),
    name: text(obj.name, 'node.name', 100),
    plugin: plugin as ProxyShadowsocksNode['plugin'],
    pluginMode,
    pluginHost: plugin ? token(obj.pluginHost, 'node.pluginHost', 255) : null,
    pluginPath: plugin === 'v2ray-plugin' ? wsPath(obj.pluginPath, 'node.pluginPath') : null,
    pluginTls: plugin === 'v2ray-plugin' ? bool(obj.pluginTls, 'node.pluginTls') : undefined,
    udpOverTcp: bool(obj.udpOverTcp, 'node.udpOverTcp'),
  })
}

const PORT_HOPPING = /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/

function normalizeHysteria2(raw: unknown): ProxyHysteria2Node {
  const obj = asRecord(raw, 'node')
  const ports = token(obj.ports, 'node.ports', 200)
  if (ports) {
    if (!PORT_HOPPING.test(ports))
      fail('node.ports must look like 20000-30000 or 443,8443')
    for (const n of ports.split(/[,-]/).map(Number)) {
      if (n < 1 || n > 65535)
        fail('node.ports must be between 1 and 65535')
    }
  }
  const obfs = text(obj.obfs, 'node.obfs', 20)
  if (obfs !== null && obfs !== 'salamander')
    fail(`unsupported node.obfs: ${obfs}`)
  const bandwidth = (value: unknown, field: string) => {
    const v = text(value, field, 30)
    if (v && !/^\d+(\.\d+)?\s*([kmgt]?bps)?$/i.test(v))
      fail(`${field} must look like "50 Mbps"`)
    return v
  }
  return compact({
    server: host(obj.server, 'node.server'),
    port: port(obj.port, 'node.port'),
    password: secret(obj.password, 'node.password'),
    name: text(obj.name, 'node.name', 100),
    ports,
    sni: token(obj.sni, 'node.sni', 255),
    skipCertVerify: bool(obj.skipCertVerify, 'node.skipCertVerify'),
    obfs: obfs as ProxyHysteria2Node['obfs'],
    obfsPassword: obfs ? secret(obj.obfsPassword, 'node.obfsPassword') : null,
    up: bandwidth(obj.up, 'node.up'),
    down: bandwidth(obj.down, 'node.down'),
  })
}

/** 按协议白名单化节点；不合规抛 ProxyNodeError。 */
export function normalizeProxyNode(protocol: ProxyCoreProtocol, raw: unknown): ProxyCoreParsedNode {
  switch (protocol) {
    case 'vless': return { protocol, node: normalizeVless(raw) }
    case 'vmess': return { protocol, node: normalizeVmess(raw) }
    case 'trojan': return { protocol, node: normalizeTrojan(raw) }
    case 'ss': return { protocol, node: normalizeShadowsocks(raw) }
    case 'hysteria2': return { protocol, node: normalizeHysteria2(raw) }
    default: return fail(`unsupported protocol: ${String(protocol)}`)
  }
}

// ---------------------------------------------------------------------------
// 分享链接
// ---------------------------------------------------------------------------

function decodeBase64Text(input: string, field: string): string {
  const normalized = input.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  let binary: string
  try {
    binary = atob(padded)
  }
  catch {
    fail(`${field} is not valid base64`)
  }
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  }
  catch {
    return value
  }
}

function parseUrl(link: string, protocol: string): URL {
  try {
    return new URL(link.trim())
  }
  catch {
    fail(`invalid ${protocol} link`)
  }
}

function fragmentName(url: URL): string | null {
  return url.hash ? safeDecode(url.hash.slice(1)) || null : null
}

function truthyParam(value: string | null): boolean {
  return value === '1' || value === 'true'
}

/** URL 的 hostname 对 IPv6 带方括号，mihomo 要裸地址。 */
function urlHost(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1')
}

function linkTransport(params: URLSearchParams) {
  const raw = (params.get('type') ?? 'tcp').toLowerCase()
  if (raw !== 'tcp' && raw !== 'ws' && raw !== 'grpc')
    fail(`unsupported transport: ${raw}`)
  const network = raw as ProxyTransport
  return {
    network,
    wsPath: network === 'ws' ? (params.get('path') ?? '/') : null,
    wsHost: network === 'ws' ? params.get('host') : null,
    grpcServiceName: network === 'grpc' ? params.get('serviceName') : null,
  }
}

function parseVlessLink(link: string): ProxyVlessNode {
  const url = parseUrl(link, 'vless')
  const params = url.searchParams
  const uuid = safeDecode(url.username)
  if (!uuid || !url.hostname || !url.port)
    fail('vless link missing uuid/server/port')
  const security = (params.get('security') ?? 'none').toLowerCase()
  const tls = security === 'tls' || security === 'reality' || security === 'xtls'
  const realityPublicKey = security === 'reality' ? params.get('pbk') : null
  if (security === 'reality' && !realityPublicKey)
    fail('vless reality requires pbk')
  const t = linkTransport(params)
  return normalizeVless({
    server: urlHost(url),
    port: url.port,
    uuid,
    name: fragmentName(url),
    tls,
    servername: params.get('sni') ?? params.get('peer'),
    ...t,
    flow: params.get('flow'),
    realityPublicKey,
    realityShortId: realityPublicKey ? params.get('sid') : null,
    clientFingerprint: params.get('fp'),
    skipCertVerify: truthyParam(params.get('allowInsecure')) || truthyParam(params.get('insecure')) || undefined,
  })
}

/** v2rayN 格式：`vmess://` + base64(JSON)。 */
function parseVmessLink(link: string): ProxyVmessNode {
  const body = link.trim().replace(/^vmess:\/\//i, '').split('#')[0]!
  let json: Record<string, unknown>
  try {
    json = asRecord(JSON.parse(decodeBase64Text(body, 'vmess link')), 'vmess link')
  }
  catch (err) {
    if (err instanceof ProxyNodeError)
      throw err
    fail('vmess link is not base64-encoded JSON')
  }
  const str = (value: unknown) => (value === undefined || value === null ? null : String(value).trim() || null)
  const net = (str(json.net) ?? 'tcp').toLowerCase()
  if (net !== 'tcp' && net !== 'ws' && net !== 'grpc')
    fail(`unsupported vmess transport: ${net}`)
  const headerType = str(json.type)
  if (net === 'tcp' && headerType && headerType !== 'none')
    fail(`unsupported vmess tcp header: ${headerType}`)
  const tls = (str(json.tls) ?? '').toLowerCase() === 'tls'
  return normalizeVmess({
    server: str(json.add),
    port: str(json.port),
    uuid: str(json.id),
    alterId: str(json.aid) ?? 0,
    cipher: str(json.scy) ?? 'auto',
    name: str(json.ps),
    tls,
    servername: str(json.sni) ?? (tls && net === 'ws' ? str(json.host) : null),
    network: net,
    wsPath: net === 'ws' ? (str(json.path) ?? '/') : null,
    wsHost: net === 'ws' ? str(json.host) : null,
    grpcServiceName: net === 'grpc' ? str(json.path) : null,
    clientFingerprint: str(json.fp),
    skipCertVerify: json.allowInsecure === true || json.allowInsecure === '1' || json.allowInsecure === 1 || undefined,
  })
}

function parseTrojanLink(link: string): ProxyTrojanNode {
  const url = parseUrl(link, 'trojan')
  const params = url.searchParams
  const password = safeDecode(url.username)
  if (!password || !url.hostname || !url.port)
    fail('trojan link missing password/server/port')
  const security = (params.get('security') ?? 'tls').toLowerCase()
  if (security === 'none')
    fail('trojan requires tls')
  const realityPublicKey = security === 'reality' ? params.get('pbk') : null
  if (security === 'reality' && !realityPublicKey)
    fail('trojan reality requires pbk')
  return normalizeTrojan({
    server: urlHost(url),
    port: url.port,
    password,
    name: fragmentName(url),
    servername: params.get('sni') ?? params.get('peer'),
    ...linkTransport(params),
    realityPublicKey,
    realityShortId: realityPublicKey ? params.get('sid') : null,
    clientFingerprint: params.get('fp'),
    skipCertVerify: truthyParam(params.get('allowInsecure')) || truthyParam(params.get('insecure')) || undefined,
  })
}

/** SIP003 插件串：`obfs-local;obfs=http;obfs-host=x` / `v2ray-plugin;tls;host=x;path=/p`。 */
function parseSsPlugin(raw: string): Partial<ProxyShadowsocksNode> {
  const [name, ...parts] = raw.split(';').map(p => p.trim()).filter(Boolean)
  const opts = new Map<string, string>()
  for (const part of parts) {
    const eq = part.indexOf('=')
    opts.set(eq < 0 ? part : part.slice(0, eq), eq < 0 ? 'true' : part.slice(eq + 1))
  }
  if (name === 'obfs-local' || name === 'simple-obfs' || name === 'obfs') {
    return { plugin: 'obfs', pluginMode: opts.get('obfs') ?? 'http', pluginHost: opts.get('obfs-host') ?? null }
  }
  if (name === 'v2ray-plugin') {
    return {
      plugin: 'v2ray-plugin',
      pluginMode: opts.get('mode') ?? 'websocket',
      pluginHost: opts.get('host') ?? null,
      pluginPath: opts.get('path') ?? null,
      pluginTls: opts.has('tls') || undefined,
    }
  }
  return fail(`unsupported shadowsocks plugin: ${name ?? ''}`)
}

/**
 * 三种写法：
 * - SIP002：`ss://base64url(method:password)@host:port/?plugin=…#name`
 * - SIP002 明文 userinfo（2022 系列常见）：`ss://method:password@host:port`
 * - 旧格式：`ss://base64(method:password@host:port)#name`
 */
function parseSsLink(link: string): ProxyShadowsocksNode {
  const trimmed = link.trim()
  const hashAt = trimmed.indexOf('#')
  const body = trimmed.slice('ss://'.length, hashAt < 0 ? undefined : hashAt)
  const name = hashAt < 0 ? null : safeDecode(trimmed.slice(hashAt + 1)) || null

  if (!body.includes('@')) {
    const decoded = decodeBase64Text(body.split(/[/?]/)[0]!, 'shadowsocks link')
    const m = /^([^:]+):(.*)@([^@]+):(\d+)$/.exec(decoded)
    if (!m)
      fail('shadowsocks link must be method:password@host:port')
    return normalizeShadowsocks({ cipher: m[1], password: m[2], server: m[3]!.replace(/^\[(.*)\]$/, '$1'), port: m[4], name })
  }

  const url = parseUrl(trimmed, 'shadowsocks')
  let cipher: string
  let password: string
  if (url.password) {
    cipher = safeDecode(url.username)
    password = safeDecode(url.password)
  }
  else {
    const decoded = decodeBase64Text(safeDecode(url.username), 'shadowsocks userinfo')
    const colon = decoded.indexOf(':')
    if (colon < 0)
      fail('shadowsocks userinfo must be method:password')
    cipher = decoded.slice(0, colon)
    password = decoded.slice(colon + 1)
  }
  if (!url.hostname || !url.port)
    fail('shadowsocks link missing server/port')
  const plugin = url.searchParams.get('plugin')
  return normalizeShadowsocks({
    cipher,
    password,
    server: urlHost(url),
    port: url.port,
    name,
    ...(plugin ? parseSsPlugin(plugin) : {}),
  })
}

function parseHysteria2Link(link: string): ProxyHysteria2Node {
  const url = parseUrl(link.trim().replace(/^hy2:\/\//i, 'hysteria2://'), 'hysteria2')
  const params = url.searchParams
  const user = safeDecode(url.username)
  const password = url.password ? `${user}:${safeDecode(url.password)}` : user
  if (!password || !url.hostname)
    fail('hysteria2 link missing password/server')
  const obfs = params.get('obfs')
  return normalizeHysteria2({
    server: urlHost(url),
    port: url.port || '443',
    password,
    name: fragmentName(url),
    ports: params.get('mport') ?? params.get('ports'),
    sni: params.get('sni') ?? params.get('peer'),
    skipCertVerify: truthyParam(params.get('insecure')) || truthyParam(params.get('allowInsecure')) || undefined,
    obfs: obfs && obfs !== 'none' ? obfs : null,
    obfsPassword: obfs && obfs !== 'none' ? params.get('obfs-password') : null,
    up: params.get('upmbps') ? `${params.get('upmbps')} Mbps` : null,
    down: params.get('downmbps') ? `${params.get('downmbps')} Mbps` : null,
  })
}

/** 解析任意受支持协议的分享链接。 */
export function parseProxyLink(link: string): ProxyCoreParsedNode {
  if (typeof link !== 'string' || !link.trim())
    fail('link is required')
  if (link.length > 4000)
    fail('link is too long')
  const protocol = proxyProtocolOfLink(link)
  switch (protocol) {
    case 'vless': return { protocol, node: parseVlessLink(link) }
    case 'vmess': return { protocol, node: parseVmessLink(link) }
    case 'trojan': return { protocol, node: parseTrojanLink(link) }
    case 'ss': return { protocol, node: parseSsLink(link) }
    case 'hysteria2': return { protocol, node: parseHysteria2Link(link) }
    default: {
      const scheme = /^([a-z0-9]+):\/\//i.exec(link.trim())?.[1]
      return fail(scheme ? `unsupported proxy protocol: ${scheme}` : 'invalid proxy link')
    }
  }
}

/** 档案配置（link 或 node 二选一）→ 校验后的节点；link 的协议必须与 config.protocol 一致。 */
export function resolveProxyCoreConfig(config: ProxyCoreProfileConfig): ProxyCoreParsedNode {
  if (!isProxyCoreProtocol(config?.protocol))
    fail(`unsupported protocol: ${String(config?.protocol)}`)
  const hasLink = typeof config.link === 'string' && Boolean(config.link.trim())
  const hasNode = config.node !== undefined && config.node !== null
  if (hasLink && hasNode)
    fail('provide either link or node, not both')
  if (hasNode)
    return normalizeProxyNode(config.protocol, config.node)
  if (!hasLink)
    fail('link or node is required')
  const parsed = parseProxyLink(config.link!)
  if (parsed.protocol !== config.protocol) {
    const schemes = PROXY_CORE_LINK_SCHEMES[config.protocol].map(s => `${s}://`).join(' or ')
    fail(`link must start with ${schemes}`)
  }
  return parsed
}

// ---------------------------------------------------------------------------
// Clash / mihomo 代理字典 ↔ 节点
// ---------------------------------------------------------------------------

function optString(value: unknown): string | null {
  if (typeof value === 'string')
    return value.trim() || null
  if (typeof value === 'number')
    return String(value)
  return null
}

function sub(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function clashTransport(obj: Record<string, unknown>) {
  const network = optString(obj.network) ?? 'tcp'
  const wsOpts = sub(obj['ws-opts'])
  const headers = sub(wsOpts.headers)
  return {
    network,
    wsPath: optString(wsOpts.path),
    wsHost: optString(headers.Host) ?? optString(headers.host),
    grpcServiceName: optString(sub(obj['grpc-opts'])['grpc-service-name']),
  }
}

/** Clash/mihomo 的单个 `proxies:` 条目 → 节点（Admin YAML 导入）。 */
export function clashProxyToNode(raw: unknown): ProxyCoreParsedNode {
  const obj = asRecord(raw, 'proxy')
  const type = optString(obj.type) ?? 'vless'
  const name = optString(obj.name)
  const reality = sub(obj['reality-opts'])
  switch (type) {
    case 'vless':
      return normalizeProxyNode('vless', {
        name,
        server: optString(obj.server),
        port: obj.port,
        uuid: optString(obj.uuid),
        tls: obj.tls === true,
        servername: optString(obj.servername) ?? optString(obj.sni),
        ...clashTransport(obj),
        flow: optString(obj.flow),
        realityPublicKey: optString(reality['public-key']),
        realityShortId: optString(reality['short-id']),
        clientFingerprint: optString(obj['client-fingerprint']),
        skipCertVerify: obj['skip-cert-verify'] === true || undefined,
      })
    case 'vmess':
      return normalizeProxyNode('vmess', {
        name,
        server: optString(obj.server),
        port: obj.port,
        uuid: optString(obj.uuid),
        alterId: obj.alterId ?? 0,
        cipher: optString(obj.cipher) ?? 'auto',
        tls: obj.tls === true,
        servername: optString(obj.servername),
        ...clashTransport(obj),
        clientFingerprint: optString(obj['client-fingerprint']),
        skipCertVerify: obj['skip-cert-verify'] === true || undefined,
      })
    case 'trojan':
      return normalizeProxyNode('trojan', {
        name,
        server: optString(obj.server),
        port: obj.port,
        password: typeof obj.password === 'string' ? obj.password : optString(obj.password),
        servername: optString(obj.sni) ?? optString(obj.servername),
        ...clashTransport(obj),
        realityPublicKey: optString(reality['public-key']),
        realityShortId: optString(reality['short-id']),
        clientFingerprint: optString(obj['client-fingerprint']),
        skipCertVerify: obj['skip-cert-verify'] === true || undefined,
      })
    case 'ss': {
      const pluginOpts = sub(obj['plugin-opts'])
      const plugin = optString(obj.plugin)
      return normalizeProxyNode('ss', {
        name,
        server: optString(obj.server),
        port: obj.port,
        cipher: optString(obj.cipher),
        password: typeof obj.password === 'string' ? obj.password : optString(obj.password),
        plugin,
        pluginMode: plugin ? optString(pluginOpts.mode) : null,
        pluginHost: plugin ? optString(pluginOpts.host) : null,
        pluginPath: plugin === 'v2ray-plugin' ? optString(pluginOpts.path) : null,
        pluginTls: plugin === 'v2ray-plugin' ? pluginOpts.tls === true || undefined : undefined,
        udpOverTcp: obj['udp-over-tcp'] === true || undefined,
      })
    }
    case 'hysteria2':
      return normalizeProxyNode('hysteria2', {
        name,
        server: optString(obj.server),
        port: obj.port ?? 443,
        password: typeof obj.password === 'string' ? obj.password : optString(obj.password),
        ports: optString(obj.ports),
        sni: optString(obj.sni),
        skipCertVerify: obj['skip-cert-verify'] === true || undefined,
        obfs: optString(obj.obfs),
        obfsPassword: optString(obj['obfs-password']),
        up: optString(obj.up),
        down: optString(obj.down),
      })
    default:
      return fail(`unsupported proxy type: ${type}`)
  }
}

function transportToClash(node: { network?: ProxyTransport, wsPath?: string | null, wsHost?: string | null, grpcServiceName?: string | null }): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!node.network || node.network === 'tcp')
    return out
  out.network = node.network
  if (node.network === 'ws') {
    out['ws-opts'] = {
      path: node.wsPath ?? '/',
      ...(node.wsHost ? { headers: { Host: node.wsHost } } : {}),
    }
  }
  else if (node.grpcServiceName) {
    out['grpc-opts'] = { 'grpc-service-name': node.grpcServiceName }
  }
  return out
}

function realityToClash(publicKey?: string | null, shortId?: string | null): Record<string, unknown> {
  return publicKey ? { 'reality-opts': { 'public-key': publicKey, ...(shortId ? { 'short-id': shortId } : {}) } } : {}
}

/**
 * 节点 → mihomo `proxies:` 条目（core 生成内核配置、Admin 回显 YAML）。
 * 输入应是 normalizeProxyNode / parseProxyLink 的结果。
 */
export function proxyNodeToClash(parsed: ProxyCoreParsedNode): Record<string, unknown> {
  switch (parsed.protocol) {
    case 'vless': {
      const n = parsed.node
      const servername = n.servername ?? (n.network === 'ws' ? n.wsHost : null)
      return {
        name: n.name ?? `vless-${n.server}:${n.port}`,
        type: 'vless',
        server: n.server,
        port: n.port,
        uuid: n.uuid,
        udp: true,
        tls: n.tls === true,
        ...(servername ? { servername } : {}),
        ...(n.skipCertVerify ? { 'skip-cert-verify': true } : {}),
        ...((n.clientFingerprint ?? (n.realityPublicKey ? 'chrome' : null)) ? { 'client-fingerprint': n.clientFingerprint ?? 'chrome' } : {}),
        ...(n.flow ? { flow: n.flow } : {}),
        ...transportToClash(n),
        ...realityToClash(n.realityPublicKey, n.realityShortId),
      }
    }
    case 'vmess': {
      const n = parsed.node
      return {
        name: n.name ?? `vmess-${n.server}:${n.port}`,
        type: 'vmess',
        server: n.server,
        port: n.port,
        uuid: n.uuid,
        alterId: n.alterId ?? 0,
        cipher: n.cipher ?? 'auto',
        udp: true,
        ...(n.tls ? { tls: true } : {}),
        ...(n.servername ? { servername: n.servername } : {}),
        ...(n.skipCertVerify ? { 'skip-cert-verify': true } : {}),
        ...(n.clientFingerprint ? { 'client-fingerprint': n.clientFingerprint } : {}),
        ...transportToClash(n),
      }
    }
    case 'trojan': {
      const n = parsed.node
      return {
        name: n.name ?? `trojan-${n.server}:${n.port}`,
        type: 'trojan',
        server: n.server,
        port: n.port,
        password: n.password,
        udp: true,
        ...(n.servername ? { sni: n.servername } : {}),
        ...(n.skipCertVerify ? { 'skip-cert-verify': true } : {}),
        ...((n.clientFingerprint ?? (n.realityPublicKey ? 'chrome' : null)) ? { 'client-fingerprint': n.clientFingerprint ?? 'chrome' } : {}),
        ...transportToClash(n),
        ...realityToClash(n.realityPublicKey, n.realityShortId),
      }
    }
    case 'ss': {
      const n = parsed.node
      const pluginOpts: Record<string, unknown> = {}
      if (n.plugin) {
        pluginOpts.mode = n.pluginMode ?? (n.plugin === 'obfs' ? 'http' : 'websocket')
        if (n.pluginHost)
          pluginOpts.host = n.pluginHost
        if (n.plugin === 'v2ray-plugin') {
          if (n.pluginPath)
            pluginOpts.path = n.pluginPath
          if (n.pluginTls)
            pluginOpts.tls = true
        }
      }
      return {
        name: n.name ?? `ss-${n.server}:${n.port}`,
        type: 'ss',
        server: n.server,
        port: n.port,
        cipher: n.cipher,
        password: n.password,
        udp: true,
        ...(n.plugin ? { plugin: n.plugin, 'plugin-opts': pluginOpts } : {}),
        ...(n.udpOverTcp ? { 'udp-over-tcp': true } : {}),
      }
    }
    case 'hysteria2': {
      const n = parsed.node
      return {
        name: n.name ?? `hysteria2-${n.server}:${n.port}`,
        type: 'hysteria2',
        server: n.server,
        port: n.port,
        password: n.password,
        ...(n.ports ? { ports: n.ports } : {}),
        ...(n.sni ? { sni: n.sni } : {}),
        ...(n.skipCertVerify ? { 'skip-cert-verify': true } : {}),
        ...(n.obfs ? { obfs: n.obfs, 'obfs-password': n.obfsPassword } : {}),
        ...(n.up ? { up: n.up } : {}),
        ...(n.down ? { down: n.down } : {}),
      }
    }
  }
}

/** 节点里需要在日志中遮蔽的值（uuid / 口令）。 */
export function proxyNodeSecrets(parsed: ProxyCoreParsedNode): string[] {
  const node = parsed.node as unknown as Record<string, unknown>
  return ['uuid', 'password', 'obfsPassword']
    .map(key => node[key])
    .filter((value): value is string => typeof value === 'string' && value.length >= 4)
}

/** 节点服务器地址（DoH 预检、展示）。 */
export function proxyNodeServer(node: ProxyCoreNode): string {
  return node.server
}
