import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * E2E 选择器与 renderer 测试钩子的静态对齐。
 *
 * 首页重构曾把 `data-testid="lock-lost-badge"` 顺手删掉，typecheck / build /
 * 单测全绿，只有最贵的跨节点 E2E 才暴露。这里把两边做一次差集：
 * - renderer 定义：`data-testid="x"` / `data-testid='x'`、`:data-testid="'x'"`、`'data-testid': 'x'`；
 * - 表达式形式的绑定也要解析：三元（`mode === 'create' ? 'a' : 'b'`）、
 *   模板前缀（`row ? \`a-${id}\` : undefined`）；
 * - E2E 引用：`getByTestId('x')`、`[data-testid="x"]` / `[data-testid='x']`，以及前缀写法
 *   （`getByTestId(\`x-${...}\`)`、`[data-testid^="x-"]`、`[data-testid="x-${id}"]`）。
 * - 非字面量（`getByTestId(LOCK_BADGE)`、`:data-testid="testId"`）无法静态求值，直接跳过。
 * E2E 引用了但 renderer 里不存在的，即失败。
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

const isTestFile = (file: string): boolean => /\.(?:test|spec)\.(?:ts|tsx)$/.test(file)

/**
 * 把一段 JS 表达式（绑定属性值 / 调用参数）解析成钩子，只认字符串字面量：
 * - 反引号模板含 `${}` → 静态前缀；不含插值 → 精确值；
 * - 单双引号字面量 → 精确值（三元、数组、fallback 都能覆盖）；
 * - 裸标识符 / 其他表达式（`LOCK_BADGE`、`testId`）→ 值未知，忽略。
 */
function extractHooks(expr: string): { exact: string[]; prefix: string[] } {
  const exact: string[] = []
  const prefix: string[] = []

  for (const match of expr.matchAll(/`([^`]*)`/g)) {
    const body = match[1]!
    const at = body.indexOf('${')
    if (at > 0)
      prefix.push(body.slice(0, at))
    else if (at < 0 && body)
      exact.push(body)
  }
  for (const re of [/'([^']*)'/g, /"([^"]*)"/g]) {
    for (const match of expr.matchAll(re)) {
      const value = match[1]!
      if (!value)
        continue
      if (value.includes('${')) {
        const at = value.indexOf('${')
        if (at > 0)
          prefix.push(value.slice(0, at))
        continue
      }
      exact.push(value)
    }
  }

  return { exact, prefix }
}

/**
 * 字面量本身就是 testid 的场景：静态属性 `data-testid="x"`、CSS 选择器
 * `[data-testid="x"]`。含 `${}`（选择器写在模板串里）→ 插值前的静态前缀。
 */
function literalHook(value: string): { exact: string[]; prefix: string[] } {
  const at = value.indexOf('${')
  if (at === 0 || !value)
    return { exact: [], prefix: [] }
  if (at > 0)
    return { exact: [], prefix: [value.slice(0, at)] }
  return { exact: [value], prefix: [] }
}

interface Hook {
  value: string
  at: string
}

/** renderer 侧：精确 id + 动态前缀。 */
function rendererHooks(): { exact: Map<string, string>; prefix: Map<string, string> } {
  const exact = new Map<string, string>()
  const prefix = new Map<string, string>()
  const files = walk(join(repoRoot, 'apps/desktop/src/renderer'), ['.vue', '.ts'])
    .filter(file => !isTestFile(file) && !file.endsWith('.d.ts'))

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const rel = file.slice(repoRoot.length + 1).replace(/\\/g, '/')
    const lineOf = (index: number): number => text.slice(0, index).split('\n').length

    // 绑定（`:` / `v-bind:`）的值是 JS 表达式；静态属性的值就是 testid 本身
    for (const match of text.matchAll(/(?<![\w-])(v-bind:|:)?data-testid=(?:"([^"]*)"|'([^']*)')/g)) {
      const value = match[2] ?? match[3] ?? ''
      const { exact: ids, prefix: prefixes } = match[1] ? extractHooks(value) : literalHook(value)
      const at = `${rel}:${lineOf(match.index)}`
      for (const id of ids)
        exact.set(id, at)
      for (const value of prefixes)
        prefix.set(value, at)
    }
    for (const match of text.matchAll(/(['"])data-testid\1:\s*(?:'([^']+)'|"([^"]+)")/g))
      exact.set((match[2] ?? match[3])!, `${rel}:${lineOf(match.index)}`)
  }
  return { exact, prefix }
}

/** E2E 侧：精确引用 + 前缀引用。 */
function e2eHooks(): { exact: Map<string, string[]>; prefix: Map<string, string[]> } {
  const exact = new Map<string, string[]>()
  const prefix = new Map<string, string[]>()
  const push = (map: Map<string, string[]>, key: string, at: string): void => {
    const list = map.get(key)
    if (list)
      list.push(at)
    else
      map.set(key, [at])
  }

  const files = walk(join(repoRoot, 'apps/desktop/e2e'), ['.ts'])
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const rel = file.slice(repoRoot.length + 1).replace(/\\/g, '/')
    const lineOf = (index: number): number => text.slice(0, index).split('\n').length
    const record = (hooks: { exact: string[]; prefix: string[] }, index: number): void => {
      const { exact: ids, prefix: prefixes } = hooks
      const at = `${rel}:${lineOf(index)}`
      for (const id of ids)
        push(exact, id, at)
      for (const value of prefixes)
        push(prefix, value, at)
    }

    for (const match of text.matchAll(/getByTestId\(\s*([^)]*?)\s*\)/g))
      record(extractHooks(match[1]!), match.index)
    // [data-testid="..."] 与 [data-testid^="..."]（单双引号皆可）：需要区分精确 / 前缀
    for (const match of text.matchAll(/\[data-testid\s*=\s*(?:"([^"]*)"|'([^']*)')\]/g))
      record(literalHook(match[1] ?? match[2] ?? ''), match.index)
    for (const match of text.matchAll(/\[data-testid\^=\s*(?:"([^"]*)"|'([^']*)')\]/g)) {
      const value = match[1] ?? match[2] ?? ''
      if (value)
        push(prefix, value, `${rel}:${lineOf(match.index)}`)
    }
  }
  return { exact, prefix }
}

const renderer = rendererHooks()
const e2e = e2eHooks()
const errors: string[] = []

const coveredByPrefix = (id: string): boolean => [...renderer.prefix.keys()].some(prefix => id.startsWith(prefix))

for (const [id, places] of e2e.exact) {
  if (renderer.exact.has(id) || coveredByPrefix(id))
    continue
  const sameHead = [...renderer.exact.keys()]
    .filter(candidate => candidate.split('-')[0] === id.split('-')[0])
    .slice(0, 3)
  const hint = sameHead.length > 0 ? `（同前缀的已有钩子：${sameHead.join(', ')}）` : ''
  errors.push(`${places[0]}: data-testid "${id}" 在 renderer 里不存在${hint}`)
}

for (const [needle, places] of e2e.prefix) {
  const hit = [...renderer.exact.keys()].some(id => id.startsWith(needle))
    || [...renderer.prefix.keys()].some(prefix => prefix.startsWith(needle))
  if (!hit)
    errors.push(`${places[0]}: data-testid 前缀 "${needle}" 没有匹配任何 renderer 钩子`)
}

if (errors.length > 0) {
  for (const error of errors)
    console.error(`✗ ${error}`)
  console.error(`\n${errors.length} stale selector(s). 要么在组件里补回 data-testid，要么改 E2E 的选择器。`)
  process.exit(1)
}

console.log(`✓ ${e2e.exact.size} exact and ${e2e.prefix.size} prefix testid selector(s) resolve against ${renderer.exact.size} exact + ${renderer.prefix.size} prefix renderer hook(s)`)
