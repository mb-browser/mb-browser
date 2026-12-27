import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { OAuthProvider, OAuthProvidersResponse } from '@mb-browser/shared'
import type { DesktopServerInfo, IpcErrorInfo, ServerProbeResult } from '../../../preload/index'
import { getDesktopI18n } from '../plugins/i18n'
import { useBrowserStore } from './browser'

export interface AuthSession {
  loggedIn: boolean
  apiBaseUrl: string
  username?: string
  expiresAt?: number
}

/** 结构化登录错误：保留 code/status，供本地化映射使用。 */
export class AuthIpcError extends Error {
  constructor(readonly info: IpcErrorInfo) {
    super(info.message)
    this.name = 'AuthIpcError'
  }
}

function translate(key: string, params?: Record<string, unknown>): string {
  const i18n = getDesktopI18n()
  return i18n
    ? String(i18n.global.t(key, params ?? {}))
    : key
}

/** 只按稳定错误码/HTTP 状态分类，不依赖英文文案。 */
function isSessionExpiredError(err: unknown): boolean {
  if (err instanceof AuthIpcError)
    return err.info.code === 'session_expired' || err.info.status === 401
  // 其他 store 的 IpcCallError 也携带同一个 info 结构。
  const info = (err as { info?: Partial<IpcErrorInfo> } | null)?.info
  if (info && (info.code === 'session_expired' || info.status === 401))
    return true
  const message = err instanceof Error ? err.message : String(err)
  // SessionExpiredError 类名是跨进程保留的稳定标识；API 401 前缀来自 ApiHttpError。
  return /sessionexpirederror/i.test(message) || /\bAPI 401:/.test(message)
}

function sessionExpiredMessage(): string {
  return translate('auth.sessionExpired')
}

/** 登录失败 → 用户可行动的本地化文案；原始 message 仅作为兜底详情。 */
function loginErrorMessage(info: IpcErrorInfo): string {
  if (info.code === 'api_unavailable')
    return translate('auth.apiUnavailable')
  if (info.code === 'credentials_required')
    return translate('auth.credentialsRequired')
  if (info.code === 'invalid_credentials')
    return translate('auth.invalidCredentials')
  if (info.code === 'account_disabled')
    return translate('auth.accountDisabled')
  if (info.code === 'account_pending')
    return translate('auth.accountPending')
  if (info.code === 'client_upgrade_required')
    return translate('auth.clientUpgradeRequired')
  if (info.code === 'trial_expired')
    return translate('auth.trialExpired')
  if (info.code === 'trial_closed')
    return translate('auth.trialClosed')
  if (info.code === 'timeout')
    return translate('auth.oauthTimeout')
  if (info.code === 'oauth_in_progress')
    return translate('auth.oauthInProgress')
  if (info.code === 'oauth_access_denied')
    return translate('auth.oauthAccessDenied')
  if (info.code === 'oauth_account_too_new')
    return translate('auth.oauthAccountTooNew')
  if (info.code === 'oauth_disabled')
    return translate('auth.oauthDisabled')
  if (info.code === 'oauth_open_failed' || info.code === 'oauth_listener_failed')
    return translate('auth.oauthLocalFailed')
  // 其余 oauth_*（state 不符、登录码失效、提供方通信失败等）都只能重来一次
  if (info.code.startsWith('oauth_'))
    return translate('auth.oauthFailed')
  if (info.code === 'admin_only')
    return translate('auth.adminOnly')
  if (info.code === 'account_locked')
    return translate('auth.accountLocked')
  if (info.code === 'rate_limited' || info.status === 429)
    return translate('auth.tooManyAttempts')
  if (info.status === 401)
    return translate('auth.invalidCredentials')
  if (info.status === 403)
    return translate('auth.accountDisabled')
  if (info.status != null && info.status >= 500)
    return translate('auth.serverError')
  return translate('auth.loginFailed', { message: info.message })
}

export const useAuthStore = defineStore('auth', () => {
  const hydrated = ref(false)
  const loggedIn = ref(false)
  const apiBaseUrl = ref('http://127.0.0.1:8787')
  const username = ref<string | undefined>()
  const expiresAt = ref<number | undefined>()
  /** 试用账号到期时间（ISO）；null = 正式账号或资料未取到。 */
  const trialExpiresAt = ref<string | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  /** 非错误的提示（如第三方首次登录已提交试用申请）。 */
  const notice = ref<string | null>(null)
  const oauthProviders = ref<OAuthProvidersResponse['providers']>([])
  /** 正在等待系统浏览器里的第三方授权。 */
  const oauthPending = ref(false)
  /** ADR-025 §7：当前连接的服务器。 */
  const server = ref<DesktopServerInfo | null>(null)

  const displayName = computed(() => username.value ?? translate('auth.signedIn'))

  function normalizeIpcError(message: string): string {
    const match = message.match(/^Error invoking remote method '[^']+': Error: (.+)$/)
    return match?.[1] ?? message
  }

  async function hydrate() {
    if (!window.mbBrowser)
      return
    const session = await window.mbBrowser.getAuthSession()
    applySession(session)
    hydrated.value = true
  }

  function applySession(session: AuthSession) {
    loggedIn.value = session.loggedIn
    apiBaseUrl.value = session.apiBaseUrl
    username.value = session.username
    expiresAt.value = session.expiresAt
    // 登出后列表刷新被停用，重新登录（或启动时已登录）才恢复
    if (session.loggedIn) {
      useBrowserStore().beginSession()
      void loadCurrentUser()
    }
    else {
      trialExpiresAt.value = null
    }
  }

  /** 尽力拉取当前用户资料（试用到期）；任何失败都只当作没有资料，不影响登录。 */
  async function loadCurrentUser() {
    if (!window.mbBrowser?.getCurrentUser)
      return
    try {
      const result = await window.mbBrowser.getCurrentUser()
      // 请求期间已登出：丢弃结果
      if (result.ok && loggedIn.value)
        trialExpiresAt.value = result.data.trialExpiresAt ?? null
    }
    catch {
      // 忽略：菜单里不显示试用行即可
    }
  }

  async function login(form: { username: string, password: string }) {
    if (!window.mbBrowser)
      return
    loading.value = true
    error.value = null
    notice.value = null
    try {
      const result = await window.mbBrowser.login({
        username: form.username.trim(),
        password: form.password,
      })
      if (!result.ok) {
        error.value = loginErrorMessage(result.error)
        throw new AuthIpcError(result.error)
      }
      applySession(result.data)
    }
    catch (e) {
      if (!(e instanceof AuthIpcError))
        error.value = translate('auth.loginFailed', { message: normalizeIpcError(e instanceof Error ? e.message : String(e)) })
      throw e
    }
    finally {
      loading.value = false
    }
  }

  /** 拉取已启用的第三方登录；失败（API 不可达、旧部署）时按未启用处理，只隐藏按钮。 */
  async function loadOAuthProviders() {
    if (!window.mbBrowser)
      return
    try {
      const result = await window.mbBrowser.getOAuthProviders()
      oauthProviders.value = result.ok ? result.data.providers : []
    }
    catch {
      oauthProviders.value = []
    }
  }

  /**
   * 第三方登录：主进程打开系统浏览器并等待回调。成功后与口令登录同样 applySession。
   * 用户取消不算错误；account_pending 以提示（notice）展示，不是失败。
   */
  async function loginWithOAuth(provider: OAuthProvider) {
    if (!window.mbBrowser || oauthPending.value)
      return
    oauthPending.value = true
    error.value = null
    notice.value = null
    try {
      const result = await window.mbBrowser.loginWithOAuth({ provider })
      if (!result.ok) {
        if (result.error.code === 'cancelled')
          throw new AuthIpcError(result.error)
        if (result.error.code === 'account_pending')
          notice.value = translate('auth.accountPending')
        else
          error.value = loginErrorMessage(result.error)
        throw new AuthIpcError(result.error)
      }
      applySession(result.data)
    }
    catch (e) {
      if (!(e instanceof AuthIpcError))
        error.value = translate('auth.loginFailed', { message: normalizeIpcError(e instanceof Error ? e.message : String(e)) })
      throw e
    }
    finally {
      oauthPending.value = false
    }
  }

  async function cancelOAuthLogin() {
    if (!window.mbBrowser)
      return
    await window.mbBrowser.cancelOAuthLogin()
  }

  /**
   * 登出。有运行中 Browser 时主进程拒绝并返回 'instances_running'，
   * 由调用方确认后以 `stopInstances: true` 重试（先停止并同步全部 Browser）。
   * 停止过程中同步失败 → 'sync_failed'（登出已中止，实例保留）；
   * 由用户选择重试，或以 `skipSync: true` 放弃未同步的改动后登出。
   */
  async function logout(options?: { stopInstances?: boolean, skipSync?: boolean }): Promise<'ok' | 'instances_running' | 'sync_failed'> {
    if (!window.mbBrowser)
      return 'ok'
    const browserStore = useBrowserStore()
    // 登出期间列表刷新拿到的 401 不是「会话已过期」
    browserStore.beginLogout()
    let completed = false
    try {
      const result = await window.mbBrowser.logout({ stopInstances: options?.stopInstances, skipSync: options?.skipSync })
      if (!result.ok) {
        if (result.error.code === 'instances_running')
          return 'instances_running'
        if (result.error.code === 'logout_sync_failed')
          return 'sync_failed'
        throw new AuthIpcError(result.error)
      }
      applySession(result.data)
      browserStore.resetOnLogout()
      completed = true
      error.value = null
      return 'ok'
    }
    finally {
      if (!completed)
        browserStore.cancelLogout()
    }
  }

  /**
   * 会话失效 / access token 401：清本地会话并带提示回登录页。
   * @returns true 表示已处理为会话失效
   */
  async function handleSessionExpired(err?: unknown): Promise<boolean> {
    if (err != null && !isSessionExpiredError(err))
      return false

    // 只清本地会话，不停运行中的 Browser（重新登录同一账号后继续）
    const result = window.mbBrowser ? await window.mbBrowser.logout({ sessionExpired: true }) : null
    if (result?.ok)
      applySession(result.data)
    else
      loggedIn.value = false
    // 主进程发现盘上已有新会话（过期通知来自重新登录前的请求）时保留它，不复位也不提示
    if (result?.ok && loggedIn.value)
      return true
    useBrowserStore().resetOnLogout()

    error.value = sessionExpiredMessage()
    return true
  }

  async function loadServerInfo(): Promise<DesktopServerInfo | null> {
    if (!window.mbBrowser)
      return null
    server.value = await window.mbBrowser.getServerInfo()
    return server.value
  }

  /** 校验地址；失败抛 AuthIpcError（code: server_*）。 */
  async function probeServer(url: string): Promise<ServerProbeResult> {
    const result = await window.mbBrowser.probeServer(url)
    if (!result.ok)
      throw new AuthIpcError(result.error)
    return result.data
  }

  /**
   * 切换服务器（null = 恢复默认）。主进程清空会话后这里同步回到未登录状态；
   * 调用方负责跳转登录页。失败抛 AuthIpcError（instances_running / server_*）。
   */
  async function switchServer(url: string | null): Promise<DesktopServerInfo> {
    const browserStore = useBrowserStore()
    browserStore.beginLogout()
    let completed = false
    try {
      const result = await window.mbBrowser.switchServer(url)
      if (!result.ok)
        throw new AuthIpcError(result.error)
      applySession(result.data.session)
      browserStore.resetOnLogout()
      server.value = result.data.server
      oauthProviders.value = []
      error.value = null
      notice.value = null
      completed = true
      return result.data.server
    }
    finally {
      if (!completed)
        browserStore.cancelLogout()
    }
  }

  return {
    hydrated,
    loggedIn,
    apiBaseUrl,
    username,
    expiresAt,
    trialExpiresAt,
    loading,
    error,
    notice,
    oauthProviders,
    server,
    loadServerInfo,
    probeServer,
    switchServer,
    oauthPending,
    displayName,
    hydrate,
    loadCurrentUser,
    login,
    loadOAuthProviders,
    loginWithOAuth,
    cancelOAuthLogin,
    logout,
    handleSessionExpired,
    isSessionExpiredError,
  }
})
