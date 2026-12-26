import { BOOLEAN_FLAGS, VALUE_FLAGS } from './flags.js'

/**
 * `mb-browser help` 的正文。抽成纯函数是为了让「帮助文本里出现的 flag 是否都登记过」
 * 可被单测锁住：新加一个带值 flag 却忘了登记，帮助里教用户写的那条命令解析时就会把值当成位置参数。
 */
export function helpText(version: string): string {
  return [
    `mb-browser ${version}`,
    '',
    'Usage:',
    '  mb-browser help',
    '  mb-browser version',
    '  mb-browser login <username> [--admin]',
    '  mb-browser logout',
    '  mb-browser settings show',
    '  mb-browser settings set apiBaseUrl <url>',
    '  mb-browser browsers list [--scope mine|shared|pool|all]',
    '  mb-browser browsers create <name>',
    '  mb-browser browsers share <browserId> <username>        # owner',
    '  mb-browser browsers shares <browserId>',
    '  mb-browser browsers audit <browserId> [--limit 50]',
    '  mb-browser browsers unshare <browserId> <userId>',
    '  mb-browser browsers transfer <browserId> <username>    # owner',
    '  mb-browser browsers message <browserId> --kind delete|edit|assign|other --body <text>',
    '  mb-browser browsers owner set <browserId> <userId|pool>  # admin login',
    '  mb-browser browsers config get <browserId>',
    '  mb-browser browsers config set <browserId> --json \'{...}\'',
    '  mb-browser browsers config audit <browserId>',
    '  mb-browser browsers metadata get <browserId>',
    '  mb-browser browsers metadata set <browserId> --json \'{"notes":"…","tagIds":[]}\'',
    '  mb-browser browsers metadata audit <browserId>',
    '  mb-browser browsers export-package <browserId> --out <dir> [--max-launches 10] [--expires-at <iso>]',
    '      [--mode strict|lease] [--lease-seconds N] [--lease-launches N] [--bind single|none] [--browsers-dir <path>]',
    '  mb-browser browsers batch tag add <tagId> --ids <id1,id2>',
    '  mb-browser browsers batch tag remove <tagId> --ids <id1,id2>',
    '  mb-browser browsers batch group set <groupId|none> --ids <id1,id2>',
    '  mb-browser browsers batch delete --ids <id1,id2>          # admin login',
    '  mb-browser browsers batch clone --ids <id1,id2> [--prefix <name>]  # admin login',
    '  mb-browser browser-tags list',
    '  mb-browser api test',
    '',
    'Login uses API_PASSWORD env (or MB_PASSWORD). Client audience by default.',
    'The CLI session is stored in ~/.mb-browser/cli-session.json (separate from Desktop) and refreshes automatically.',
  ].join('\n')
}

/** 帮助文本里出现过的所有 `--flag` 名字（去重、排序），用于与登记表比对。 */
export function flagsMentionedInHelp(version = '0.0.0-test'): string[] {
  const names = new Set<string>()
  for (const line of helpText(version).split('\n')) {
    for (const match of line.matchAll(/--([a-z][a-z0-9-]*)/g))
      names.add(match[1]!)
  }
  return [...names].sort()
}

/** 已登记（带值 + 布尔）的旗标全集。 */
export function knownFlags(): string[] {
  return [...VALUE_FLAGS, ...BOOLEAN_FLAGS].sort()
}
