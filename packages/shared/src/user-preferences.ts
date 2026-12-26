import type { AppLocale } from './locale.js'

export type ThemeModePref = 'light' | 'dark' | 'auto'

/** 云端同步的个人 UI 偏好（Desktop / 后续 shell）。 */
export interface UserPreferences {
  themeMode?: ThemeModePref
  /** 强调色，格式 #RRGGBB */
  primaryColor?: string
  locale?: AppLocale
}

/**
 * 默认偏好只覆盖有全局默认值的键。
 * locale 不设默认：未显式选择时由各 shell 跟随系统语言，避免把 zh 强加给英文系统。
 */
export const DEFAULT_USER_PREFERENCES: Pick<Required<UserPreferences>, 'themeMode' | 'primaryColor'> = {
  themeMode: 'auto',
  primaryColor: '#0077E6',
}

/** 补全必填默认值后的偏好；locale 未设置时保持 undefined。 */
export type ResolvedUserPreferences
  = Required<Pick<UserPreferences, 'themeMode' | 'primaryColor'>>
    & Pick<UserPreferences, 'locale'>

const HEX_COLOR_RE = /^#([0-9A-Fa-f]{6})$/
const THEME_MODES = new Set<ThemeModePref>(['light', 'dark', 'auto'])

export function isHexColor(value: string): boolean {
  return HEX_COLOR_RE.test(value)
}

/** 解析 JSON 文本；非法或非对象 → {}。 */
export function parseUserPreferencesJson(raw: string | null | undefined): UserPreferences {
  if (!raw?.trim())
    return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    return sanitizeUserPreferences(parsed as Record<string, unknown>)
  }
  catch {
    return {}
  }
}

/** 只保留已知且值合法的键。 */
export function sanitizeUserPreferences(input: Record<string, unknown>): UserPreferences {
  const out: UserPreferences = {}
  const themeMode = input.themeMode
  if (typeof themeMode === 'string' && THEME_MODES.has(themeMode as ThemeModePref))
    out.themeMode = themeMode as ThemeModePref

  const primaryColor = input.primaryColor
  if (typeof primaryColor === 'string' && isHexColor(primaryColor))
    out.primaryColor = primaryColor.toUpperCase()

  const locale = input.locale
  if (locale === 'zh' || locale === 'en')
    out.locale = locale

  return out
}

/** 浅合并：patch 覆盖 base；只应用 patch 中合法的键。 */
export function mergeUserPreferences(
  base: UserPreferences,
  patch: UserPreferences,
): UserPreferences {
  return {
    ...base,
    ...sanitizeUserPreferences(patch as Record<string, unknown>),
  }
}

export function withPreferenceDefaults(prefs: UserPreferences): ResolvedUserPreferences {
  return {
    themeMode: prefs.themeMode ?? DEFAULT_USER_PREFERENCES.themeMode,
    primaryColor: prefs.primaryColor ?? DEFAULT_USER_PREFERENCES.primaryColor,
    ...(prefs.locale ? { locale: prefs.locale } : {}),
  }
}
