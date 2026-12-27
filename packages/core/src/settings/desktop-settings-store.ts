import type { AppSettings, SettingsStore } from './types.js'

/**
 * Desktop 的设置视图（ADR-025 §7）。settings.json 与 CLI 共用，这层包装保证：
 *
 * - `apiBaseUrl` = 用户选择的自建服务器（`serverUrl`），没有则用构建期地址；
 *   既不读也不写文件里 CLI 的 `apiBaseUrl`。
 * - 令牌绑定签发它的服务器（`sessionApiBaseUrl`）：与当前服务器不一致时 get() 不返回令牌，
 *   切换服务器、换用不同构建（dev / prod 共用 settings.json）都不会把令牌发到别处。
 * - `serverUrl` / `sessionApiBaseUrl` 不能经普通 update 写入；切换服务器只走 `switchServer`，
 *   它同时清空会话。
 */
export interface DesktopSettingsStore extends SettingsStore {
  /** 当前服务器、构建期地址，以及是否为用户自选。 */
  serverInfo: () => DesktopServerInfo
  /** 切换到 url（已规范化）；null 或等于构建期地址时恢复默认。总是清空本机会话。 */
  switchServer: (url: string | null) => AppSettings
}

export interface DesktopServerInfo {
  current: string
  builtIn: string
  custom: boolean
}

const SESSION_FIELDS = ['accessToken', 'refreshToken', 'accessTokenExpiresAt'] as const

function stripSession(settings: AppSettings): AppSettings {
  const out = { ...settings }
  for (const key of SESSION_FIELDS)
    delete out[key]
  return out
}

export function createDesktopSettingsStore(
  inner: SettingsStore,
  resolveBuiltIn: () => string,
): DesktopSettingsStore {
  const currentServer = (settings: AppSettings) => settings.serverUrl || resolveBuiltIn()

  const view = (settings: AppSettings): AppSettings => {
    const apiBaseUrl = currentServer(settings)
    // 没有绑定记录的令牌来自只能连构建期地址的旧版本
    const issuer = settings.sessionApiBaseUrl || resolveBuiltIn()
    const base = issuer === apiBaseUrl ? settings : stripSession(settings)
    return { ...base, apiBaseUrl }
  }

  return {
    get: () => view(inner.get()),
    reload: inner.reload ? () => view(inner.reload!()) : undefined,
    update(partial) {
      const { apiBaseUrl: _api, serverUrl: _server, sessionApiBaseUrl: _issuer, ...rest } = partial
      const writes: Partial<AppSettings> = rest
      // 写入新令牌时记下签发方：就是此刻连接的服务器
      if (rest.accessToken || rest.refreshToken)
        writes.sessionApiBaseUrl = currentServer(inner.get())
      return view(Object.keys(writes).length > 0 ? inner.update(writes) : inner.get())
    },
    clearSession: inner.clearSession ? failedRefreshToken => inner.clearSession!(failedRefreshToken) : undefined,
    serverInfo() {
      const builtIn = resolveBuiltIn()
      const current = currentServer(inner.get())
      return { current, builtIn, custom: current !== builtIn }
    },
    switchServer(url) {
      const builtIn = resolveBuiltIn()
      return view(inner.update({
        serverUrl: url && url !== builtIn ? url : undefined,
        accessToken: undefined,
        refreshToken: undefined,
        accessTokenExpiresAt: undefined,
        sessionApiBaseUrl: undefined,
        // 诊断上传同意只对当前登录用户有效，与登出一致
        diagnosticsUpload: false,
      }))
    },
  }
}
