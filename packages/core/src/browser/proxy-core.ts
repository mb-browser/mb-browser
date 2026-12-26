import { spawn, type ChildProcess } from 'node:child_process'
import { createConnection, createServer, isIP } from 'node:net'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { platform } from 'node:os'
import type { LaunchErrorCode, ProxyCoreProfileConfig, ProxyVlessNode } from '@mb-browser/shared'

/**
 * ADR-021 §2：每 Browser 一个本地代理内核（mihomo）。
 * - v1 只支持 VLESS（`vless://` 分享链接）；
 * - 配置以 JSON 写出（JSON 是合法 YAML），由 mihomo `-f` 读取；
 * - 端口随机分配、仅绑 127.0.0.1；就绪探测失败或内核提前退出 = 抛错（调用方 fail-fast）。
 */

const IS_WIN32 = platform() === 'win32'
const READY_TIMEOUT_MS = 10_000
const READY_POLL_MS = 100

export interface ProxyCoreHandle {
  port: number
  pid: number | null
  stop: () => Promise<void>
}

/** 稳定错误码，Desktop 按它给出具体文案。 */
export type ProxyCoreErrorCode = Extract<
  LaunchErrorCode,
  /** 二进制不存在 / 无执行权限 / 被杀软隔离，spawn 本身失败。 */
  | 'proxy_core_spawn_failed'
  | 'proxy_core_start_failed'
  | 'proxy_core_dns_failed'
  | 'proxy_core_config_invalid'
>

export class ProxyCoreError extends Error {
  constructor(message: string, readonly code: ProxyCoreErrorCode) {
    super(message)
    this.name = 'ProxyCoreError'
  }
}

/**
 * mihomo 配置里代理的固定名字。节点名来自用户输入，拼进 `MATCH,<name>` 规则时
 * 逗号等字符会被当成规则分隔符；配置里只有一个出站，名字本身没有意义。
 */
export const MIHOMO_PROXY_NAME = 'mb-proxy'

/**
 * 默认 DoH 列表（ADR-021）：
 * - 部分网络无法直连 1.1.1.1，因此默认列表包含多个 DoH 提供方，任一可达即可；
 * - 目标域名在 fake-ip + MATCH 下通常不本地解析，但节点 hostname 需要它；
 * - 可用 MB_PROXY_DNS_SERVERS / MB_PROXY_SERVER_DNS_SERVERS 覆盖。
 */
export const DEFAULT_PROXY_CORE_DNS_SERVERS = [
  'https://doh.pub/dns-query',
  'https://dns.alidns.com/dns-query',
  'https://1.1.1.1/dns-query',
] as const

export interface ProxyCoreDnsOptions {
  /** 目标域名 DNS（mihomo `dns.nameserver`）。 */
  nameservers?: string[]
  /** 节点 hostname DNS（mihomo `dns.proxy-server-nameserver`）；默认同 nameservers。 */
  proxyServerNameservers?: string[]
  /** 启动前节点 hostname 预检超时；默认 5000ms。 */
  preflightTimeoutMs?: number
  /** 测试注入；生产使用全局 fetch。 */
  fetchImpl?: typeof globalThis.fetch
}

export interface ResolvedProxyCoreDns {
  nameservers: string[]
  proxyServerNameservers: string[]
  preflightTimeoutMs: number
  fetchImpl?: typeof globalThis.fetch
}

class DohJsonUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DohJsonUnsupportedError'
  }
}

function normalizeDnsServers(
  input: string[] | undefined,
  fallback: readonly string[],
  label: string,
): string[] {
  const values = [...new Set((input ?? []).map(value => value.trim()).filter(Boolean))]
  if (values.length === 0)
    return [...fallback]
  for (const value of values) {
    let url: URL
    try {
      url = new URL(value)
    }
    catch {
      throw new ProxyCoreError(`${label}: invalid DNS server: ${value}`, 'proxy_core_config_invalid')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'tls:')
      throw new ProxyCoreError(`${label}: DNS server must use https:// or tls://: ${value}`, 'proxy_core_config_invalid')
  }
  return values
}

function parseDnsServerEnv(raw: string | undefined, label: string): string[] | undefined {
  if (!raw?.trim())
    return undefined
  const values = raw.split(',').map(value => value.trim()).filter(Boolean)
  if (values.length === 0)
    return undefined
  return normalizeDnsServers(values, [], label)
}

/** IPv4/IPv6 字面量（vless link 的 IPv6 hostname 可能带方括号）。 */
function isIpLiteral(server: string): boolean {
  if (isIP(server) !== 0)
    return true
  return server.startsWith('[') && server.endsWith(']') && isIP(server.slice(1, -1)) !== 0
}

/** `buildMihomoConfig` 用：只读取显式选项，不读环境变量（便于单测）。 */
function resolveDnsForConfig(
  dns?: ProxyCoreDnsOptions,
): Pick<ResolvedProxyCoreDns, 'nameservers' | 'proxyServerNameservers'> {
  const nameservers = normalizeDnsServers(
    dns?.nameservers,
    DEFAULT_PROXY_CORE_DNS_SERVERS,
    'proxy core DNS',
  )
  const proxyServerNameservers = normalizeDnsServers(
    dns?.proxyServerNameservers,
    nameservers,
    'proxy core proxy-server DNS',
  )
  return { nameservers, proxyServerNameservers }
}

/**
 * 解析最终 DNS 配置：显式选项 > 环境变量 > 默认。
 * 环境变量为逗号分隔；只接受 https://（DoH）或 tls://（DoT）。
 */
export function resolveProxyCoreDns(
  options: ProxyCoreDnsOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedProxyCoreDns {
  const envNameservers = parseDnsServerEnv(env.MB_PROXY_DNS_SERVERS, 'MB_PROXY_DNS_SERVERS')
  const envProxyServerNameservers = parseDnsServerEnv(
    env.MB_PROXY_SERVER_DNS_SERVERS,
    'MB_PROXY_SERVER_DNS_SERVERS',
  )
  const nameservers = normalizeDnsServers(
    options.nameservers,
    envNameservers ?? DEFAULT_PROXY_CORE_DNS_SERVERS,
    'proxy core DNS',
  )
  const proxyServerNameservers = normalizeDnsServers(
    options.proxyServerNameservers,
    options.nameservers?.length ? nameservers : (envProxyServerNameservers ?? nameservers),
    'proxy core proxy-server DNS',
  )
  return {
    nameservers,
    proxyServerNameservers,
    preflightTimeoutMs: options.preflightTimeoutMs ?? 5_000,
    fetchImpl: options.fetchImpl,
  }
}

/** 用 DoH JSON API 解析 A 记录；供启动前列名预检使用。 */
async function dohResolveAJson(
  serverUrl: string,
  hostname: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<string[]> {
  const url = new URL(serverUrl)
  url.searchParams.set('name', hostname)
  url.searchParams.set('type', 'A')
  const response = await fetchImpl(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok)
    throw new Error(`DoH ${serverUrl} returned HTTP ${response.status}`)
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('json'))
    throw new DohJsonUnsupportedError(`DoH ${serverUrl} does not support JSON`)
  const payload = await response.json() as {
    Status?: number
    Answer?: Array<{ type?: number, data?: string }>
  }
  if (payload.Status !== 0)
    throw new Error(`DoH ${serverUrl} status ${payload.Status ?? 'unknown'}`)
  return (payload.Answer ?? [])
    .filter(answer => answer.type === 1 && typeof answer.data === 'string' && isIP(answer.data) === 4)
    .map(answer => answer.data as string)
}

/**
 * 启动前对域名型节点做一次 DoH 解析预检。
 * - IP 节点直接跳过；
 * - 只有 https:// DoH 可参与 JSON 预检；tls:// 或全部不支持 JSON 时跳过；
 * - 任一 DoH 返回 A 记录即通过；全部失败 = 抛错（fail-fast，避免内核“端口 ready 但流量全挂”）。
 */
async function assertProxyServerResolvable(
  server: string,
  dns: ResolvedProxyCoreDns,
  fetchImpl?: typeof globalThis.fetch,
): Promise<void> {
  if (isIpLiteral(server))
    return
  const dohServers = dns.proxyServerNameservers.filter(serverUrl => serverUrl.startsWith('https://'))
  if (dohServers.length === 0)
    return
  const impl = fetchImpl ?? globalThis.fetch
  const attempts = dohServers.map(async (serverUrl) => {
    const addresses = await dohResolveAJson(serverUrl, server, dns.preflightTimeoutMs, impl)
    if (addresses.length === 0)
      throw new Error(`DoH ${serverUrl} returned no A record`)
    return addresses
  })
  try {
    // 任一可达 DoH 返回 A 记录即通过；不等待不可达的服务器超时。
    await Promise.any(attempts)
    return
  }
  catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every(item => item instanceof DohJsonUnsupportedError))
      return
    const reason = errors.at(-1)
    throw new ProxyCoreError(
      `proxy server hostname did not resolve: ${server}${reason ? ` (${String(reason)})` : ''}`,
      'proxy_core_dns_failed',
    )
  }
}

interface VlessParams {
  uuid: string
  server: string
  port: number
  name: string
  tls: boolean
  servername?: string
  network: 'tcp' | 'ws' | 'grpc'
  flow?: string
  wsPath?: string
  wsHost?: string
  grpcServiceName?: string
  reality?: { publicKey: string, shortId?: string }
  clientFingerprint?: string
  allowInsecure: boolean
}

/** 解析 vless:// 分享链接（v1 支持 tcp/ws/grpc + tls/reality）。 */
export function parseVlessLink(link: string): VlessParams {
  let url: URL
  try {
    url = new URL(link)
  }
  catch {
    throw new ProxyCoreError('invalid vless link', 'proxy_core_config_invalid')
  }
  if (url.protocol !== 'vless:')
    throw new ProxyCoreError(`unsupported proxy protocol: ${url.protocol.replace(':', '')}`, 'proxy_core_config_invalid')

  const uuid = decodeURIComponent(url.username)
  const server = url.hostname
  const port = Number(url.port)
  if (!uuid || !server || !Number.isInteger(port) || port <= 0 || port > 65535)
    throw new ProxyCoreError('vless link missing uuid/server/port', 'proxy_core_config_invalid')

  const params = url.searchParams
  const security = (params.get('security') ?? 'none').toLowerCase()
  const tls = security === 'tls' || security === 'reality' || security === 'xtls'
  const networkRaw = (params.get('type') ?? 'tcp').toLowerCase()
  const network = networkRaw === 'ws' || networkRaw === 'grpc' ? networkRaw : 'tcp'

  const realityPbk = params.get('pbk') ?? undefined
  const reality = security === 'reality' && realityPbk
    ? { publicKey: realityPbk, shortId: params.get('sid') ?? undefined }
    : undefined
  if (security === 'reality' && !reality)
    throw new ProxyCoreError('vless reality requires pbk', 'proxy_core_config_invalid')

  return {
    uuid,
    server,
    port,
    name: `vless-${server}:${port}`,
    tls,
    servername: params.get('sni') ?? params.get('peer') ?? (network === 'ws' ? params.get('host') ?? undefined : undefined),
    network,
    flow: params.get('flow') ?? undefined,
    wsPath: network === 'ws' ? (params.get('path') ?? '/') : undefined,
    wsHost: network === 'ws' ? (params.get('host') ?? undefined) : undefined,
    grpcServiceName: network === 'grpc' ? (params.get('serviceName') ?? undefined) : undefined,
    reality,
    clientFingerprint: params.get('fp') ?? (reality ? 'chrome' : undefined),
    allowInsecure: params.get('allowInsecure') === '1' || params.get('insecure') === '1',
  }
}

/** ADR-021：明文节点字段（Admin 从 YAML 白名单化后提交）→ 内部参数。 */
export function vlessParamsFromNode(node: ProxyVlessNode): VlessParams {
  const server = typeof node.server === 'string' ? node.server.trim() : ''
  const uuid = typeof node.uuid === 'string' ? node.uuid.trim() : ''
  const port = Number(node.port)
  if (!server || !uuid || !Number.isInteger(port) || port <= 0 || port > 65535)
    throw new ProxyCoreError('vless node missing uuid/server/port', 'proxy_core_config_invalid')
  const tls = node.tls === true
  const network = node.network === 'ws' || node.network === 'grpc' ? node.network : 'tcp'
  if (node.realityPublicKey && !tls)
    throw new ProxyCoreError('vless reality requires tls', 'proxy_core_config_invalid')
  return {
    uuid,
    server,
    port,
    name: node.name?.trim() || `vless-${server}:${port}`,
    tls,
    servername: node.servername ?? (network === 'ws' ? node.wsHost ?? undefined : undefined),
    network,
    flow: node.flow ?? undefined,
    wsPath: network === 'ws' ? (node.wsPath ?? '/') : undefined,
    wsHost: network === 'ws' ? node.wsHost ?? undefined : undefined,
    grpcServiceName: network === 'grpc' ? node.grpcServiceName ?? undefined : undefined,
    reality: node.realityPublicKey
      ? { publicKey: node.realityPublicKey, shortId: node.realityShortId ?? undefined }
      : undefined,
    clientFingerprint: node.clientFingerprint ?? (node.realityPublicKey ? 'chrome' : undefined),
    allowInsecure: node.skipCertVerify === true,
  }
}

export function buildMihomoProxy(vless: VlessParams): Record<string, unknown> {
  const proxy: Record<string, unknown> = {
    name: vless.name,
    type: 'vless',
    server: vless.server,
    port: vless.port,
    uuid: vless.uuid,
    udp: true,
    tls: vless.tls,
  }
  if (vless.servername)
    proxy.servername = vless.servername
  if (vless.allowInsecure)
    proxy['skip-cert-verify'] = true
  if (vless.clientFingerprint)
    proxy['client-fingerprint'] = vless.clientFingerprint
  if (vless.flow)
    proxy.flow = vless.flow
  if (vless.network !== 'tcp') {
    proxy.network = vless.network
    if (vless.network === 'ws') {
      proxy['ws-opts'] = {
        path: vless.wsPath ?? '/',
        ...(vless.wsHost ? { headers: { Host: vless.wsHost } } : {}),
      }
    }
    else if (vless.network === 'grpc' && vless.grpcServiceName) {
      proxy['grpc-opts'] = { 'grpc-service-name': vless.grpcServiceName }
    }
  }
  if (vless.reality) {
    proxy['reality-opts'] = {
      'public-key': vless.reality.publicKey,
      ...(vless.reality.shortId ? { 'short-id': vless.reality.shortId } : {}),
    }
  }
  return proxy
}

/** 生成最小 mihomo 配置（JSON 是合法 YAML，避免引入 YAML 依赖）。 */
export function buildMihomoConfig(
  profile: ProxyCoreProfileConfig,
  port: number,
  dnsOptions?: ProxyCoreDnsOptions,
): Record<string, unknown> {
  if (profile.protocol !== 'vless')
    throw new ProxyCoreError(`proxy protocol not enabled yet: ${profile.protocol}`, 'proxy_core_config_invalid')
  const resolvedDns = resolveDnsForConfig(dnsOptions)
  const vless = profile.node
    ? vlessParamsFromNode(profile.node)
    : profile.link
      ? parseVlessLink(profile.link)
      : (() => { throw new ProxyCoreError('proxy core config requires link or node', 'proxy_core_config_invalid') })()
  const proxy = buildMihomoProxy(vless)
  return {
    'mixed-port': port,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    mode: 'rule',
    'log-level': 'warning',
    // DNS：DoH 引导；目标域名由 Chromium 交给 HTTP 代理，不在本地解析
    dns: {
      enable: true,
      'enhanced-mode': 'fake-ip',
      nameserver: resolvedDns.nameservers,
      'proxy-server-nameserver': resolvedDns.proxyServerNameservers,
    },
    profile: { 'store-selected': false, 'store-fake-ip': false },
    proxies: [{ ...proxy, name: MIHOMO_PROXY_NAME }],
    rules: [`MATCH,${MIHOMO_PROXY_NAME}`],
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === 'object')
          resolve(address.port)
        else
          reject(new ProxyCoreError('failed to allocate loopback port', 'proxy_core_start_failed'))
      })
    })
  })
}

function isPortOpen(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = (value: boolean) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function hasExited(child: ChildProcess): boolean {
  // Windows 上被 TerminateProcess 结束时 exitCode 仍为 null，只有 signalCode 有值；
  // 只看 exitCode 会把已退出误判为存活，导致 stop() 白等兜底超时。
  return child.exitCode !== null || child.signalCode !== null
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child))
    return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function terminate(child: ChildProcess, pid: number | null): Promise<void> {
  if (!pid || hasExited(child))
    return
  if (IS_WIN32) {
    // Windows 上 child.kill 即 TerminateProcess，通常毫秒级完成；
    // taskkill /T 在高并发下可能排队数秒（20 路并发验证时可超过 8s），因此只作兜底，
    // 避免 stop() 在进程仍存活时提前返回。
    try {
      child.kill('SIGKILL')
    }
    catch {
      // 已退出
    }
    await waitForExit(child, 2_000)
    if (hasExited(child))
      return
    const { execFile } = await import('node:child_process')
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/F', '/T', '/PID', String(pid)], { timeout: 5_000, windowsHide: true }, () => resolve())
    })
    await waitForExit(child, 2_000)
    return
  }
  try {
    child.kill('SIGTERM')
  }
  catch {
    // 已退出
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      }
      catch {
        // 已退出
      }
      resolve()
    }, 2_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export interface StartProxyCoreInput {
  /** mihomo 可执行文件绝对路径（Desktop 打包或 MB_PROXY_CORE_BIN）。 */
  bin: string
  /** 附加启动参数（例如包装脚本/测试桩需要先指定入口）。 */
  binArgs?: string[]
  /** 该 Browser 专属目录（配置写在这里，停止时整体删除）。 */
  dir: string
  profile: ProxyCoreProfileConfig
  /** 可选 DNS 覆盖（默认读取 MB_PROXY_* 环境变量，再回落到内置 DoH 列表）。 */
  dns?: ProxyCoreDnsOptions
}

export async function startProxyCore(input: StartProxyCoreInput): Promise<ProxyCoreHandle> {
  const dns = resolveProxyCoreDns(input.dns)
  // 域名型节点先做一次 DoH 预检：失败即中止，避免“端口 ready 但所有流量都解析失败”。
  if (input.profile.protocol === 'vless') {
    const server = input.profile.node
      ? vlessParamsFromNode(input.profile.node).server
      : input.profile.link
        ? parseVlessLink(input.profile.link).server
        : null
    if (server)
      await assertProxyServerResolvable(server, dns, dns.fetchImpl)
  }

  await mkdir(input.dir, { recursive: true })
  // 端口先分配再写配置：内核就绪探测必须与配置里的 mixed-port 一致
  const port = await allocateLoopbackPort()
  const config = buildMihomoConfig(input.profile, port, dns)
  const configPath = join(input.dir, 'config.json')
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })

  const child = spawn(input.bin, [...(input.binArgs ?? []), '-f', configPath, '-d', input.dir], {
    stdio: 'ignore',
    windowsHide: true,
  })
  // 用对象承载退出状态：闭包赋值不会被 TS 的控制流分析当成"永远为 null"
  const state: {
    exited: { code: number | null, signal: string | null } | null
    spawnError: NodeJS.ErrnoException | null
  } = { exited: null, spawnError: null }
  child.once('exit', (code, signal) => {
    state.exited = { code, signal }
  })
  // 未监听的 'error' 会变成主进程 uncaughtException；整个生命周期都保留监听
  child.on('error', (err: NodeJS.ErrnoException) => {
    state.spawnError ??= err
  })

  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (state.spawnError) {
      await rm(input.dir, { recursive: true, force: true }).catch(() => {})
      const errno = state.spawnError.code ? ` (${state.spawnError.code})` : ''
      throw new ProxyCoreError(`failed to start proxy core${errno}: ${state.spawnError.message}`, 'proxy_core_spawn_failed')
    }
    if (state.exited) {
      await rm(input.dir, { recursive: true, force: true }).catch(() => {})
      throw new ProxyCoreError(`proxy core exited before ready (code=${state.exited.code ?? 'null'} signal=${state.exited.signal ?? 'null'})`, 'proxy_core_start_failed')
    }
    if (await isPortOpen(port))
      break
    await new Promise(resolve => setTimeout(resolve, READY_POLL_MS))
  }
  if (!(await isPortOpen(port))) {
    await terminate(child, child.pid ?? null)
    await rm(input.dir, { recursive: true, force: true }).catch(() => {})
    throw new ProxyCoreError('proxy core did not become ready in time', 'proxy_core_start_failed')
  }
  // 端口就绪说明内核已读完配置（只在启动时读一次）：立即删除含节点凭据的 config.json，
  // 崩溃 / 强杀后不会在 .mb-proxy-core/<instanceId>/ 留下明文凭据
  await rm(configPath, { force: true }).catch(() => {})

  // 并发/重复 stop 共享同一次回收：第二次调用会等待第一次真正结束，
  // 而不是在进程尚未退出时提前 resolve（20 路并发压测的回归点）。
  let stopPromise: Promise<void> | null = null
  return {
    port,
    pid: child.pid ?? null,
    stop() {
      stopPromise ??= (async () => {
        await terminate(child, child.pid ?? null)
        await rm(input.dir, { recursive: true, force: true }).catch(() => {})
      })()
      return stopPromise
    },
  }
}

/**
 * 代理内核运行目录放在 browsersRoot 下、按实例隔离，**不在 browserDir 内**——
 * 其 config.json 含节点凭据，放在 browserDir 里会进 manifest、对象、bundle 与 History 快照。
 */
export function proxyCoreRuntimeDir(browsersRoot: string, instanceId: string): string {
  return join(browsersRoot, '.mb-proxy-core', instanceId)
}

/** 旧版本放在 browserDir 内的代理内核目录名；启动时删除残留。 */
export const LEGACY_PROXY_CORE_DIRNAME = '.proxy-core'
