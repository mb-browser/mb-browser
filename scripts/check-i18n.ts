import adminMbbrowserEn from '../apps/admin/src/locales/mbbrowser/en.js'
import adminMbbrowserZh from '../apps/admin/src/locales/mbbrowser/zh.js'
import adminShellEn from '../apps/admin/src/locales/shell/en.js'
import adminShellZh from '../apps/admin/src/locales/shell/zh.js'
import desktopEn from '../apps/desktop/src/renderer/src/locales/en.js'
import desktopZh from '../apps/desktop/src/renderer/src/locales/zh.js'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAIN_MESSAGES } from '../apps/desktop/src/main/locale-messages.js'

type Catalog = Record<string, unknown>

function flatten(value: Catalog, prefix = ''): Map<string, string> {
  const out = new Map<string, string>()
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof child === 'string') {
      out.set(path, child)
      continue
    }
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      for (const [nested, text] of flatten(child as Catalog, path))
        out.set(nested, text)
      continue
    }
    out.set(path, String(child))
  }
  return out
}

function compare(name: string, zh: Catalog, en: Catalog): string[] {
  const zhKeys = flatten(zh)
  const enKeys = flatten(en)
  const errors: string[] = []
  const missingInEn = [...zhKeys.keys()].filter(key => !enKeys.has(key))
  const extraInEn = [...enKeys.keys()].filter(key => !zhKeys.has(key))
  if (missingInEn.length > 0)
    errors.push(`${name}: missing in en: ${missingInEn.join(', ')}`)
  if (extraInEn.length > 0)
    errors.push(`${name}: extra in en: ${extraInEn.join(', ')}`)

  for (const [catalogName, keys] of [['zh', zhKeys], ['en', enKeys]] as const) {
    for (const [key, value] of keys) {
      if (!value.trim())
        errors.push(`${name}: empty ${catalogName} value at ${key}`)
    }
  }
  return errors
}

/**
 * Desktop 主进程 `tMain('literal.key')` 用到的键必须在文案表里。
 * 模板字符串键（如 `platform.reason.${reason}`）无法静态解析，只校验前缀至少有一个键。
 */
function checkMainKeysUsed(): string[] {
  const mainDir = join(dirname(fileURLToPath(import.meta.url)), '../apps/desktop/src/main')
  const keys = new Set(Object.keys(MAIN_MESSAGES.zh))
  const errors: string[] = []
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [])
  for (const file of walk(mainDir)) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/\btMain\(\s*'([^']+)'/g)) {
      if (!keys.has(m[1]!))
        errors.push(`desktop main: tMain key "${m[1]}" not found (${file.slice(mainDir.length + 1)})`)
    }
    for (const m of text.matchAll(/\btMain\(\s*`([^`$]*)\$\{/g)) {
      const prefix = m[1]!
      if (![...keys].some(k => k.startsWith(prefix)))
        errors.push(`desktop main: no tMain keys with prefix "${prefix}" (${file.slice(mainDir.length + 1)})`)
    }
  }
  return errors
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function walkSources(dir: string, exts: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'locales')
      return []
    const full = join(dir, entry.name)
    if (entry.isDirectory())
      return walkSources(full, exts)
    return exts.test(entry.name) ? [full] : []
  })
}

/** vue-i18n 的具名 / 列表占位符：`{name}`、`{0}`。 */
function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\s*(\w+)\s*\}/g)].map(m => m[1]!))].sort()
}

/**
 * 同一个键在 zh / en 里的占位符必须一致，否则某一种语言会把 `{name}` 原样显示出来或丢掉变量。
 */
function comparePlaceholders(name: string, zh: Catalog, en: Catalog): string[] {
  const zhKeys = flatten(zh)
  const enKeys = flatten(en)
  const errors: string[] = []
  for (const [key, zhText] of zhKeys) {
    const enText = enKeys.get(key)
    if (enText === undefined)
      continue
    const a = placeholders(zhText).join(',')
    const b = placeholders(enText).join(',')
    if (a !== b)
      errors.push(`${name}: placeholder mismatch at ${key}: zh {${a}} vs en {${b}}`)
  }
  return errors
}

/**
 * 代码里引用的字面量键必须在文案表里。
 * - `literal`：能整体抽出键的写法（`t('a.b')`、`'mbbrowser.a.b'` 字符串）；
 * - `prefix`：模板字符串键（`t(\`a.b.${x}\`)`）无法静态解析，只校验该前缀下至少有一个键。
 * 只认带点号的键：单段字符串太容易与普通参数混淆。
 */
function checkKeysUsed(input: {
  name: string
  dir: string
  catalog: Catalog
  literal: RegExp[]
  prefix: RegExp[]
}): string[] {
  const keys = flatten(input.catalog)
  const keyList = [...keys.keys()]
  const errors: string[] = []
  for (const file of walkSources(input.dir, /\.(?:ts|tsx|vue)$/)) {
    if (/\.(?:test|spec)\.ts$/.test(file) || file.endsWith('.d.ts'))
      continue
    const text = readFileSync(file, 'utf8')
    const rel = file.slice(repoRoot.length + 1)
    const missing = new Set<string>()
    for (const re of input.literal) {
      for (const m of text.matchAll(re)) {
        const key = m[1]!
        // 以点结尾的是拼接用前缀（'a.b.' + x），按前缀校验
        if (key.endsWith('.')) {
          if (!keyList.some(k => k.startsWith(key)))
            missing.add(`${key}*`)
          continue
        }
        // 指向一个分组（非叶子）的字面量同样是合法引用，例如遍历某个分组
        if (!keys.has(key) && !keyList.some(k => k.startsWith(`${key}.`)))
          missing.add(key)
      }
    }
    for (const re of input.prefix) {
      for (const m of text.matchAll(re)) {
        const prefix = m[1]!
        if (prefix && !keyList.some(k => k.startsWith(prefix)))
          missing.add(`${prefix}*`)
      }
    }
    for (const key of missing)
      errors.push(`${input.name}: key "${key}" not found (${rel})`)
  }
  return errors
}

const T_CALL_LITERAL = /(?<![\w.$])\$?t\(\s*['"]([A-Za-z][\w-]*(?:\.[\w-]+)+\.?)['"]/g
const T_CALL_PREFIX = /(?<![\w.$])\$?t\(\s*`([A-Za-z][\w.-]*\.)\$\{/g

const adminCatalog = { ...adminShellZh, ...adminMbbrowserZh } as Catalog

const errors = [
  ...compare('admin shell', adminShellZh, adminShellEn),
  ...compare('admin mbbrowser', adminMbbrowserZh, adminMbbrowserEn),
  ...compare('desktop renderer', desktopZh, desktopEn),
  ...compare('desktop main', MAIN_MESSAGES.zh, MAIN_MESSAGES.en),
  ...comparePlaceholders('admin shell', adminShellZh, adminShellEn),
  ...comparePlaceholders('admin mbbrowser', adminMbbrowserZh, adminMbbrowserEn),
  ...comparePlaceholders('desktop renderer', desktopZh, desktopEn),
  ...comparePlaceholders('desktop main', MAIN_MESSAGES.zh, MAIN_MESSAGES.en),
  ...checkMainKeysUsed(),
  ...checkKeysUsed({
    name: 'admin',
    dir: join(repoRoot, 'apps/admin/src'),
    catalog: adminCatalog,
    // Admin 的键都带命名空间，除 t() 调用外，作为回退键 / titleKey 传递的字符串也一并校验
    literal: [T_CALL_LITERAL, /['"]((?:mbbrowser|shell)\.[\w-]+(?:\.[\w-]+)*\.?)['"]/g],
    prefix: [T_CALL_PREFIX, /`((?:mbbrowser|shell)\.[\w.-]*\.)\$\{/g],
  }),
  ...checkKeysUsed({
    name: 'desktop renderer',
    dir: join(repoRoot, 'apps/desktop/src/renderer/src'),
    catalog: desktopZh as Catalog,
    literal: [T_CALL_LITERAL],
    prefix: [T_CALL_PREFIX],
  }),
]

if (errors.length > 0) {
  for (const error of errors)
    console.error(`✗ ${error}`)
  process.exit(1)
}

console.log('✓ i18n catalogs match, placeholders agree and referenced keys exist (admin shell, admin mbbrowser, desktop renderer, desktop main)')