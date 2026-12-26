/**
 * 主色（用户偏好主题色）→ CSS 变量。全部按 WCAG 对比度自动派生，保证亮 / 暗两套主题都达 AA（≥4.5:1）：
 * - `--primary`：品牌原色，只用于装饰性填充（品牌标、头像、状态点、描边、半透明底色）。
 * - `--primary-text`：主色用作文字 / 图标强调时的取值。亮色对「主色 10% 着色底叠在白上」暗化；
 *   暗色对最浅表面（accent）提亮。保持色相与饱和度，只调明度。
 * - `--primary-solid` / `--primary-solid-foreground`：实心主按钮的底色与前景。
 *   亮色取对比更高的前景（白或深色字），都不够时往明度步数更少的方向调；
 *   暗色用提亮后的亮底 + 深色前景（与暗色 --destructive-solid 同一语法）。
 */

interface HslParts {
  h: number
  s: number
  l: number
}

type Rgb = [number, number, number]

/** 文字 / 实心按钮的目标对比度：AA 4.5 留 0.1 余量 */
const MIN_CONTRAST = 4.6
/** 亮色主色文字参照的最不利浅表面：10% 主色着色底（status / chip / 选中态） */
const LIGHT_TINT_ALPHA = 0.1
const LIGHT_MIN_LIGHTNESS = 20
/** 暗色提亮上限：保证高饱和色相不会一路变白 */
const DARK_MAX_LIGHTNESS = 82

const WHITE_HSL = '0 0% 100%'
const INK_HSL = '0 0% 8%'
const WHITE_RGB: Rgb = hslToRgb(0, 0, 100)
const INK_RGB: Rgb = hslToRgb(0, 0, 8)
/** 与 dark.css 的 --accent（222 8% 20%）一致：暗色里浮层 / 悬停行最浅的常规表面 */
const DARK_REFERENCE_RGB: Rgb = hslToRgb(222, 8, 20)

function hexToHsl(hex: string): HslParts | null {
  const m = /^#?([0-9A-Fa-f]{6})$/.exec(hex.trim())
  if (!m)
    return null
  const n = Number.parseInt(m[1], 16)
  const r = ((n >> 16) & 255) / 255
  const g = ((n >> 8) & 255) / 255
  const b = (n & 255) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6
        break
      case g:
        h = ((b - r) / d + 2) / 6
        break
      default:
        h = ((r - g) / d + 4) / 6
    }
  }
  return { h: h * 360, s: s * 100, l: l * 100 }
}

function formatHsl({ h, s, l }: HslParts): string {
  return `${Math.round(h)} ${Math.round(s)}% ${Math.round(l)}%`
}

/** HSL（h 0~360，s/l 0~100）→ 0~255 的 RGB */
function hslToRgb(h: number, s: number, l: number): Rgb {
  const sat = s / 100
  const lig = l / 100
  const k = (n: number) => (n + h / 30) % 12
  const a = sat * Math.min(lig, 1 - lig)
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0) * 255, f(8) * 255, f(4) * 255]
}

function mixRgb(a: Rgb, b: Rgb, alpha: number): Rgb {
  return [a[0] * alpha + b[0] * (1 - alpha), a[1] * alpha + b[1] * (1 - alpha), a[2] * alpha + b[2] * (1 - alpha)]
}

function channelLuminance(v: number): number {
  const c = v / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b)
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function contrastOnFill(parts: HslParts, fg: Rgb): number {
  return contrastRatio(hslToRgb(parts.h, parts.s, parts.l), fg)
}

let currentPrimaryHex: string | null = null

function isDarkThemeActive(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
}

/**
 * 暗色提亮：保持色相 / 饱和度，逐级提高明度直到对暗色参照面达标。
 * - 原明度已达标（如浅粉、纯白）就保持不动，不能被提亮上限反压暗；
 * - requireTint：同时要求对「该色 10% 叠在参照面上」的着色底达标（文字 / 图标用）。
 */
function liftForDark(parts: HslParts, requireTint = false): HslParts {
  const surfaceLum = relativeLuminance(DARK_REFERENCE_RGB)
  const passes = (l: number): boolean => {
    const rgb = hslToRgb(parts.h, parts.s, l)
    const lum = relativeLuminance(rgb)
    if ((lum + 0.05) / (surfaceLum + 0.05) < MIN_CONTRAST)
      return false
    if (!requireTint)
      return true
    const tintLum = relativeLuminance(mixRgb(rgb, DARK_REFERENCE_RGB, LIGHT_TINT_ALPHA))
    return (lum + 0.05) / (tintLum + 0.05) >= MIN_CONTRAST
  }
  const start = Math.round(parts.l)
  if (passes(start))
    return { ...parts, l: start }
  for (let l = start + 1; l <= DARK_MAX_LIGHTNESS; l += 1) {
    if (passes(l))
      return { ...parts, l }
  }
  return { ...parts, l: Math.max(DARK_MAX_LIGHTNESS, start) }
}

/** 亮色暗化：保持色相 / 饱和度，逐级降低明度直到对「10% 着色底」达标 */
function darkenForLight(parts: HslParts): HslParts {
  const tint = mixRgb(hslToRgb(parts.h, parts.s, parts.l), WHITE_RGB, LIGHT_TINT_ALPHA)
  const tintLum = relativeLuminance(tint)
  for (let l = Math.round(parts.l); l >= LIGHT_MIN_LIGHTNESS; l -= 1) {
    const lum = relativeLuminance(hslToRgb(parts.h, parts.s, l))
    if ((tintLum + 0.05) / (lum + 0.05) >= MIN_CONTRAST)
      return { ...parts, l }
  }
  return { ...parts, l: LIGHT_MIN_LIGHTNESS }
}

function deriveTextColor(parts: HslParts, dark: boolean): HslParts {
  return dark ? liftForDark(parts, true) : darkenForLight(parts)
}

interface SolidFill {
  fill: HslParts
  foreground: string
}

function deriveSolidFill(parts: HslParts, dark: boolean): SolidFill {
  // 暗色：亮底 + 深色前景（同暗色 --destructive-solid 的语法）
  if (dark)
    return { fill: liftForDark(parts), foreground: INK_HSL }

  const cWhite = contrastOnFill(parts, WHITE_RGB)
  const cInk = contrastOnFill(parts, INK_RGB)
  if (Math.max(cWhite, cInk) >= MIN_CONTRAST)
    return { fill: parts, foreground: cWhite >= cInk ? WHITE_HSL : INK_HSL }

  // 中间明度（默认蓝即如此）：白字与深色字都不达标 → 往明度步数更少的方向挪
  const search = (dir: 1 | -1, fg: Rgb): number | null => {
    for (let l = Math.round(parts.l) + dir; l >= 0 && l <= 100; l += dir) {
      if (contrastOnFill({ ...parts, l }, fg) >= MIN_CONTRAST)
        return l
    }
    return null
  }
  const darker = search(-1, WHITE_RGB)
  const lighter = search(1, INK_RGB)
  const dDark = darker === null ? Number.POSITIVE_INFINITY : Math.abs(darker - parts.l)
  const dLight = lighter === null ? Number.POSITIVE_INFINITY : Math.abs(lighter - parts.l)
  if (darker !== null && dDark <= dLight)
    return { fill: { ...parts, l: darker }, foreground: WHITE_HSL }
  if (lighter !== null)
    return { fill: { ...parts, l: lighter }, foreground: INK_HSL }
  return { fill: parts, foreground: cWhite >= cInk ? WHITE_HSL : INK_HSL }
}

/** #RRGGBB → `H S% L%`，用于 `--primary` 等 CSS 变量 */
export function hexToHslComponents(hex: string): string | null {
  const parts = hexToHsl(hex)
  return parts ? formatHsl(parts) : null
}

/** 主色全家桶：一次算出四个 CSS 变量，纯函数、不碰 DOM，便于单测 */
export interface PrimaryPalette {
  /** 品牌原色：`H S% L%` */
  primary: string
  /** 用作文字 / 图标强调：`H S% L%` */
  text: string
  /** 实心主按钮底色：`H S% L%` */
  solid: string
  /** 实心主按钮前景：`H S% L%` */
  solidForeground: string
}

export function derivePrimaryColors(hex: string, dark: boolean): PrimaryPalette | null {
  const parts = hexToHsl(hex)
  if (!parts)
    return null
  const solid = deriveSolidFill(parts, dark)
  return {
    primary: formatHsl(parts),
    text: formatHsl(deriveTextColor(parts, dark)),
    solid: formatHsl(solid.fill),
    solidForeground: solid.foreground,
  }
}

export function applyPrimaryColor(hex: string): void {
  if (typeof document === 'undefined')
    return
  const palette = derivePrimaryColors(hex, isDarkThemeActive())
  if (!palette)
    return
  currentPrimaryHex = hex
  const style = document.documentElement.style
  style.setProperty('--primary', palette.primary)
  style.setProperty('--primary-text', palette.text)
  style.setProperty('--primary-solid', palette.solid)
  style.setProperty('--primary-solid-foreground', palette.solidForeground)
}

/** 亮暗切换后重算依赖主题的主色派生值（useTheme 切完 html.dark 后调用） */
export function refreshPrimaryColorForTheme(): void {
  if (currentPrimaryHex)
    applyPrimaryColor(currentPrimaryHex)
}

/* ---------- 标签色（用户可配任意 hex） ---------- */

/** 标签 chip 底色：标签色 10% 透明度（与界面里的 `#RRGGBB1a` 一致） */
const TAG_TINT_ALPHA = 0.1
/** 亮色卡片表面（default.css `--card: 0 0% 100%`） */
const LIGHT_CARD_RGB: Rgb = hslToRgb(0, 0, 100)

const tagTextCache = new Map<string, string | null>()

/**
 * 标签色 → 可读文字色。
 * 用户可配任意 hex，直接拿来当文字在亮色（浅黄 / 白）和暗色（深蓝 / 黑）下都会掉到 1~1.6:1。
 * 保持原色相与饱和度，只调明度（亮色向下、暗色向上），直到对「10% 着色底叠卡片表面」以及表面本身都达 AA。
 * 暗色以较亮的悬停行 / 浮层（DARK_REFERENCE_RGB）为参照，给行悬停留余量。非法 hex 返回 null。
 */
export function deriveTagTextColor(hex: string, dark: boolean): string | null {
  const key = `${dark ? 'd' : 'l'}|${hex}`
  const cached = tagTextCache.get(key)
  if (cached !== undefined)
    return cached
  const parts = hexToHsl(hex)
  if (!parts) {
    tagTextCache.set(key, null)
    return null
  }
  const surface = dark ? DARK_REFERENCE_RGB : LIGHT_CARD_RGB
  const tint = mixRgb(hslToRgb(parts.h, parts.s, parts.l), surface, TAG_TINT_ALPHA)
  const tintLum = relativeLuminance(tint)
  const surfaceLum = relativeLuminance(surface)
  const passes = (l: number): boolean => {
    const lum = relativeLuminance(hslToRgb(parts.h, parts.s, l))
    return ratio(lum, tintLum) >= MIN_CONTRAST && ratio(lum, surfaceLum) >= MIN_CONTRAST
  }
  const step = dark ? 1 : -1
  const start = Math.max(0, Math.min(100, Math.round(parts.l)))
  let result: string | null = null
  // 从标签原明度起跳：原色已达标（如亮色里的深蓝、暗色里的纯白 / 浅色）就保持不动
  for (let l = start; l >= 0 && l <= 100; l += step) {
    if (passes(l)) {
      result = `hsl(${Math.round(parts.h)} ${Math.round(parts.s)}% ${l}%)`
      break
    }
  }
  tagTextCache.set(key, result)
  return result
}

function ratio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}