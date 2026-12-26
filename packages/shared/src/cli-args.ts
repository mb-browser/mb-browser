/**
 * 从命令行参数里取位置参数。
 * `--flag=value` 与布尔 flag 只跳过自身；`valueFlags` 里的 flag 以 `--flag value` 形式出现时连同它的值一起跳过，
 * 这样 flag 写在 id 前面（`browsers audit --limit 5 <id>`）也不会把 flag 的值当成 id。
 * 单独的 `--` 之后全部视为位置参数。
 */
export function positionalArgs(argv: readonly string[], valueFlags: readonly string[]): string[] {
  const takesValue = new Set(valueFlags)
  const out: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--') {
      out.push(...argv.slice(index + 1))
      break
    }
    if (!arg.startsWith('--')) {
      out.push(arg)
      continue
    }
    if (!arg.includes('=') && takesValue.has(arg.slice(2)))
      index += 1
  }
  return out
}
