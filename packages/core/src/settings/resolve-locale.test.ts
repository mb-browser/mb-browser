import { describe, expect, it } from 'vitest'
import { resolveLocale, resolveLocaleFromLanguages } from './resolve-locale.js'

describe('resolveLocale', () => {
  it('maps explicit zh/en', () => {
    expect(resolveLocale('zh')).toBe('zh')
    expect(resolveLocale('en')).toBe('en')
  })

  it('maps BCP 47 tags', () => {
    expect(resolveLocale('zh-CN')).toBe('zh')
    expect(resolveLocale('en-US')).toBe('en')
  })

  it('uses fallback when unknown', () => {
    expect(resolveLocale(undefined, 'en')).toBe('en')
    expect(resolveLocale('fr-FR', 'zh')).toBe('zh')
  })
})

describe('resolveLocaleFromLanguages', () => {
  it('prefers first recognized language', () => {
    expect(resolveLocaleFromLanguages(['en-US', 'zh-CN'], 'zh')).toBe('en')
    expect(resolveLocaleFromLanguages(['zh-CN'], 'en')).toBe('zh')
  })

  it('falls back when empty', () => {
    expect(resolveLocaleFromLanguages([], 'en')).toBe('en')
  })
})
