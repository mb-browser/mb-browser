import { launchPersistentContext, binaryInfo } from 'cloakbrowser'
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

/**
 * ADR-022：独立应用壳的 CloakBrowser 适配器。
 * 与 Desktop 共用启动参数/会话恢复；不做二进制下载回退，运行时由包内 runtime 提供。
 */

export type StandaloneLaunchErrorCode =
  | 'chromium_version_mismatch'
  | 'session_restore_failed'
  | 'launch_failed'

export class StandaloneLaunchError extends Error {
  constructor(
    readonly code: StandaloneLaunchErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'StandaloneLaunchError'
  }
}

export function createStandaloneLauncher(): BrowserLauncher {
  return {
    async launch(options: LaunchBrowserOptions): Promise<BrowserSession> {
      await prepareChromiumSessionPrefs(options.browserDir, {
        countryCode: options.config.countryCode,
        timezone: options.config.timezone,
        locale: options.config.locale,
        proxy: options.config.proxy ?? options.config.proxyConfig ?? null,
      })

      const profileLastVersion = await readProfileLastVersion(options.browserDir)
      const localBinaryVersion = binaryInfo().version
      if (
        profileLastVersion
        && localBinaryVersion
        && isChromiumProfileNewerThanBinary(profileLastVersion, localBinaryVersion)
      ) {
        throw new StandaloneLaunchError(
          'chromium_version_mismatch',
          `profile Chromium ${profileLastVersion} is newer than bundled ${localBinaryVersion}; re-export with a matching runtime`,
        )
      }

      const args = buildLaunchArgs(options.config)
      const cloakFields = buildCloakBrowserLaunchFields(options.config)
      const launchOptions: Parameters<typeof launchPersistentContext>[0] = {
        userDataDir: options.browserDir,
        headless: false,
        args,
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

      let context: Awaited<ReturnType<typeof launchPersistentContext>>
      try {
        context = await launchPersistentContext(launchOptions)
      }
      catch (error) {
        throw new StandaloneLaunchError('launch_failed', 'failed to launch CloakBrowser', error)
      }

      const boot = await bootBrowserSession(context, options.browserDir)
      if (boot === 'restore-failed') {
        await context.close().catch(() => {})
        throw new StandaloneLaunchError('session_restore_failed', 'Chromium session restore failed')
      }

      const browser = context.browser()
      const chromiumBrowser = browser as { process?: () => { pid?: number } } | null
      const pid = chromiumBrowser?.process?.()?.pid ?? null

      return {
        context,
        pid,
        watchShutdown(onShutdown) {
          return startBrowserLifecycleWatch({
            context,
            browserDir: options.browserDir,
            onShutdown,
          })
        },
        async close() {
          await context.close().catch(() => {})
        },
      }
    },
  }
}