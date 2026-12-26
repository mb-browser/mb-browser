import { binaryInfo, ensureBinary, launchPersistentContext } from 'cloakbrowser'
import type { BrowserContextOptions } from 'playwright-core'
import {
  bootBrowserSession,
  buildCloakBrowserLaunchFields,
  buildLaunchArgs,
  CLOAK_IGNORE_DEFAULT_ARGS,
  isChromiumProfileNewerThanBinary,
  prepareChromiumSessionPrefs,
  readProfileLastVersion,
  startBrowserLifecycleWatch,
  type BrowserLauncher,
  type BrowserSession,
  type LaunchBrowserOptions,
} from '@mb-browser/core'
import { basename } from 'node:path'
import { resolveChromiumPidForBrowserDir } from './resolve-chromium-pid.js'
import { LocalizedIpcError } from './localized-error.js'
import { tMain } from './locale.js'
import { verifyCloakBrowserBinary } from './cloak-browser-bin.js'
import {
  applyLocalBrowserOverride,
  promptLocalBrowserFallback,
  resetDownloadFailures,
  shouldPromptLocalFallback,
  trackDownloadFailure,
} from './binary-fallback.js'

function summarizeProxy(
  proxy: NonNullable<ReturnType<typeof buildCloakBrowserLaunchFields>['proxy']>,
): string {
  if (typeof proxy === 'string')
    return proxy.replace(/:([^:@/]+)@/, ':***@')
  const auth = proxy.username ? `${proxy.username}:***@` : ''
  const host = proxy.server.replace(/^[^:]+:\/\//, '')
  return `${proxy.server.split(':')[0]}://${auth}${host}`
}

function isDownloadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('fetch failed')
    || msg.includes('UND_ERR_SOCKET')
    || msg.includes('download')
    || msg.includes('ECONNREFUSED')
    || msg.includes('ETIMEDOUT')
    || msg.includes('socket hang up')
}

export const cloakBrowserLauncher: BrowserLauncher = {
  async launch(options: LaunchBrowserOptions): Promise<BrowserSession> {
    // 供应链：安装后二进制完整性校验；不匹配则 fail-closed，不进入启动链。
    await verifyCloakBrowserBinary()

    options.onProgress?.('preparing_profile')
    await prepareChromiumSessionPrefs(options.browserDir, {
      countryCode: options.config.countryCode,
      timezone: options.config.timezone,
      locale: options.config.locale,
      proxy: options.config.proxy ?? options.config.proxyConfig ?? null,
    })

    // Cloak free 档各 OS 主版本可能不一致（darwin 145 / linux-arm64 146）；
    // 用较新 OS 写入的 Sessions 在较旧二进制上会 SIGTRAP 崩掉。
    const profileLastVersion = await readProfileLastVersion(options.browserDir)
    const localBinaryVersion = binaryInfo().version
    if (
      profileLastVersion
      && localBinaryVersion
      && isChromiumProfileNewerThanBinary(profileLastVersion, localBinaryVersion)
    ) {
      throw new LocalizedIpcError(
        'chromium_version_mismatch',
        tMain('launch.chromiumVersionMismatch', {
          profileVersion: profileLastVersion,
          binaryVersion: localBinaryVersion,
        }),
      )
    }

    const args = buildLaunchArgs(options.config)
    // 固定 CDP 端口只给 E2E 用；打包版里单独设这个变量不能打开调试端口
    const cdpPort = process.env.MB_BROWSER_E2E === '1' ? process.env.MB_BROWSER_E2E_CDP_PORT?.trim() : undefined
    if (cdpPort && /^\d{1,5}$/.test(cdpPort))
      args.push(`--remote-debugging-port=${cdpPort}`)

    const cloakFields = buildCloakBrowserLaunchFields(options.config)

    const launchOptions: Parameters<typeof launchPersistentContext>[0] = {
      userDataDir: options.browserDir,
      headless: false,
      args,
      // 覆盖 Cloak 默认 ignore 列表：额外滤掉 Playwright 强制的 about:blank
      launchOptions: {
        ignoreDefaultArgs: [...CLOAK_IGNORE_DEFAULT_ARGS],
      },
    }

    if (options.storageState && typeof options.storageState === 'object') {
      launchOptions.contextOptions = {
        storageState: options.storageState as BrowserContextOptions['storageState'],
      }
    }

    if (cloakFields.userAgent)
      launchOptions.userAgent = cloakFields.userAgent
    if (cloakFields.proxy)
      launchOptions.proxy = cloakFields.proxy
    if (cloakFields.timezone)
      launchOptions.timezone = cloakFields.timezone
    if (cloakFields.locale)
      launchOptions.locale = cloakFields.locale
    if (cloakFields.geoip)
      launchOptions.geoip = true
    if (cloakFields.humanize)
      launchOptions.humanize = true
    if (cloakFields.viewport)
      launchOptions.viewport = cloakFields.viewport

    console.log(
      '[CloakBrowser] launch browser=%s proxy=%s timezone=%s locale=%s geoip=%s humanize=%s',
      basename(options.browserDir),
      cloakFields.proxy ? summarizeProxy(cloakFields.proxy) : 'none',
      cloakFields.timezone ?? 'default',
      cloakFields.locale ?? 'default',
      cloakFields.geoip ? 'true' : 'false',
      cloakFields.humanize ? 'true' : 'false',
    )

    options.onProgress?.('launching_browser')
    // 带下载失败回退的启动尝试。
    // 如果 cloakbrowser 下载二进制失败且已达到阈值，
    // 则提示用户改用本地系统浏览器。
    // 首次使用时先下载锁定版本，下载完立刻按 binaries.lock.json 校验再启动；
    // 不让未校验的二进制进入启动链（上游未签名的版本也靠这一步兜底）
    const launchVerified = async () => {
      await ensureBinary()
      await verifyCloakBrowserBinary()
      return launchPersistentContext(launchOptions)
    }
    let context: Awaited<ReturnType<typeof launchPersistentContext>>
    try {
      context = await launchVerified()
    }
    catch (err) {
      if (!isDownloadError(err))
        throw err

      const failCount = trackDownloadFailure(err)
      console.log(`[CloakBrowser] download failed (attempt #${failCount})`)

      if (shouldPromptLocalFallback()) {
        const localPath = await promptLocalBrowserFallback()
        if (localPath) {
          applyLocalBrowserOverride(localPath)
          console.log('[CloakBrowser] retrying launch with local browser fallback')
          context = await launchVerified()
        }
        else {
          throw err
        }
      }
      else {
        throw err
      }
    }

    // 下载成功 —— 重置失败计数
    resetDownloadFailures()

    options.onProgress?.('restoring_session')
    const boot = await bootBrowserSession(context, options.browserDir)
    console.log('[CloakBrowser] session boot=%s browser=%s', boot, basename(options.browserDir))

    if (boot === 'restore-failed') {
      await context.close().catch(() => {})
      throw new LocalizedIpcError('session_restore_failed', tMain('launch.sessionRestoreFailed'))
    }

    const browser = context.browser()
    const chromiumBrowser = browser as { process?: () => { pid?: number } } | null
    let pid = chromiumBrowser?.process?.()?.pid ?? null
    if (!pid)
      pid = await resolveChromiumPidForBrowserDir(options.browserDir)

    const browserDir = options.browserDir

    return {
      context,
      pid,
      watchShutdown(onShutdown) {
        return startBrowserLifecycleWatch({
          context,
          browserDir,
          onShutdown,
        })
      },
      async close() {
        await context.close().catch(() => {})
      },
    }
  },
}
