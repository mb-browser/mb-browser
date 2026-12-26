import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { flagValue, hasFlag, parseLimitFlag, positionalFrom, readJsonFlag, splitIdList } from './flags.js'

const tempDirs: string[] = []

function tempJsonFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mb-cli-flags-'))
  tempDirs.push(dir)
  const file = join(dir, 'payload.json')
  writeFileSync(file, content, 'utf8')
  return file
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('positionalFrom', () => {
  it('does not treat a value flag as the id', () => {
    expect(positionalFrom(['browsers', 'audit', '--limit', '5', 'browser-id']))
      .toEqual(['browsers', 'audit', 'browser-id'])
  })

  it('skips the value of --scope, which used to be unregistered', () => {
    // 回归：`--scope` 不登记时 `mine` 会被当成位置参数，`browsers list` 之后的
    // 位置参数判断就会整体错位。
    expect(positionalFrom(['browsers', 'list', '--scope', 'mine'])).toEqual(['browsers', 'list'])
    expect(positionalFrom(['browsers', 'list', '--scope=mine'])).toEqual(['browsers', 'list'])
  })

  it('keeps the argument after a boolean flag', () => {
    expect(positionalFrom(['login', '--admin', 'alice'])).toEqual(['login', 'alice'])
  })

  it('treats everything after -- as positional', () => {
    expect(positionalFrom(['browsers', 'message', '--', '--limit', 'hi']))
      .toEqual(['browsers', 'message', '--limit', 'hi'])
  })

  it('handles a trailing value flag with no value', () => {
    expect(positionalFrom(['browsers', 'list', '--limit'])).toEqual(['browsers', 'list'])
  })
})

describe('flagValue', () => {
  it('reads --name=value and --name value', () => {
    expect(flagValue(['--out=dist'], 'out')).toBe('dist')
    expect(flagValue(['--out', 'dist'], 'out')).toBe('dist')
  })

  it('returns undefined when absent or left dangling', () => {
    expect(flagValue(['browsers', 'list'], 'out')).toBeUndefined()
    expect(flagValue(['--out'], 'out')).toBeUndefined()
  })

  it('keeps the whole inline value, including = and spaces', () => {
    expect(flagValue(['--json={"a":"b=c d"}'], 'json')).toBe('{"a":"b=c d"}')
  })

  it('prefers the inline form over the space-separated form', () => {
    expect(flagValue(['--mode=lease', '--mode', 'strict'], 'mode')).toBe('lease')
  })

  it('reads an empty string when the inline value is empty', () => {
    expect(flagValue(['--note='], 'note')).toBe('')
  })
})

describe('hasFlag', () => {
  it('matches only the exact flag token', () => {
    expect(hasFlag(['login', 'alice', '--admin'], 'admin')).toBe(true)
    expect(hasFlag(['login', 'alice'], 'admin')).toBe(false)
    expect(hasFlag(['login', '--admin=false'], 'admin')).toBe(false)
    expect(hasFlag(['login', '--admin-only'], 'admin')).toBe(false)
  })
})

describe('splitIdList', () => {
  it('splits, trims and drops empties', () => {
    expect(splitIdList('a, b ,c')).toEqual(['a', 'b', 'c'])
    expect(splitIdList('a,,b,')).toEqual(['a', 'b'])
    expect(splitIdList('  ')).toEqual([])
    expect(splitIdList('')).toEqual([])
    expect(splitIdList(undefined)).toEqual([])
    expect(splitIdList('one')).toEqual(['one'])
  })
})

describe('readJsonFlag', () => {
  it('reads --json=value', () => {
    expect(readJsonFlag<{ a: number }>(['--json={"a":1}'], 'hint')).toEqual({ a: 1 })
  })

  it('reads --json value', () => {
    expect(readJsonFlag<{ a: number }>(['--json', '{"a":2}'], 'hint')).toEqual({ a: 2 })
  })

  it('reads --file path', () => {
    const file = tempJsonFile('{"notes":"hi"}')
    expect(readJsonFlag<{ notes: string }>(['--file', file], 'hint')).toEqual({ notes: 'hi' })
  })

  it('prefers --json over --file', () => {
    const file = tempJsonFile('{"source":"file"}')
    expect(readJsonFlag<{ source: string }>(['--file', file, '--json', '{"source":"inline"}'], 'hint'))
      .toEqual({ source: 'inline' })
  })

  it('throws the caller hint when nothing is provided', () => {
    expect(() => readJsonFlag([], 'Provide --json ...')).toThrow('Provide --json ...')
    expect(() => readJsonFlag(['--json'], 'Provide --json ...')).toThrow('Provide --json ...')
    expect(() => readJsonFlag(['--file'], 'Provide --json ...')).toThrow('Provide --json ...')
  })

  it('surfaces malformed JSON instead of swallowing it', () => {
    expect(() => readJsonFlag(['--json', '{oops}'], 'hint')).toThrow(SyntaxError)
  })
})

describe('parseLimitFlag', () => {
  it('reads both forms', () => {
    expect(parseLimitFlag(['--limit', '5'])).toBe(5)
    expect(parseLimitFlag(['--limit=5'])).toBe(5)
    expect(parseLimitFlag(['--limit=50', '--limit', '1'])).toBe(50)
  })

  it('returns undefined when absent', () => {
    expect(parseLimitFlag(['browsers', 'audit'])).toBeUndefined()
    expect(parseLimitFlag(['--limit'])).toBeUndefined()
  })

  it('returns NaN for a non-numeric value so callers fall back', () => {
    expect(parseLimitFlag(['--limit', 'abc'])).toBeNaN()
    expect(parseLimitFlag(['--limit', '5abc'])).toBe(5)
  })
})
