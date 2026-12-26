import { describe, expect, it } from 'vitest'
import { flagsMentionedInHelp, helpText, knownFlags } from './help.js'

describe('helpText', () => {
  it('leads with the version and lists every documented command group', () => {
    const text = helpText('1.2.3')
    const lines = text.split('\n')
    expect(lines[0]).toBe('mb-browser 1.2.3')
    expect(lines[1]).toBe('')
    expect(lines[2]).toBe('Usage:')
    for (const command of [
      'browsers list',
      'browsers export-package',
      'browsers batch tag add',
      'browsers config set',
      'browsers metadata set',
      'browser-tags list',
      'api test',
      'settings set apiBaseUrl',
    ])
      expect(text).toContain(command)
  })

  it('keeps the trailing session note', () => {
    expect(helpText('0.1.0')).toContain('~/.mb-browser/cli-session.json')
  })
})

describe('flagsMentionedInHelp', () => {
  it('extracts a non-trivial set (guards against a silently empty result)', () => {
    const mentioned = flagsMentionedInHelp()
    expect(mentioned.length).toBeGreaterThanOrEqual(10)
    // `--file` 只在 `browsers config set` / `metadata set` 的子帮助里出现，
    // 不在总帮助里；总帮助覆盖的是最常用的那批。
    for (const required of ['scope', 'limit', 'ids', 'out', 'prefix', 'json', 'mode', 'max-launches', 'admin'])
      expect(mentioned).toContain(required)
  })

  it('only mentions flags that are registered for parsing', () => {
    const known = new Set(knownFlags())
    const unknown = flagsMentionedInHelp().filter(name => !known.has(name))
    // 帮助里教用户写的 flag 必须能被解析：带值 flag 未登记时，后面那个值
    // 会被当成位置参数。
    expect(unknown).toEqual([])
  })
})
