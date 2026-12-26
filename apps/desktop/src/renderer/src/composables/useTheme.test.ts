// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const STORAGE_KEY = 'mb-browser-theme'

interface MediaStub {
  setSystemDark: (dark: boolean) => void
}

/** 每个用例重新装一份 matchMedia 桩，并清空存储与 <html> 残留 */
function installMatchMedia(initialDark: boolean): MediaStub {
  const listeners = new Set<(event: { matches: boolean }) => void>()
  const mql = {
    matches: initialDark,
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_type: string, cb: (event: { matches: boolean }) => void) => {
      listeners.add(cb)
    },
    removeEventListener: (_type: string, cb: (event: { matches: boolean }) => void) => {
      listeners.delete(cb)
    },
  }
  const empty = { matches: false, media: '', addEventListener: () => {}, removeEventListener: () => {} }
  window.matchMedia = vi.fn((query: string) => (query.includes('prefers-color-scheme: dark') ? mql : empty) as unknown as MediaQueryList)
  return {
    setSystemDark(dark: boolean) {
      mql.matches = dark
      for (const cb of listeners)
        cb({ matches: dark })
    },
  }
}

async function loadTheme() {
  vi.resetModules()
  const theme = await import('./useTheme')
  const color = await import('../utils/color')
  return { ...theme.useTheme(), ...color }
}

const isHtmlDark = () => document.documentElement.classList.contains('dark')

/** Vue watch 默认 pre-flush，等两拍让 DOM 同步落盘 */
async function flush(): Promise<void> {
  await nextTick()
  await nextTick()
}

let media: MediaStub

/**
 * 环境无关的存储替身：Node 26 自带一个 localStorage getter（没给 --localstorage-file 时是
 * undefined），在 macOS + happy-dom 下 window.localStorage 与 globalThis.localStorage 都不可用，
 * 所以这里自己装一份，测试不再依赖运行环境提供的实现。
 */
class MemoryStorage {
  private map = new Map<string, string>()

  get length(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
}

function installStorage(): void {
  const store = new MemoryStorage()
  Object.defineProperty(window, 'localStorage', { value: store, configurable: true, writable: true })
}

beforeEach(() => {
  installStorage()
  window.localStorage.clear()
  media = installMatchMedia(false)
  document.documentElement.className = ''
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute('data-theme')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useTheme', () => {
  it('无存储时按 auto 跟随系统暗色，并给 <html> 打 .dark 与 data-theme', async () => {
    media = installMatchMedia(true)
    const { isDark, themeMode } = await loadTheme()
    expect(themeMode.value).toBe('auto')
    expect(isDark.value).toBe(true)
    expect(isHtmlDark()).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('default')
  })

  it('auto 模式下系统外观变化会同步到 DOM', async () => {
    const { themeMode } = await loadTheme()
    expect(isHtmlDark()).toBe(false)

    media.setSystemDark(true)
    await flush()
    expect(themeMode.value).toBe('auto')
    expect(isHtmlDark()).toBe(true)
  })

  it('setTheme 写入存储并切换 DOM；toggle 退出 auto', async () => {
    const { setTheme, toggle, themeMode, isDark } = await loadTheme()

    setTheme('dark')
    await flush()
    expect(themeMode.value).toBe('dark')
    expect(isHtmlDark()).toBe(true)
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('dark')

    toggle()
    await flush()
    expect(themeMode.value).toBe('light')
    expect(isDark.value).toBe(false)
    expect(isHtmlDark()).toBe(false)
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('light')
  })

  it('已存储 light 时忽略系统暗色；存储非法值视为 auto', async () => {
    media = installMatchMedia(true)
    window.localStorage.setItem(STORAGE_KEY, 'light')
    const first = await loadTheme()
    expect(first.themeMode.value).toBe('light')
    expect(first.isDark.value).toBe(false)
    expect(isHtmlDark()).toBe(false)

    window.localStorage.setItem(STORAGE_KEY, 'purple')
    media = installMatchMedia(true)
    const second = await loadTheme()
    expect(second.themeMode.value).toBe('auto')
    expect(second.isDark.value).toBe(true)
  })

  it('toggleWithTransition 在没有 View Transition 时直接切换并 resolve', async () => {
    const { toggleWithTransition, isDark } = await loadTheme()
    await expect(toggleWithTransition(null)).resolves.toBeUndefined()
    await flush()
    expect(isDark.value).toBe(true)
    expect(isHtmlDark()).toBe(true)
  })

  it('切换主题后重算主色派生变量（--primary-text / --primary-solid 随亮暗变化）', async () => {
    const { applyPrimaryColor, setTheme } = await loadTheme()
    const style = document.documentElement.style

    applyPrimaryColor('#0077E6')
    expect(style.getPropertyValue('--primary')).toBe('209 100% 45%')
    const lightText = style.getPropertyValue('--primary-text')
    const lightSolid = style.getPropertyValue('--primary-solid')
    const lightForeground = style.getPropertyValue('--primary-solid-foreground')
    expect(lightText).toBeTruthy()

    setTheme('dark')
    await flush()
    const darkText = style.getPropertyValue('--primary-text')
    const darkSolid = style.getPropertyValue('--primary-solid')
    const darkForeground = style.getPropertyValue('--primary-solid-foreground')
    expect(darkText).not.toBe(lightText)
    expect(darkSolid).not.toBe(lightSolid)
    // 亮色实心按钮配白字，暗色统一深色字
    expect(lightForeground).toBe('0 0% 100%')
    expect(darkForeground).toBe('0 0% 8%')
  })
})