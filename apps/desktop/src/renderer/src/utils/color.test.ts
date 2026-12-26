import { describe, expect, it } from 'vitest'
import { derivePrimaryColors, deriveTagTextColor, hexToHslComponents } from './color'

type Rgb = [number, number, number]

/** 测试侧独立实现：不复用被测模块的对比度函数，避免同错相抵 */
function channelLuminance(v: number): number {
  const c = v / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b)
}

function contrast(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function hexToRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.replace('#', ''), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function mixRgb(a: Rgb, b: Rgb, alpha: number): Rgb {
  return [a[0] * alpha + b[0] * (1 - alpha), a[1] * alpha + b[1] * (1 - alpha), a[2] * alpha + b[2] * (1 - alpha)]
}

function rgbToHsl([r, g, b]: Rgb): { h: number, s: number, l: number } {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min)
    return { h: 0, s: 0, l: l * 100 }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h: number
  if (max === rn)
    h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6
  else if (max === gn)
    h = ((bn - rn) / d + 2) / 6
  else
    h = ((rn - gn) / d + 4) / 6
  return { h: h * 360, s: s * 100, l: l * 100 }
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const sat = s / 100
  const lig = l / 100
  const k = (n: number) => (n + h / 30) % 12
  const a = sat * Math.min(lig, 1 - lig)
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0) * 255, f(8) * 255, f(4) * 255]
}

function parseHsl(css: string): { h: number, s: number, l: number } {
  const m = /^hsl\((\d+) (\d+)% (\d+)%\)$/.exec(css)
  if (!m)
    throw new Error(`非预期的派生色格式: ${css}`)
  return { h: Number(m[1]), s: Number(m[2]), l: Number(m[3]) }
}

/** 解析令牌格式 `H S% L%`（CSS 变量值）为 RGB */
function tokenToRgb(token: string): Rgb {
  const m = /^(\d+) (\d+)% (\d+)%$/.exec(token)
  if (!m)
    throw new Error(`非预期的令牌格式: ${token}`)
  return hslToRgb(Number(m[1]), Number(m[2]), Number(m[3]))
}

function tokenToHsl(token: string): { h: number, s: number, l: number } {
  const m = /^(\d+) (\d+)% (\d+)%$/.exec(token)
  if (!m)
    throw new Error(`非预期的令牌格式: ${token}`)
  return { h: Number(m[1]), s: Number(m[2]), l: Number(m[3]) }
}

/** 与 default.css --card / dark.css --accent 对齐的参照表面 */
const LIGHT_SURFACE: Rgb = [255, 255, 255]
const DARK_SURFACE: Rgb = hslToRgb(222, 8, 20)
/** 达标线取 AA 4.5（实现内部留了 0.1 余量，四舍五入到整百分点后仍 >= 4.5） */
const AA = 4.5

const EDGE_COLORS = [
  '#000000',
  '#FFFFFF',
  '#FF0000',
  '#00FF00',
  '#0000FF',
  '#FFFF00',
  '#FF00FF',
  '#00FFFF',
  '#7F7F7F',
  '#FADB14',
  '#B7EB8F',
  '#FFADD2',
  '#1F2937',
  '#0077E6',
  '#FF5500',
  '#22C55E',
  '#800080',
] as const

describe('deriveTagTextColor', () => {
  it('对非法 hex 返回 null', () => {
    for (const bad of ['', '#', 'fff', '#ffff', '#12345g', 'rgb(1,2,3)', 'not-a-color', '#1234567'])
      expect(deriveTagTextColor(bad, false), bad).toBeNull()
  })

  it('大小写、有无 # 前缀得到同一结果，且输出为 hsl(H S% L%)', () => {
    const a = deriveTagTextColor('#ffadd2', false)
    const b = deriveTagTextColor('FFADD2', false)
    const c = deriveTagTextColor('  #FFADD2 ', false)
    expect(a).toBe(b)
    expect(a).toBe(c)
    expect(a).toMatch(/^hsl\(\d+ \d+% \d+%\)$/)
  })

  it.each(EDGE_COLORS)('亮色主题 %s：对卡片底与 10%% 着色底均达 AA，且保留原色相/饱和度', (hex) => {
    const out = deriveTagTextColor(hex, false)
    expect(out).not.toBeNull()
    const derived = hslToRgb(parseHsl(out!).h, parseHsl(out!).s, parseHsl(out!).l)
    const raw = hexToRgb(hex)
    const tint = mixRgb(raw, LIGHT_SURFACE, 0.1)
    expect(contrast(derived, LIGHT_SURFACE)).toBeGreaterThanOrEqual(AA)
    expect(contrast(derived, tint)).toBeGreaterThanOrEqual(AA)
    const src = rgbToHsl(raw)
    const got = parseHsl(out!)
    expect(got.s).toBe(Math.round(src.s))
    if (src.s > 0)
      expect(got.h).toBe(Math.round(src.h) % 360)
  })

  it.each(EDGE_COLORS)('暗色主题 %s：对浮层底与 10%% 着色底均达 AA，且保留原色相/饱和度', (hex) => {
    const out = deriveTagTextColor(hex, true)
    expect(out).not.toBeNull()
    const derived = hslToRgb(parseHsl(out!).h, parseHsl(out!).s, parseHsl(out!).l)
    const raw = hexToRgb(hex)
    const tint = mixRgb(raw, DARK_SURFACE, 0.1)
    expect(contrast(derived, DARK_SURFACE)).toBeGreaterThanOrEqual(AA)
    expect(contrast(derived, tint)).toBeGreaterThanOrEqual(AA)
    const src = rgbToHsl(raw)
    const got = parseHsl(out!)
    expect(got.s).toBe(Math.round(src.s))
    if (src.s > 0)
      expect(got.h).toBe(Math.round(src.h) % 360)
  })

  it('原色已达标时保持原明度：亮色深蓝、暗色纯白', () => {
    const deepBlue = deriveTagTextColor('#1F2937', false)!
    expect(parseHsl(deepBlue).l).toBe(Math.round(rgbToHsl(hexToRgb('#1F2937')).l))
    expect(deriveTagTextColor('#FFFFFF', true)).toBe('hsl(0 0% 100%)')
    // 纯白在暗色保持纯白，在亮色必须被压暗
    expect(parseHsl(deriveTagTextColor('#FFFFFF', false)!).l).toBeLessThan(100)
    // 纯黑在亮色保持接近纯黑，在暗色必须被提亮
    expect(parseHsl(deriveTagTextColor('#000000', true)!).l).toBeGreaterThan(0)
  })

  it('结果按主题区分并带缓存：重复调用一致，两主题不同', () => {
    const light1 = deriveTagTextColor('#FFADD2', false)
    const light2 = deriveTagTextColor('#FFADD2', false)
    const dark = deriveTagTextColor('#FFADD2', true)
    expect(light1).toBe(light2)
    expect(light1).not.toBe(dark)
  })

  it('非法 hex 的 null 结果也会被缓存且保持一致', () => {
    expect(deriveTagTextColor('#XYZ', false)).toBeNull()
    expect(deriveTagTextColor('#XYZ', false)).toBeNull()
    expect(deriveTagTextColor('#XYZ', true)).toBeNull()
  })
})

describe('derivePrimaryColors', () => {
  it('非法 hex 返回 null', () => {
    expect(derivePrimaryColors('', false)).toBeNull()
    expect(derivePrimaryColors('#12', true)).toBeNull()
  })

  it.each(EDGE_COLORS)('亮色 %s：text 与 tint/卡片底、solid 与前景都达 AA，色相饱和度与主色不变', (hex) => {
    const palette = derivePrimaryColors(hex, false)
    expect(palette).not.toBeNull()
    const { primary, text, solid, solidForeground } = palette!
    expect(primary).toBe(hexToHslComponents(hex))
    expect(['0 0% 100%', '0 0% 8%']).toContain(solidForeground)

    const raw = hexToRgb(hex)
    const src = rgbToHsl(raw)
    const tint = mixRgb(raw, LIGHT_SURFACE, 0.1)
    const textRgb = tokenToRgb(text)
    const solidRgb = tokenToRgb(solid)
    expect(contrast(textRgb, LIGHT_SURFACE)).toBeGreaterThanOrEqual(AA)
    expect(contrast(textRgb, tint)).toBeGreaterThanOrEqual(AA)
    expect(contrast(solidRgb, tokenToRgb(solidForeground))).toBeGreaterThanOrEqual(AA)

    const textHsl = tokenToHsl(text)
    const solidHsl = tokenToHsl(solid)
    expect(textHsl.s).toBe(Math.round(src.s))
    expect(solidHsl.s).toBe(Math.round(src.s))
    if (src.s > 0) {
      expect(textHsl.h).toBe(Math.round(src.h) % 360)
      expect(solidHsl.h).toBe(Math.round(src.h) % 360)
    }
  })

  it.each(EDGE_COLORS)('暗色 %s：text 与 tint/浮层底、solid 与前景都达 AA，solid 只用深色字', (hex) => {
    const palette = derivePrimaryColors(hex, true)
    expect(palette).not.toBeNull()
    const { primary, text, solid, solidForeground } = palette!
    expect(primary).toBe(hexToHslComponents(hex))
    expect(solidForeground).toBe('0 0% 8%')

    const raw = hexToRgb(hex)
    const tint = mixRgb(raw, DARK_SURFACE, 0.1)
    const textRgb = tokenToRgb(text)
    const solidRgb = tokenToRgb(solid)
    expect(contrast(textRgb, DARK_SURFACE)).toBeGreaterThanOrEqual(AA)
    expect(contrast(textRgb, tint)).toBeGreaterThanOrEqual(AA)
    expect(contrast(solidRgb, tokenToRgb(solidForeground))).toBeGreaterThanOrEqual(AA)
    // 暗色只提亮不压暗
    expect(tokenToHsl(solid).l).toBeGreaterThanOrEqual(Math.round(rgbToHsl(raw).l))
  })

  it('亮色中间明度（默认蓝 #0077E6）向暗侧挪明度并配白字', () => {
    const p = derivePrimaryColors('#0077E6', false)!
    expect(p.solidForeground).toBe('0 0% 100%')
    expect(tokenToHsl(p.solid).l).toBeLessThan(tokenToHsl(p.primary).l)
  })

  it('亮色浅底（#FADB14）保持原色、配对深色字', () => {
    const p = derivePrimaryColors('#FADB14', false)!
    expect(p.solidForeground).toBe('0 0% 8%')
    expect(p.solid).toBe(p.primary)
  })

  it('暗色一律提亮 solid 且不改变 primary 原色', () => {
    const p = derivePrimaryColors('#0077E6', true)!
    expect(tokenToHsl(p.solid).l).toBeGreaterThan(tokenToHsl(p.primary).l)
    expect(p.primary).toBe(hexToHslComponents('#0077E6'))
  })
})

describe('hexToHslComponents', () => {
  it('把 hex 转成 `H S% L%` 分量，非法输入返回 null', () => {
    expect(hexToHslComponents('#0077E6')).toBe('209 100% 45%')
    expect(hexToHslComponents('#FFFFFF')).toBe('0 0% 100%')
    expect(hexToHslComponents('oops')).toBeNull()
  })
})