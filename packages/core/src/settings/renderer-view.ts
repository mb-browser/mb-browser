import type { AppSettings } from './types.js'

/**
 * renderer 看到的设置。不含 accessToken / refreshToken / 过期时间——
 * renderer 只需要「是否已登录」与展示信息；令牌只在主进程使用。
 */
export type RendererSettings = Omit<AppSettings, 'accessToken' | 'refreshToken' | 'accessTokenExpiresAt'> & {
  loggedIn: boolean
}

export function toRendererSettings(settings: AppSettings): RendererSettings {
  const { accessToken: _a, refreshToken, accessTokenExpiresAt: _e, ...rest } = settings
  return { ...rest, loggedIn: Boolean(refreshToken) }
}

/** renderer 可修改的设置字段（白名单）；其余（令牌、apiBaseUrl、machineId）只能由主进程流程写入。 */
export type RendererSettingsUpdate = Partial<Pick<AppSettings, 'locale' | 'localeSource' | 'launchAtLogin' | 'diagnosticsUpload'>>

export function pickRendererSettingsUpdate(partial: Record<string, unknown>): RendererSettingsUpdate {
  const out: RendererSettingsUpdate = {}
  if (!partial || typeof partial !== 'object')
    return out
  if (partial.locale === 'zh' || partial.locale === 'en')
    out.locale = partial.locale
  if (partial.localeSource === 'user' || partial.localeSource === 'system')
    out.localeSource = partial.localeSource
  if (typeof partial.launchAtLogin === 'boolean')
    out.launchAtLogin = partial.launchAtLogin
  if (typeof partial.diagnosticsUpload === 'boolean')
    out.diagnosticsUpload = partial.diagnosticsUpload
  return out
}
