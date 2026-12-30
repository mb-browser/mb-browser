import { randomUUID } from 'node:crypto'
import {
  describeErrorChain,
  LOG_EVENTS,
  PROXY_TEST_STAGES,
  summarizeErrorDetail,
  type GeoLookupTemplate,
  type ProxyCoreProfileConfig,
  type ProxyEndpointProfileConfig,
  type ProxyProfileTestResult,
  type ProxyTestStage,
  type ProxyTestStageResult,
  type ResolvedLaunchProxy,
} from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { coreChild } from '../diagnostics/logger.js'
import { resolveGeoFallbackTemplates } from '../geo/fallback-templates.js'
import { resolveGeoLookupWithFallback } from '../geo/geo-resolver.js'
import { fetchThroughProxy } from '../geo/proxy-fetch.js'
import {
  PROXY_CORE_LOG_TAIL_LINES,
  ProxyCoreError,
  proxyCoreRuntimeDir,
  socks5UpstreamForEndpoint,
  startProxyCore,
  type ProxyCoreDnsOptions,
  type ProxyCoreHandle,
  type ProxyCoreSource,
} from './proxy-core.js'
import { resolveBrowserGeoTemplate } from './resolve-launch-config.js'

/**
 * ADR-021 修订（检测与诊断）：Desktop 配置面板的「测试代理档案」。
 * 临时起一个内核 → 经节点访问探测地址 → 经节点查一次出口；分阶段报告卡在哪一步。
 * 凭据走与启动相同的 `GET /api/browsers/:id/proxy-profile`，服务端照常写取凭据审计。
 */

/**
 * 连通探测地址：并发访问，任一返回 HTTP 响应即说明隧道已打通。
 * 用多家的地址，避免节点出口恰好屏蔽某一家时误报「连接节点」失败。
 */
export const DEFAULT_PROXY_TEST_PROBE_URLS = [
  'https://www.gstatic.com/generate_204',
  'https://cp.cloudflare.com/generate_204',
  'https://captive.apple.com/hotspot-detect.html',
] as const
const PROBE_TIMEOUT_MS = 15_000
const EGRESS_TIMEOUT_MS = 20_000
/** 探测失败后稍等内核把对应的 dial 错误写进日志再取尾部。 */
const LOG_SETTLE_MS = 300

export interface TestBrowserProxyProfileInput {
  api: ApiClient
  browserId: string
  /** 内核可执行文件；抛错（Desktop lock 校验失败）或返回 null 都算「内核文件」阶段失败。 */
  getProxyCoreBin: () => string | null
  /** 运行目录根（与实例内核同在 `<browsersRoot>/.mb-proxy-core/` 下，目录名带 test- 前缀）。 */
  browsersRoot: string
  binArgs?: string[]
  dns?: ProxyCoreDnsOptions
  probeUrls?: readonly string[]
  probeTimeoutMs?: number
  egressTimeoutMs?: number
  /** 覆盖内置 geo 兜底 provider；传 [] 可关闭。 */
  fallbackTemplates?: GeoLookupTemplate[]
  fetchImpl?: typeof globalThis.fetch
}

class StageFailure extends Error {
  constructor(
    readonly stage: ProxyTestStage,
    readonly code: string | null,
    detail: string,
    readonly logTail: string[] = [],
  ) {
    super(detail)
    this.name = 'StageFailure'
  }
}

function errorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

function detailOf(err: unknown): string {
  return summarizeErrorDetail(describeErrorChain(err), 600)
}

async function settleLogs(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, LOG_SETTLE_MS))
}

/**
 * 档案取不到（未绑定 / 无权限 / 网络错误）直接抛错，由 IPC 层按通用错误展示；
 * 之后的各阶段失败都以 `{ ok: false }` 结果返回，不抛错。
 */
/**
 * 测试期间临时起的内核：不归 BrowserManager 管，单独登记。
 * 退出 / 登出 / 切换服务器时由 Desktop 调 stopActiveProxyTests() 停掉；
 * 进程直接退出（不走优雅关停）时由 exit 钩子同步 kill，避免留下无鉴权的本地代理端口。
 */
const activeTestCores = new Set<ProxyCoreHandle>()
let exitHookInstalled = false

function trackTestCore(core: ProxyCoreHandle): void {
  activeTestCores.add(core)
  if (exitHookInstalled)
    return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const handle of activeTestCores) {
      if (handle.pid) {
        try {
          process.kill(handle.pid, 'SIGKILL')
        }
        catch {
          // 已退出
        }
      }
    }
  })
}

/** 停掉所有进行中的代理测试内核（进行中的测试会以失败结果返回）。 */
export async function stopActiveProxyTests(): Promise<void> {
  await Promise.all([...activeTestCores].map(core => core.stop().catch(() => {})))
  activeTestCores.clear()
}

export async function testBrowserProxyProfile(input: TestBrowserProxyProfileInput): Promise<ProxyProfileTestResult> {
  const log = coreChild({ phase: 'ProxyTest', browserId: input.browserId })
  // purpose=test 只进服务端取凭据审计，让 Admin 能区分「启动」与「测试」
  const profile = await input.api.getBrowserProxyProfile(input.browserId, { purpose: 'test' })
  // 没绑档案时测 Browser 自己保存的自定义代理（与启动链同一份配置与口令）
  let endpoint: ProxyEndpointProfileConfig | null = null
  if (!profile) {
    const config = await input.api.getBrowserConfig(input.browserId)
    if (!config.proxy.server)
      throw new Error('No proxy is configured for this browser')
    const secrets = config.proxy.hasPassword
      ? await input.api.getBrowserLaunchSecrets(input.browserId, { purpose: 'test' })
      : null
    endpoint = { server: config.proxy.server, username: config.proxy.username, password: secrets?.proxyPassword ?? null }
  }
  else if (profile.kind === 'endpoint') {
    endpoint = profile.config as ProxyEndpointProfileConfig
  }

  const stages = new Map<ProxyTestStage, ProxyTestStageResult>(
    PROXY_TEST_STAGES.map(stage => [stage, { stage, status: 'not_run', durationMs: null }]),
  )
  async function runStage<T>(stage: ProxyTestStage, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now()
    try {
      const value = await fn()
      stages.set(stage, { stage, status: 'ok', durationMs: Date.now() - t0 })
      return value
    }
    catch (err) {
      const failure = err instanceof StageFailure ? err : new StageFailure(stage, errorCode(err), detailOf(err))
      // 失败可能归到后一阶段（内核启动前的节点域名预检算「连接节点」），此时本阶段视为已通过
      stages.set(stage, { stage, status: failure.stage === stage ? 'failed' : 'ok', durationMs: Date.now() - t0 })
      throw failure
    }
  }

  const base = {
    profileId: profile?.id ?? null,
    profileName: profile?.name ?? null,
    kind: profile?.kind ?? 'endpoint' as const,
    testedAt: new Date().toISOString(),
  }
  let core: ProxyCoreHandle | null = null
  try {
    let proxy: ResolvedLaunchProxy
    // 带认证的 SOCKS5 与启动链一样经内核（Chromium 不支持 SOCKS5 认证），测试结果才代表真实启动
    let coreSource: ProxyCoreSource | null = endpoint ? null : profile!.config as ProxyCoreProfileConfig
    if (endpoint) {
      try {
        coreSource = socks5UpstreamForEndpoint(endpoint)
      }
      catch (err) {
        throw new StageFailure('core_start', errorCode(err), detailOf(err))
      }
    }
    if (coreSource) {
      const source = coreSource
      const bin = await runStage('core_binary', async () => {
        const resolved = input.getProxyCoreBin()
        if (!resolved)
          throw new StageFailure('core_binary', 'proxy_core_binary_invalid', 'proxy core binary not found')
        return resolved
      })
      core = await runStage('core_start', async () => {
        try {
          return await startProxyCore({
            bin,
            binArgs: input.binArgs,
            dir: proxyCoreRuntimeDir(input.browsersRoot, `test-${randomUUID()}`),
            profile: source,
            dns: input.dns,
          })
        }
        catch (err) {
          // 节点域名解析失败发生在起进程之前，但对用户来说是「连不上节点」
          if (err instanceof ProxyCoreError && err.code === 'proxy_core_dns_failed')
            throw new StageFailure('node_connect', err.code, detailOf(err), err.logTail)
          throw new StageFailure('core_start', errorCode(err), detailOf(err), err instanceof ProxyCoreError ? err.logTail : [])
        }
      })
      trackTestCore(core)
      proxy = { server: `http://127.0.0.1:${core.port}` }
    }
    else {
      stages.set('core_binary', { stage: 'core_binary', status: 'skipped', durationMs: null })
      stages.set('core_start', { stage: 'core_start', status: 'skipped', durationMs: null })
      proxy = {
        server: endpoint!.server,
        username: endpoint!.username ?? undefined,
        password: endpoint!.password ?? undefined,
      }
    }

    const latencyMs = await runStage('node_connect', async () => {
      const t0 = Date.now()
      const urls = input.probeUrls?.length ? input.probeUrls : DEFAULT_PROXY_TEST_PROBE_URLS
      const failures: string[] = []
      const attempts = urls.map(async (url) => {
        try {
          const response = await fetchThroughProxy(url, proxy, {
            timeoutMs: input.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
            fetchImpl: input.fetchImpl,
          })
          await response.arrayBuffer().catch(() => {})
          return Date.now() - t0
        }
        catch (err) {
          failures.push(`${new URL(url).hostname}: ${describeErrorChain(err)}`)
          throw err
        }
      })
      try {
        // 延迟取最先成功的那一个
        return await Promise.any(attempts)
      }
      catch {
        if (core)
          await settleLogs()
        throw new StageFailure(
          'node_connect',
          null,
          summarizeErrorDetail(`all probes failed: ${failures.join('; ')}`, 600),
          core?.logTail(PROXY_CORE_LOG_TAIL_LINES) ?? [],
        )
      }
    })

    const egress = await runStage('egress_lookup', async () => {
      try {
        const { template } = await resolveBrowserGeoTemplate(input.api, input.browserId)
        return await resolveGeoLookupWithFallback(template, proxy, {
          timeoutMs: input.egressTimeoutMs ?? EGRESS_TIMEOUT_MS,
          fetchImpl: input.fetchImpl,
          fallbackTemplates: input.fallbackTemplates ?? resolveGeoFallbackTemplates(),
        })
      }
      catch (err) {
        if (core)
          await settleLogs()
        throw new StageFailure('egress_lookup', errorCode(err), detailOf(err), core?.logTail(PROXY_CORE_LOG_TAIL_LINES) ?? [])
      }
    })

    log.info(LOG_EVENTS.proxyTestOk, 'proxy test passed', { profileId: base.profileId, kind: base.kind, viaCore: Boolean(core), latencyMs })
    return {
      ...base,
      ok: true,
      stages: [...stages.values()],
      latencyMs,
      egress: {
        ip: egress.ip ?? null,
        countryCode: egress.countryCode ?? null,
        city: egress.city ?? null,
        timezone: egress.timezone ?? null,
      },
    }
  }
  catch (err) {
    const failure = err instanceof StageFailure
      ? err
      : new StageFailure('egress_lookup', errorCode(err), detailOf(err))
    if (stages.get(failure.stage)?.status !== 'failed')
      stages.set(failure.stage, { stage: failure.stage, status: 'failed', durationMs: null })
    log.warn(LOG_EVENTS.proxyTestFail, 'proxy test failed', {
      profileId: base.profileId,
      kind: base.kind,
      stage: failure.stage,
      code: failure.code,
      detail: failure.message,
    })
    return {
      ...base,
      ok: false,
      stages: [...stages.values()],
      failedStage: failure.stage,
      code: failure.code,
      detail: failure.message,
      logTail: failure.logTail,
    }
  }
  finally {
    if (core) {
      activeTestCores.delete(core)
      await core.stop().catch(() => {})
    }
  }
}
