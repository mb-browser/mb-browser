import { readFileSync } from 'node:fs'
import { positionalArgs } from '@mb-browser/shared'

/**
 * 以 `--flag value` 形式带值的 flag；其余 `--x` 视为布尔开关。
 *
 * 这个列表同时是**类型**：`flagValue()` 只接受这里登记过的名字，所以
 * `flagValue(argv, 'scope')` 只要没登记就编译不过——比运行时才发现
 * 「值被当成位置参数」更早。
 */
export const VALUE_FLAGS = [
  'out',
  'browsers-dir',
  'limit',
  'kind',
  'body',
  'ids',
  'prefix',
  'json',
  'file',
  'mode',
  'bind',
  'max-launches',
  'expires-at',
  'lease-seconds',
  'lease-launches',
  'note',
  'scope',
] as const

export type ValueFlagName = (typeof VALUE_FLAGS)[number]

/** 布尔开关：出现在 argv 里即生效，不带值，因此不需要登记进 `VALUE_FLAGS`。 */
export const BOOLEAN_FLAGS = ['admin'] as const

/**
 * 取位置参数。`--flag value` 形式的已登记 flag 会连同值一起跳过，
 * 所以 `browsers audit --limit 5 <id>` 不会把 `5` 当成 id。
 */
export function positionalFrom(argv: readonly string[]): string[] {
  return positionalArgs(argv, VALUE_FLAGS)
}

/**
 * 取 flag 的值，支持 `--name=value` 与 `--name value` 两种写法。
 * 未给出时返回 `undefined`；`--name` 落在 argv 末尾时同样返回 `undefined`
 * （调用方按「缺值」处理，而不是拿到 `undefined` 当字符串）。
 */
export function flagValue(argv: readonly string[], name: ValueFlagName): string | undefined {
  const prefix = `--${name}=`
  const inline = argv.find(arg => arg.startsWith(prefix))
  if (inline)
    return inline.slice(prefix.length)
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1] : undefined
}

/** 布尔开关是否存在。只认 `--name`，不接受 `--name=false` 这类写法。 */
export function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`)
}

/** `--ids a, b ,c` → `['a','b','c']`；空串与全空白都归为 `[]`。 */
export function splitIdList(raw: string | undefined): string[] {
  if (!raw)
    return []
  return raw
    .split(',')
    .map(id => id.trim())
    .filter(Boolean)
}

/**
 * 读 `--json '{...}'` / `--json={...}` / `--file path.json` 三种写法之一。
 * 都没有时抛出 `hint`（各子命令自己写示例，避免提示与命令不匹配）。
 */
export function readJsonFlag<T>(argv: readonly string[], hint: string): T {
  const jsonEq = argv.find(arg => arg.startsWith('--json='))
  if (jsonEq)
    return JSON.parse(jsonEq.slice('--json='.length)) as T

  const jsonIdx = argv.indexOf('--json')
  if (jsonIdx >= 0 && argv[jsonIdx + 1])
    return JSON.parse(argv[jsonIdx + 1]!) as T

  const fileIdx = argv.indexOf('--file')
  if (fileIdx >= 0 && argv[fileIdx + 1]) {
    const raw = readFileSync(argv[fileIdx + 1]!, 'utf8')
    return JSON.parse(raw) as T
  }

  throw new Error(hint)
}

/**
 * `--limit 50` / `--limit=50`。未给出返回 `undefined`；
 * 给了但不是数字时返回 `NaN`，由调用方决定回落（行为与改前一致）。
 */
export function parseLimitFlag(argv: readonly string[]): number | undefined {
  const limitEq = argv.find(arg => arg.startsWith('--limit='))
  if (limitEq)
    return Number.parseInt(limitEq.slice('--limit='.length), 10)
  const limitIdx = argv.indexOf('--limit')
  if (limitIdx >= 0 && argv[limitIdx + 1])
    return Number.parseInt(argv[limitIdx + 1]!, 10)
  return undefined
}
