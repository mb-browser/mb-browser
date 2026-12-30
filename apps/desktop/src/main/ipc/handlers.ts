import { app, dialog, shell } from 'electron'
import { binaryInfo } from 'cloakbrowser'
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type {
  Browser,
  BrowserSyncVersion,
  ProxyProfileInput,
  ProxyProfileUpdateInput,
  RendererLogPayload,
  TakeoverLatestResult,
  TakeoverRequest,
  UpdateBrowserConfigInput,
  UpdateBrowserMetadataInput,
} from '@mb-browser/shared'
import { isOAuthProvider, LOG_EVENTS, resolveNodePlatform } from '@mb-browser/shared'
import {
  exportBrowserPackage,
  fetchOAuthProviders,
  OAuthLoginError,
  pickRendererSettingsUpdate,
  resolveMachineId,
  startOAuthLogin,
  stopActiveProxyTests,
  stopInstancesForLogout,
  testBrowserProxyProfile,
  toRendererSettings,
  uploadBrowserExtensionPackage,
  probeServer,
  type ExportBrowserPackageLicenseInput,
  type RunningInstance,
  type SessionLoginResult,
} from '@mb-browser/core'
import type { IpcResult } from '../../preload/index.js'
import { exportSupportPack, openAppLogsFolder } from '../app-log.js'
import { browserManager, resetBrowserRuntime, resolveBrowsersDir } from '../browser-manager.js'
import { resolveProxyCoreBin } from '../proxy-core-bin.js'
import { inspectRuntimeEnvironment } from '../runtime-status.js'
import { packageExports } from '../package-exports.js'
import { desktopLogger } from '../logger.js'
import { refreshMainLocaleUi } from '../locale-ui.js'
import { runtimeHolder } from '../runtime-holder.js'
import { clearClientConfigCache, getCachedClientConfig, refreshClientConfig } from '../client-config.js'
import { desktopSettingsStore, getSettings, updateSettings } from '../settings-store.js'
import { startInboxWatcher, stopInboxWatcher } from '../inbox-watcher.js'
import { applyLaunchAtLogin } from '../login-item.js'
import { tMain } from '../locale.js'
import { LocalizedIpcError } from '../localized-error.js'
import { showSystemNotification } from '../system-notifications.js'
import { clearClientUpgradeRequired } from '../update-check.js'
import { showMainWindow } from '../window-manager.js'
import { isAllowedOAuthStartUrl } from '../oauth-external.js'
import { buildAuthSession, loginWithClientAudience } from './auth.js'
import { isSessionExpired, withIpcLog, wrapIpc } from './wrap.js'
import { secureHandle } from './secure-handle.js'

const RENDERER_LOG_WINDOW_MS = 60_000
/**
 * `shell:show-item-in-folder` 只允许打开本进程导出过的产物路径。
 * renderer 传来的字符串若能任意打开 / 探测路径（含 Windows UNC 触发 SMB 访问），被攻破的 renderer
 * 就多了一个探测原语；导出产物路径由 main 自己生成，记在这里即可。
 */
const revealablePaths = new Set<string>()
const RENDERER_LOG_MAX_PER_WINDOW = 100
// E2E 专用：模拟一次元数据保存失败，验证创建流程不会重复建 Browser。
let e2eMetadataFailureConsumed = false
let rendererLogWindowStartedAt = 0
let rendererLogCount = 0

function acceptRendererLog(): boolean {
  const now = Date.now()
  if (now - rendererLogWindowStartedAt >= RENDERER_LOG_WINDOW_MS) {
    rendererLogWindowStartedAt = now
    rendererLogCount = 0
  }
  if (rendererLogCount >= RENDERER_LOG_MAX_PER_WINDOW)
    return false
  rendererLogCount += 1
  return true
}

function isValidRendererLog(payload: Partial<RendererLogPayload>): payload is RendererLogPayload {
  if (!payload || typeof payload !== 'object')
    return false
  if (!['debug', 'info', 'warn', 'error'].includes(String(payload.level)))
    return false
  if (typeof payload.event !== 'string' || !/^[a-z0-9_.-]{1,120}$/.test(payload.event))
    return false
  if (typeof payload.msg !== 'string' || payload.msg.length === 0 || payload.msg.length > 2_000)
    return false
  return payload.ctx == null || (typeof payload.ctx === 'object' && !Array.isArray(payload.ctx))
}

function writeRendererLog(payload: RendererLogPayload): void {
  const log = desktopLogger.child({ origin: 'renderer', ...(payload.ctx ?? {}) })
  switch (payload.level) {
    case 'debug':
      log.debug(payload.event, payload.msg)
      break
    case 'warn':
      log.warn(payload.event, payload.msg)
      break
    case 'error':
      log.error(payload.event, payload.msg)
      break
    default:
      log.info(payload.event, payload.msg)
  }
}

function sanitizeFolderName(value: string): string {
  const invalid = new Set(['<', '>', ':', '"', '/', String.fromCharCode(92), '|', '?', '*'])
  return Array.from(value, char => invalid.has(char) || char.charCodeAt(0) < 32 ? '_' : char)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'MB Browser Package'
}

/** 进行中的第三方登录；`auth:oauth-cancel` 用它取消。 */
let activeOAuthLogin: AbortController | null = null

/**
 * 口令登录与第三方登录共用的落盘：同一份设置存储、同一套 runtime 重置与 inbox 启动，
 * 刷新控制器由 runtime 按盘上 token 重建，两种登录方式行为一致。
 */
async function applyLoginSession(session: SessionLoginResult, username: string) {
  const previous = getSettings()
  // 会话过期后保留了运行中实例；换成另一个账号登录时先放弃它们——
  // 不上传（不能用新账号的 token 写旧账号的数据），锁释放不掉就等 TTL 过期。
  const leftover = browserManager.getRunningInstances()
  if (leftover.length > 0 && previous.username && previous.username !== username) {
    desktopLogger.warn(LOG_EVENTS.desktopAbandonPreviousInstances, 'abandoning instances of the previous account', { count: leftover.length })
    await browserManager.stopAllInstances({ skipSync: true }).catch((err) => {
      desktopLogger.warn(LOG_EVENTS.desktopAbandonPreviousInstances, 'failed to abandon previous instances', { err })
    })
  }

  const settings = updateSettings({
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    accessTokenExpiresAt: session.expiresAt,
    username,
    // 切换到不同账号（含此前无用户名的旧设置）时，诊断上传同意不继承给新用户。
    ...(previous.username !== username ? { diagnosticsUpload: false } : {}),
  })
  resetBrowserRuntime()
  await refreshClientConfig()
  startInboxWatcher()
  return buildAuthSession(settings)
}

export function registerIpcHandlers(): void {
  secureHandle('browsers:list', () => withIpcLog('browsers:list', async () => {
    try {
      return await browserManager.listBrowsers()
    }
    catch (err) {
      if (isSessionExpired(err))
        resetBrowserRuntime()
      throw err
    }
  }))

  secureHandle('browsers:create', (_event, name: string) =>
    withIpcLog('browsers:create', () => browserManager.createBrowser(name)))

  secureHandle('browsers:export-package', (_event, payload: {
    browserId: string
    license: ExportBrowserPackageLicenseInput
  }) => wrapIpc('browsers:export-package', async () => {
    const browser = await runtimeHolder.get().api.getBrowser(payload.browserId)
    const picked = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: tMain('packageExport.chooseFolder'),
    })
    if (picked.canceled || !picked.filePaths[0])
      return { canceled: true as const }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const packageRoot = join(
      picked.filePaths[0],
      sanitizeFolderName(`MB Browser - ${browser.name} - ${stamp}`),
    )

    let chromiumVersion: string | null = null
    try {
      chromiumVersion = binaryInfo().version ?? null
    }
    catch {
      chromiumVersion = null
    }

    // 登记后退出流程才能中止它并等清理完成
    const result = await packageExports.run(signal => exportBrowserPackage({
      signal,
      api: runtimeHolder.get().api,
      browserId: payload.browserId,
      browsersDir: resolveBrowsersDir(),
      packageRoot,
      license: payload.license,
      appVersion: app.getVersion(),
      sourceMachineId: resolveMachineId(desktopSettingsStore),
      chromiumVersion,
      getProxyCoreBin: resolveProxyCoreBin,
      assertNotRunning: async () => {
        const running = browserManager.getRunningInstances()
        if (running.some(instance => instance.browserId === payload.browserId))
          throw new Error('Browser is running. Stop it before export.')
      },
    }))

    revealablePaths.add(resolve(packageRoot))
    return {
      canceled: false as const,
      packageRoot,
      manifest: result.manifest,
      license: result.license,
      warnings: result.warnings,
    }
  }, { browserId: payload.browserId }))

  secureHandle('browsers:delete', (_event, browserId: string) =>
    wrapIpc('browsers:delete', () => runtimeHolder.get().api.deleteBrowser(browserId), { browserId }))

  secureHandle('browsers:clone', async (_event, payload: {
    sourceId: string
    name?: string
    targetPlatform?: 'darwin' | 'win32' | 'linux'
  }): Promise<IpcResult<Browser>> => wrapIpc('browsers:clone', () => {
    const { api } = runtimeHolder.get()
    const targetPlatform = payload.targetPlatform ?? resolveNodePlatform(process.platform)
    return api.cloneUserBrowser(payload.sourceId, {
      name: payload.name,
      targetPlatform,
    })
  }, { browserId: payload.sourceId }))

  // ADR-018：归属 / 分享 / 留言（Desktop 只使用当前用户可用的能力；服务端仍强制）。
  secureHandle('browsers:transfer', async (_event, payload: { browserId: string, username: string }) => {
    return wrapIpc('browsers:transfer', () => runtimeHolder.get().api.transferBrowser(payload.browserId, {
      username: payload.username,
    }), { browserId: payload.browserId })
  })

  secureHandle('browsers:shares', async (_event, browserId: string) => {
    return wrapIpc('browsers:shares', () => runtimeHolder.get().api.listBrowserShares(browserId), { browserId })
  })

  secureHandle('browsers:share', async (_event, payload: { browserId: string, username: string }) => {
    return wrapIpc('browsers:share', () => runtimeHolder.get().api.shareBrowser(payload.browserId, {
      username: payload.username,
    }), { browserId: payload.browserId })
  })

  secureHandle('browsers:unshare', async (_event, payload: { browserId: string, userId: string }) => {
    return wrapIpc('browsers:unshare', () => runtimeHolder.get().api.unshareBrowser(payload.browserId, payload.userId), { browserId: payload.browserId })
  })

  secureHandle('browsers:message-admin', async (_event, payload: {
    browserId: string
    input: import('@mb-browser/shared').AdminMessageInput
  }) => {
    return wrapIpc('browsers:message-admin', () => runtimeHolder.get().api.messageAdmin(payload.browserId, payload.input), { browserId: payload.browserId })
  })

  // ADR-020：Browser 扩展（列表/上传/删除；上传字节经 staging + commit）
  secureHandle('browsers:extensions-list', async (_event, browserId: string) => {
    return wrapIpc('browsers:extensions-list', () => runtimeHolder.get().api.listBrowserExtensions(browserId), { browserId })
  })

  secureHandle('browsers:extensions-upload', async (_event, payload: { browserId: string, bytes: ArrayBuffer }) => {
    return wrapIpc('browsers:extensions-upload', () => uploadBrowserExtensionPackage({
      api: runtimeHolder.get().api,
      browserId: payload.browserId,
      bytes: new Uint8Array(payload.bytes),
    }), { browserId: payload.browserId })
  })

  secureHandle('browsers:extensions-delete', async (_event, payload: { browserId: string, extensionId: string }) => {
    return wrapIpc('browsers:extensions-delete', () => runtimeHolder.get().api.deleteBrowserExtension(payload.browserId, payload.extensionId), { browserId: payload.browserId })
  })

  // ADR-021：代理档案列表（脱敏；绑定选择用）
  secureHandle('browsers:proxy-profiles-list', () => {
    return wrapIpc('browsers:proxy-profiles-list', () => runtimeHolder.get().api.listProxyProfiles())
  })

  // ADR-021 修订：用户自己的私有档案。权限由服务端判（本人或 Admin），这里只透传；
  // 详情含明文凭据，只给编辑对话框用，不进日志
  secureHandle('proxy-profiles:get', (_event, id: string) => {
    return wrapIpc('proxy-profiles:get', () => runtimeHolder.get().api.getProxyProfile(id))
  })

  secureHandle('proxy-profiles:create', (_event, input: ProxyProfileInput) => {
    return wrapIpc('proxy-profiles:create', () => runtimeHolder.get().api.createProxyProfile(input))
  })

  secureHandle('proxy-profiles:update', (_event, payload: { id: string, input: ProxyProfileUpdateInput }) => {
    return wrapIpc('proxy-profiles:update', () => runtimeHolder.get().api.updateProxyProfile(payload.id, payload.input))
  })

  secureHandle('proxy-profiles:delete', (_event, id: string) => {
    return wrapIpc('proxy-profiles:delete', () => runtimeHolder.get().api.deleteProxyProfile(id))
  })

  // ADR-021 修订：测试已绑定的代理档案。凭据走启动同款接口（服务端照常写取凭据审计）；
  // 各阶段失败以结果返回，只有取不到档案才走 IPC 错误
  secureHandle('browsers:proxy-test', (_event, browserId: string) => {
    return wrapIpc('browsers:proxy-test', () => testBrowserProxyProfile({
      api: runtimeHolder.get().api,
      browserId,
      getProxyCoreBin: resolveProxyCoreBin,
      browsersRoot: resolveBrowsersDir(),
    }), { browserId })
  })

  secureHandle('inbox:list', (_event, limit?: number) =>
    withIpcLog('inbox:list', () => runtimeHolder.get().api.getMyInbox(limit)))

  secureHandle('inbox:unread-count', () =>
    withIpcLog('inbox:unread-count', () => runtimeHolder.get().api.getMyInboxUnreadCount()))

  secureHandle('inbox:read-all', () =>
    withIpcLog('inbox:read-all', () => runtimeHolder.get().api.markMyInboxRead()))

  secureHandle('browsers:launch', async (_event, browserId: string, options?: {
    skipUploadOnStop?: boolean
    conflictPolicy?: 'abort' | 'use_cloud' | 'use_local'
  }): Promise<IpcResult<RunningInstance>> => wrapIpc(
    'browsers:launch',
    () => browserManager.launchBrowser(browserId, undefined, options),
    { browserId },
  ))

  secureHandle('browsers:precheck', (_event, browserId: string) =>
    withIpcLog('browsers:precheck', () => browserManager.precheckSession(browserId), { browserId }))

  secureHandle('browsers:force-upload', async (_event, browserId: string): Promise<IpcResult<BrowserSyncVersion>> => {
    return wrapIpc('browsers:force-upload', () => browserManager.forceUploadBrowser(browserId), { browserId })
  })

  secureHandle('browsers:force-upload-hint', (_event, browserId: string) =>
    withIpcLog('browsers:force-upload-hint', () => browserManager.getForceUploadHint(browserId), { browserId }))

  secureHandle('browsers:stop', async (_event, instanceId: string, options?: { skipSync?: boolean }): Promise<IpcResult<void>> => {
    return wrapIpc('browsers:stop', () => browserManager.stopInstance(instanceId, { ...options, source: 'ipc' }), { instanceId })
  })

  // 冲突三选 / 分叉启动
  secureHandle('browsers:resolve-sync-conflict', async (_event, payload: {
    browserId: string
    choice: 'cloud' | 'local' | 'fork'
    forkName?: string
  }): Promise<IpcResult<Browser | null>> => wrapIpc('browsers:resolve-sync-conflict', () => browserManager.resolveSyncConflict(
    payload.browserId,
    payload.choice,
    { forkName: payload.forkName },
  ), { browserId: payload.browserId }))

  secureHandle('browsers:fork-launch', async (_event, payload: {
    browserId: string
    name?: string
  }): Promise<IpcResult<Browser>> => wrapIpc('browsers:fork-launch', async () => {
    const browser = await browserManager.forkLocalBrowser(payload.browserId, { name: payload.name })
    await browserManager.launchBrowser(browser.id)
    return browser
  }, { browserId: payload.browserId }))

  secureHandle('instances:running', () =>
    withIpcLog('instances:running', () => browserManager.getRunningInstances()))

  secureHandle('browsers:sync-status', (_event, browserId: string) =>
    withIpcLog('browsers:sync-status', () => {
      const { api } = runtimeHolder.get()
      return api.getSyncStatus(browserId)
    }, { browserId }))

  secureHandle('browsers:lock-status', (_event, browserId: string) =>
    withIpcLog('browsers:lock-status', () => {
      const { api } = runtimeHolder.get()
      return api.getLockStatus(browserId)
    }, { browserId }))

  secureHandle('takeover:request', async (_event, browserId: string): Promise<IpcResult<TakeoverRequest>> => {
    return wrapIpc('takeover:request', () => browserManager.requestTakeover(browserId), { browserId })
  })

  secureHandle('takeover:latest', async (_event, browserId: string): Promise<IpcResult<TakeoverLatestResult>> => {
    return wrapIpc('takeover:latest', () => browserManager.getLatestTakeover(browserId), { browserId })
  })

  secureHandle('takeover:decide', async (_event, payload: {
    instanceId: string
    requestId: string
    decision: 'approved' | 'declined'
  }): Promise<IpcResult<void>> => {
    return wrapIpc('takeover:decide', () => browserManager.decideTakeover(payload.instanceId, payload.requestId, payload.decision), { instanceId: payload.instanceId })
  })

  secureHandle('takeover:force', async (_event, payload: {
    browserId: string
    requestId: string
  }): Promise<IpcResult<TakeoverRequest>> => {
    return wrapIpc('takeover:force', () => browserManager.forceTakeover(payload.browserId, payload.requestId), { browserId: payload.browserId })
  })

  secureHandle('takeover:notify-result', (_event, payload: {
    outcome: 'approved' | 'declined' | 'expired'
    browserName?: string
  }) => withIpcLog('takeover:notify-result', () => {
    showSystemNotification({
      title: tMain(`takeover.${payload.outcome}Title`),
      body: tMain(`takeover.${payload.outcome}Body`, {
        name: payload.browserName ?? '',
      }),
      onClick: () => showMainWindow(),
    })
  }))

  secureHandle('browsers:browser-config-get', (_event, browserId: string) =>
    withIpcLog('browsers:browser-config-get', () => {
      const { api } = runtimeHolder.get()
      return api.getBrowserConfig(browserId)
    }, { browserId }))

  secureHandle('browsers:browser-config-update', (_event, payload: {
    browserId: string
    input: UpdateBrowserConfigInput
  }) => withIpcLog('browsers:browser-config-update', () => {
    const { api } = runtimeHolder.get()
    return api.updateBrowserConfig(payload.browserId, {
      ...payload.input,
      client: 'desktop',
    })
  }, { browserId: payload.browserId }))

  secureHandle('browsers:config-audit', (_event, payload: {
    browserId: string
    limit?: number
  }) => withIpcLog('browsers:config-audit', () => {
    const { api } = runtimeHolder.get()
    return api.listBrowserConfigAudit(payload.browserId, payload.limit)
  }, { browserId: payload.browserId }))

  secureHandle('browsers:metadata-get', (_event, browserId: string) =>
    withIpcLog('browsers:metadata-get', () => {
      const { api } = runtimeHolder.get()
      return api.getBrowserMetadata(browserId)
    }, { browserId }))

  secureHandle('browsers:metadata-update', (_event, payload: {
    browserId: string
    input: UpdateBrowserMetadataInput
  }) => withIpcLog('browsers:metadata-update', () => {
    const { api } = runtimeHolder.get()
    if (
      process.env.MB_BROWSER_E2E === '1'
      && process.env.MB_BROWSER_E2E_FAIL_METADATA_ONCE === '1'
      && !e2eMetadataFailureConsumed
    ) {
      e2eMetadataFailureConsumed = true
      throw new Error('E2E simulated metadata save failure')
    }
    return api.updateBrowserMetadata(payload.browserId, {
      ...payload.input,
      client: 'desktop',
    })
  }, { browserId: payload.browserId }))

  secureHandle('browsers:metadata-audit', (_event, payload: {
    browserId: string
    limit?: number
  }) => withIpcLog('browsers:metadata-audit', () => {
    const { api } = runtimeHolder.get()
    return api.listBrowserMetadataAudit(payload.browserId, payload.limit)
  }, { browserId: payload.browserId }))

  secureHandle('browser-tags:list', () =>
    withIpcLog('browser-tags:list', () => runtimeHolder.get().api.listBrowserTags()))

  secureHandle('browser-groups:list', () =>
    withIpcLog('browser-groups:list', () => runtimeHolder.get().api.listBrowserGroups()))

  // renderer 拿不到 accessToken / refreshToken，只看到 loggedIn 与展示字段
  secureHandle('settings:get', () =>
    withIpcLog('settings:get', () => toRendererSettings(getSettings())))

  // renderer 只能改白名单字段（语言、开机启动、诊断上传）
  secureHandle('settings:update', (_event, rawPartial: Record<string, unknown>) =>
    withIpcLog('settings:update', async () => {
      const partial = pickRendererSettingsUpdate(rawPartial)
      if (Object.keys(partial).length === 0)
        return toRendererSettings(getSettings())
      const settings = updateSettings(partial)
      if (partial.launchAtLogin !== undefined)
        applyLaunchAtLogin(settings.launchAtLogin === true)
      // 诊断同意与 locale 来源标记只影响本机元数据，不必重建 runtime 或访问网络。
      const metadataKeys = new Set(['diagnosticsUpload', 'localeSource'])
      const metadataOnly = Object.keys(partial).length > 0
        && Object.keys(partial).every(key => metadataKeys.has(key))
      if (!metadataOnly) {
        resetBrowserRuntime()
        await refreshClientConfig()
      }
      if (partial.locale !== undefined)
        refreshMainLocaleUi()
      return toRendererSettings(settings)
    }))

  secureHandle('settings:test', () =>
    withIpcLog('settings:test', async () => {
      const { api } = runtimeHolder.get()
      const health = await api.getPublicHealth()
      if (health.status === 'unhealthy')
        throw new LocalizedIpcError('api_unhealthy', tMain('settings.apiUnhealthy', { version: health.version }))
      await refreshClientConfig()
      return { ok: true, status: health.status, version: health.version }
    }))

  // 设置面板「本机运行环境状态」：只读检测，复用启动链的内核文件校验
  secureHandle('runtime:status', () =>
    wrapIpc('runtime:status', () => inspectRuntimeEnvironment()))

  secureHandle('clientConfig:get', () =>
    withIpcLog('clientConfig:get', () => getCachedClientConfig()))

  secureHandle('clientConfig:refresh', () =>
    withIpcLog('clientConfig:refresh', () => refreshClientConfig()))

  secureHandle('logs:open-folder', () =>
    withIpcLog('logs:open-folder', () => openAppLogsFolder()))

  // 导出完成后在系统文件管理器中定位产物目录（只读展示，不写文件；走 secureHandle 校验发送方）
  secureHandle('shell:show-item-in-folder', (_event, targetPath: string) =>
    withIpcLog('shell:show-item-in-folder', () => {
      // 只接受本进程导出过、且仍存在的绝对路径：renderer 传来的字符串不能变成任意路径探测/打开的原语
      if (
        typeof targetPath !== 'string'
        || !isAbsolute(targetPath)
        || !revealablePaths.has(resolve(targetPath))
        || !existsSync(targetPath)
      ) {
        throw new Error('Invalid path')
      }
      shell.showItemInFolder(targetPath)
    }))

  secureHandle('logs:export-support-pack', () =>
    withIpcLog('logs:export-support-pack', () => exportSupportPack()))

  // renderer 只上报显式错误；主进程负责限流、脱敏与落文件。
  secureHandle('logs:renderer', (_event, payload: Partial<RendererLogPayload>) => {
    if (!acceptRendererLog() || !isValidRendererLog(payload))
      return
    writeRendererLog(payload)
  })

  secureHandle('auth:session', () =>
    withIpcLog('auth:session', () => buildAuthSession(getSettings())))

  // 当前用户资料（试用到期等）；renderer 登录 / 启动后尽力拉取，失败不影响登录态
  secureHandle('auth:me', () =>
    wrapIpc('auth:me', () => runtimeHolder.get().api.getMe()))

  secureHandle('auth:login', (_event, payload: {
    username?: string
    password?: string
  }) => wrapIpc('auth:login', async () => {
    const username = payload.username?.trim()
    const password = payload.password
    if (!username || !password)
      throw new LocalizedIpcError('credentials_required', tMain('auth.credentialsRequired'))

    const apiBaseUrl = getSettings().apiBaseUrl
    const machineId = resolveMachineId(desktopSettingsStore)
    const session = await loginWithClientAudience(apiBaseUrl, username, password, machineId)
    return applyLoginSession(session, username)
  }))

  secureHandle('auth:oauth-providers', () =>
    wrapIpc('auth:oauth-providers', () => fetchOAuthProviders(getSettings().apiBaseUrl)))

  // ADR-023：系统浏览器 + 127.0.0.1 回环回调；同一时间只跑一个流程
  secureHandle('auth:oauth-login', (_event, payload?: { provider?: string }) =>
    wrapIpc('auth:oauth-login', async () => {
      const provider = payload?.provider ?? 'github'
      if (!isOAuthProvider(provider))
        throw new OAuthLoginError(`Unknown provider: ${String(provider)}`, 'oauth_disabled')
      if (activeOAuthLogin)
        throw new OAuthLoginError('Another sign-in is already in progress', 'oauth_in_progress')
      const controller = new AbortController()
      activeOAuthLogin = controller
      const apiBaseUrl = getSettings().apiBaseUrl
      try {
        const session = await startOAuthLogin({
          apiBaseUrl,
          provider,
          machineId: resolveMachineId(desktopSettingsStore),
          signal: controller.signal,
          openExternal: async (url) => {
            if (!isAllowedOAuthStartUrl(url, apiBaseUrl))
              throw new Error('Refusing to open a URL outside the configured API origin')
            await shell.openExternal(url)
          },
        })
        // 登录期间用户改了 API 地址：这枚会话属于旧部署，不落盘
        if (getSettings().apiBaseUrl !== apiBaseUrl)
          throw new OAuthLoginError('API address changed during sign-in', 'cancelled')
        const result = await applyLoginSession(session, session.username)
        showMainWindow()
        return result
      }
      catch (err) {
        // 用户在浏览器里走完流程（成功之外的结局也算）时把窗口拉回前台；主动取消不打扰
        if (!(err instanceof OAuthLoginError && err.code === 'cancelled'))
          showMainWindow()
        throw err
      }
      finally {
        if (activeOAuthLogin === controller)
          activeOAuthLogin = null
      }
    }))

  secureHandle('auth:oauth-cancel', () =>
    withIpcLog('auth:oauth-cancel', () => {
      activeOAuthLogin?.abort()
      return { ok: true }
    }))

  secureHandle('auth:logout', (_event, options?: { stopInstances?: boolean, skipSync?: boolean, sessionExpired?: boolean }) =>
    wrapIpc('auth:logout', async () => {
      // 会话过期路径——不清运行中实例的上下文（窗口仍开着，用户重新登录同一账号后继续心跳/续锁/上传）
      if (!options?.sessionExpired) {
        if (browserManager.getRunningInstances().length > 0) {
          if (!options?.stopInstances)
            throw new LocalizedIpcError('instances_running', tMain('auth.instancesRunning'))
          // 同步失败时中止登出（实例保留，可重试）；只有用户明确选择 skipSync 才放弃未同步的改动
          const skipSync = options.skipSync === true
          const outcome = await stopInstancesForLogout(browserManager, { skipSync })
          if (outcome.failed.length > 0) {
            desktopLogger.warn(LOG_EVENTS.desktopLogoutSyncFail, 'logout aborted: some instances were not stopped or synced', {
              skipSync,
              failed: outcome.failed.map(item => ({ browserId: item.browserId, instanceId: item.instanceId, reason: item.reason })),
            })
            throw skipSync
              ? new LocalizedIpcError('instances_running', tMain('auth.instancesRunning'))
              : new LocalizedIpcError('logout_sync_failed', tMain('auth.logoutSyncFailed'))
          }
        }
        // 撤销服务端会话；失败（离线等）不阻塞本地清理
        await runtimeHolder.get().api.logout().catch((err) => {
          desktopLogger.warn(LOG_EVENTS.desktopLogoutServerFail, 'server logout failed; clearing local session anyway', { err })
        })
      }
      // 会话过期通知可能来自重新登录之前发出的请求。真正过期时 core 已按 token 归属清掉了盘上的会话；
      // 此时盘上还有 token，说明它属于之后的新登录，不能清。
      if (options?.sessionExpired && getSettings().accessToken)
        return buildAuthSession(getSettings())
      stopInboxWatcher()
      await stopActiveProxyTests()
      const settings = updateSettings({
        accessToken: undefined,
        refreshToken: undefined,
        accessTokenExpiresAt: undefined,
        // 诊断上传同意只对当前登录用户有效，登出后清除，避免下一位用户继承。
        diagnosticsUpload: false,
      })
      resetBrowserRuntime()
      return buildAuthSession(settings)
    }))

  // ADR-025 §7：连接自建服务器
  secureHandle('server:info', () =>
    withIpcLog('server:info', () => desktopSettingsStore.serverInfo()))

  secureHandle('server:probe', (_event, url: unknown) =>
    wrapIpc('server:probe', () => probeServer(typeof url === 'string' ? url : '')))

  secureHandle('server:switch', (_event, url: unknown) =>
    wrapIpc('server:switch', async () => {
      if (url !== null && typeof url !== 'string')
        throw new LocalizedIpcError('server_invalid', tMain('server.invalid'))
      // 运行中的实例持有当前服务器的锁与令牌，必须先停止
      if (browserManager.getRunningInstances().length > 0)
        throw new LocalizedIpcError('instances_running', tMain('server.instancesRunning'))
      // 主进程自己再校验一次：renderer 的检查结果不作数
      const target = url === null ? null : (await probeServer(url)).url
      const previous = desktopSettingsStore.serverInfo()
      activeOAuthLogin?.abort()
      // 尽力撤销旧服务器上的会话；离线等失败不阻塞切换
      if (getSettings().refreshToken) {
        await runtimeHolder.get().api.logout().catch((err) => {
          desktopLogger.warn(LOG_EVENTS.desktopLogoutServerFail, 'server logout before switching failed', { err })
        })
      }
      stopInboxWatcher()
      await stopActiveProxyTests()
      const settings = desktopSettingsStore.switchServer(target)
      resetBrowserRuntime()
      clearClientConfigCache()
      clearClientUpgradeRequired()
      const server = desktopSettingsStore.serverInfo()
      desktopLogger.info(LOG_EVENTS.desktopServerSwitched, 'switched server', { from: previous.current, to: server.current, custom: server.custom })
      return { session: buildAuthSession(settings), server }
    }))

  secureHandle('preferences:get', () =>
    withIpcLog('preferences:get', () => runtimeHolder.get().api.getUserPreferences()))

  secureHandle('preferences:patch', (_event, patch: import('@mb-browser/shared').UserPreferences) =>
    withIpcLog('preferences:patch', () => runtimeHolder.get().api.patchUserPreferences(patch)))
}
