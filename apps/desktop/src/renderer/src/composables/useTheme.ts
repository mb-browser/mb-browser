/**
 * 主题（亮/暗）状态与 DOM 同步，对齐 slslog / Vben Admin
 * - 无存储 key 时为自动：跟随 prefers-color-scheme
 * - 有 key 时仅存 light | dark；UI 只提供亮/暗切换
 * - html 增加 .dark、data-theme
 * - 扩散动效与 vue-vben-admin theme-button 一致
 * Desktop 不注入 Element Plus 变量，也不依赖 theme-colors 色阶
 */
import { computed, nextTick, ref, watch } from 'vue'
import { refreshPrimaryColorForTheme } from '../utils/color'

const STORAGE_KEY = 'mb-browser-theme'

export type ThemeMode = 'light' | 'dark' | 'auto'

/**
 * 主题模式存在 localStorage。取值走 window 而不是裸标识符：Node 26 起 globalThis 自带一个
 * localStorage getter（没给 --localstorage-file 时是 undefined），happy-dom 的全局填充不会覆盖它，
 * 裸用会读到运行时的空实现，而不是 DOM 里那份真实存储。
 */
function storage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage
}

/** 无 key 或非法值视为 auto；仅 light/dark 会从存储读取 */
function readStored(): ThemeMode {
  const store = storage()
  if (!store)
    return 'auto'
  const v = store.getItem(STORAGE_KEY)
  if (v === 'dark' || v === 'light')
    return v
  return 'auto'
}

function applyToDom(dark: boolean) {
  if (typeof document === 'undefined')
    return
  const root = document.documentElement
  root.classList.toggle('dark', dark)
  root.dataset.theme = 'default'
  // 主色文字派生值（--primary-text）随亮暗变化，切完 class 立即重算
  refreshPrimaryColorForTheme()
}

const themeMode = ref<ThemeMode>(readStored())
const systemDark = ref(false)
if (typeof window !== 'undefined')
  systemDark.value = window.matchMedia('(prefers-color-scheme: dark)').matches

const isDark = computed(() =>
  themeMode.value === 'auto'
    ? systemDark.value
    : themeMode.value === 'dark',
)

let mediaQuery: MediaQueryList | null = null
let mediaQueryListener: (() => void) | null = null

function setupSystemListener() {
  if (typeof window === 'undefined')
    return
  if (mediaQuery)
    return
  mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
  systemDark.value = mediaQuery.matches
  mediaQueryListener = () => {
    if (mediaQuery)
      systemDark.value = mediaQuery.matches
  }
  mediaQuery.addEventListener('change', mediaQueryListener)
}

function removeSystemListener() {
  if (mediaQuery && mediaQueryListener) {
    mediaQuery.removeEventListener('change', mediaQueryListener)
    mediaQuery = null
    mediaQueryListener = null
  }
}

function sync() {
  applyToDom(isDark.value)
  const store = storage()
  if (!store)
    return
  if (themeMode.value === 'light' || themeMode.value === 'dark')
    store.setItem(STORAGE_KEY, themeMode.value)
  else
    store.removeItem(STORAGE_KEY)
}

sync()
watch(isDark, () => sync())
watch(
  themeMode,
  (mode) => {
    if (mode === 'auto')
      setupSystemListener()
    else
      removeSystemListener()
  },
  { immediate: true },
)

interface ViewTransition {
  finished: Promise<void>
  ready: Promise<void>
  skipTransition: () => void
}
type DocWithViewTransition = Document & {
  startViewTransition: (cb: () => void | Promise<void>) => ViewTransition
}

function hasViewTransition(): boolean {
  return typeof document !== 'undefined' && 'startViewTransition' in document
}

export function useTheme() {
  function setTheme(mode: ThemeMode) {
    themeMode.value = mode
  }

  /** 切换有效主题（亮↔暗），并退出 auto */
  function toggle() {
    themeMode.value = isDark.value ? 'light' : 'dark'
  }

  /**
   * 带扩散动效的亮↔暗切换，与 vue-vben-admin theme-button.vue 一致：
   * - 切到暗色：旧画面从点击处收缩
   * - 切到亮色：新画面从点击处扩散
   * 返回 Promise，在过渡结束（或跳过）后 resolve，便于再写远端偏好。
   */
  function toggleWithTransition(event: MouseEvent | null): Promise<void> {
    const preferMotion = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const useTransition = hasViewTransition() && preferMotion

    if (!useTransition || !event) {
      toggle()
      return Promise.resolve()
    }

    const x = event.clientX
    const y = event.clientY
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    )

    const doc = document as DocWithViewTransition
    const transition = doc.startViewTransition(async () => {
      toggle()
      await nextTick()
    })

    return transition.ready
      .then(() => {
        // toggle 之后 isDark 已是目标态（与 vben 一致）
        const goingDark = isDark.value
        const clipPath = [
          `circle(0px at ${x}px ${y}px)`,
          `circle(${endRadius}px at ${x}px ${y}px)`,
        ]
        const anim = document.documentElement.animate(
          {
            clipPath: goingDark ? [...clipPath].reverse() : clipPath,
          },
          {
            duration: 450,
            easing: 'ease-in',
            pseudoElement: goingDark
              ? '::view-transition-old(root)'
              : '::view-transition-new(root)',
          },
        )
        return new Promise<void>((resolve) => {
          anim.onfinish = () => {
            transition.skipTransition()
            resolve()
          }
          anim.oncancel = () => resolve()
        })
      })
      .catch(() => {
        // View Transition 被中断时仍保证主题已切换
      })
  }

  return {
    isDark,
    themeMode,
    setTheme,
    toggle,
    toggleWithTransition,
  }
}
