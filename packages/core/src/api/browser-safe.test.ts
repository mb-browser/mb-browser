import { readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * `@mb-browser/core/api` 会被 Admin 打进浏览器 bundle：从它出发的相对 import 图里
 * 不能出现 `node:*` 模块，否则 Vite 只会把它替换成空壳，运行时才报错
 * （例如 `AsyncLocalStorage is not a constructor`）。
 */
const SRC = normalize(join(dirname(fileURLToPath(import.meta.url)), '..'))

function collectNodeImports(entry: string): Map<string, string> {
  const seen = new Set<string>()
  const offenders = new Map<string, string>()
  const stack = [entry]
  while (stack.length > 0) {
    const file = stack.pop()!
    if (seen.has(file))
      continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/gm)) {
      const spec = match[1]!
      if (spec.startsWith('node:'))
        offenders.set(file.slice(SRC.length + 1), spec)
      else if (spec.startsWith('.'))
        stack.push(normalize(join(dirname(file), spec.replace(/\.js$/, '.ts'))))
    }
  }
  return offenders
}

describe('core/api browser bundle safety', () => {
  it('the api entry never reaches a node: module through relative imports', () => {
    const offenders = collectNodeImports(join(SRC, 'api', 'client.ts'))
    expect(Object.fromEntries(offenders)).toEqual({})
  })
})
