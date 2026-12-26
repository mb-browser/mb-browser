export type AppLocale = 'zh' | 'en'

/** 把用户偏好或 BCP 47 标签归一化为受支持的 app locale。 */
export function resolveLocale(pref?: string | null, fallback: AppLocale = 'zh'): AppLocale {
  const normalized = pref?.trim().toLowerCase()
  if (normalized === 'zh' || normalized === 'en')
    return normalized
  if (normalized?.startsWith('zh'))
    return 'zh'
  if (normalized?.startsWith('en'))
    return 'en'
  return fallback
}

/** 从 navigator 风格的语言列表推断 locale（renderer 或 main）。 */
export function resolveLocaleFromLanguages(
  languages: readonly string[] | undefined,
  fallback: AppLocale = 'zh',
): AppLocale {
  for (const lang of languages ?? []) {
    const resolved = resolveLocale(lang)
    if (lang.trim())
      return resolved
  }
  return fallback
}
