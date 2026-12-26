import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * UnoCSS 图标名的静态校验。
 *
 * `presetIcons({ warn: true })` 遇到不存在的图标名只在构建时打一行 warning，
 * 界面静默丢字形（曾把 `i-carbon-inbox` 用在只有 carbon 集合的 desktop 上）。
 * 这里把「组件里写的类名」与「已安装的 @iconify-json/<collection>/icons.json」
 * 做一次差集，非空即失败。
 */

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', 'test-results', 'vendor', '.git', 'out'])

function walk(dir: string, exts: string[], out: string[] = []): string[] {
  if (!existsSync(dir))
    return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name))
      continue
    const path = join(dir, entry.name)
    if (entry.isDirectory())
      walk(path, exts, out)
    else if (exts.some(ext => entry.name.endsWith(ext)))
      out.push(path)
  }
  return out
}

function appDirs(): string[] {
  const apps = join(repoRoot, 'apps')
  if (!existsSync(apps))
    return []
  return readdirSync(apps, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(apps, entry.name))
    .filter(dir => existsSync(join(dir, 'package.json')))
}

/** 已安装集合的图标名（含别名）。返回 null 表示找不到该集合的 JSON。 */
function loadIconNames(appDir: string, collection: string): Set<string> | null {
  const require = createRequire(join(appDir, 'package.json'))
  let file: string | null = null
  try {
    file = require.resolve(`@iconify-json/${collection}/icons.json`)
  }
  catch {
    // pnpm 布局下包可能只挂在 workspace 根部，逐级向上兜底
    let dir = appDir
    while (!file && dirname(dir) !== dir) {
      const candidate = join(dir, 'node_modules', '@iconify-json', collection, 'icons.json')
      if (existsSync(candidate))
        file = candidate
      dir = dirname(dir)
    }
  }
  if (!file)
    return null
  const json = JSON.parse(readFileSync(file, 'utf8')) as {
    icons?: Record<string, unknown>
    aliases?: Record<string, unknown>
  }
  return new Set([...Object.keys(json.icons ?? {}), ...Object.keys(json.aliases ?? {})])
}

function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0]!
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const current = prev[j]!
      prev[j] = a[i - 1] === b[j - 1]
        ? last
        : Math.min(last, prev[j]!, prev[j - 1]!) + 1
      last = current
    }
  }
  return prev[b.length]!
}

function suggest(collection: string, name: string, names: Set<string>): string {
  const scored = [...names]
    .map(candidate => ({ candidate, score: distance(name, candidate) }))
    .filter(({ score }) => score <= 2)
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
  if (scored.length === 0)
    return ''
  return ` (did you mean ${scored.map(({ candidate }) => `i-${collection}-${candidate}`).join(', ')}?)`
}

const errors: string[] = []
const notes: string[] = []

for (const appDir of appDirs()) {
  const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const collections = Object.keys(deps)
    .filter(name => name.startsWith('@iconify-json/'))
    .map(name => name.slice('@iconify-json/'.length))
  const appName = appDir.slice(repoRoot.length + 1).replace(/\\/g, '/')

  if (collections.length === 0) {
    if ('@iconify/json' in deps)
      notes.push(`${appName} 使用全量 @iconify/json，跳过图标名校验`)
    continue
  }

  const iconNames = new Map<string, Set<string>>()
  for (const collection of collections) {
    const names = loadIconNames(appDir, collection)
    if (!names) {
      errors.push(`${appName}: 已声明依赖 @iconify-json/${collection} 但读不到 icons.json（先 pnpm install）`)
      continue
    }
    iconNames.set(collection, names)
  }
  if (iconNames.size === 0)
    continue

  const files = [...walk(join(appDir, 'src'), ['.vue', '.ts']), ...walk(join(appDir, 'e2e'), ['.ts'])]
  // `(?<![\w-])` 是为了排除 `ui-base-url` 这种把 `i-base-...` 嵌在别的类名里的误判。
  // 整段 `<collection>-<name>` 先一起取出，再按已安装集合名（最长优先）切分，
  // 这样 `material-symbols` 这类带连字符的集合名也能正确拆开。
  const anyIcon = /(?<![\w-])i-([a-z][a-z0-9]*-[a-z0-9][a-z0-9-]*)/g
  const knownCollections = [...iconNames.keys()].sort((a, b) => b.length - a.length)

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const rel = file.slice(repoRoot.length + 1).replace(/\\/g, '/')
    for (const match of text.matchAll(anyIcon)) {
      const [full, rest] = match as unknown as [string, string]
      // 模板拼接（`i-carbon-arrow-${dir}`）会被截成 `arrow-`：图标名是动态的，无法静态校验
      if (text.startsWith('${', match.index + full.length))
        continue
      const line = text.slice(0, match.index).split('\n').length
      const collection = knownCollections.find(candidate => rest.startsWith(`${candidate}-`))
      if (!collection) {
        errors.push(`${rel}:${line}: 图标集合 "${rest.split('-')[0]}" 未安装（${full}）`)
        continue
      }
      const names = iconNames.get(collection)!
      const name = rest.slice(collection.length + 1)
      if (!names.has(name))
        errors.push(`${rel}:${line}: 图标 "${full}" 在 ${collection} 集合里不存在${suggest(collection, name, names)}`)
    }
  }
}

for (const note of notes)
  console.log(`· ${note}`)

if (errors.length > 0) {
  for (const error of errors)
    console.error(`✗ ${error}`)
  console.error(`\n${errors.length} icon reference(s) broken. 修图标名，或改用已安装集合里的等价图标。`)
  process.exit(1)
}

console.log('✓ every i-<collection>-<name> class resolves against the installed icon sets')
