import { mkdtemp, mkdir, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { selectRecentCrashDumps, type CrashDumpLimits } from './crash-dumps.js'

let dir = ''

async function putDump(name: string, content: Buffer, mtimeMs: number): Promise<void> {
  const path = join(dir, name)
  await writeFile(path, content)
  const at = new Date(mtimeMs)
  await utimes(path, at, at)
}

const LIMITS: CrashDumpLimits = {
  maxFiles: 3,
  maxFileBytes: 100,
  maxTotalBytes: 150,
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mb-crash-dumps-'))
})

afterEach(() => {
  dir = ''
})

describe('selectRecentCrashDumps', () => {
  it('returns nothing for a missing directory', async () => {
    const result = await selectRecentCrashDumps(join(dir, 'does-not-exist'))
    expect(result).toEqual({ files: [], skipped: [] })
  })

  it('picks the newest dumps first and ignores unrelated files', async () => {
    const base = Date.parse('2026-12-26T00:00:00.000Z')
    await putDump('a.dmp', Buffer.from('aaa'), base)
    await putDump('b.dmp', Buffer.from('bbbb'), base + 1000)
    await putDump('c.DMP', Buffer.from('ccccc'), base + 2000)
    await writeFile(join(dir, 'notes.txt'), 'not a dump')
    await mkdir(join(dir, 'subdir.dmp'))

    const result = await selectRecentCrashDumps(dir, LIMITS)
    expect(result.files.map(file => file.name)).toEqual(['c.DMP', 'b.dmp', 'a.dmp'])
    expect(result.files[0]!.data.toString()).toBe('ccccc')
    expect(result.skipped).toEqual([])
  })

  it('finds dumps in the Crashpad database subdirectories, not just the root', async () => {
    // macOS / Linux：completed/、pending/；Windows：reports/；new/ 是写入中的 dump，不收
    const base = Date.parse('2026-12-26T00:00:00.000Z')
    for (const sub of ['completed', 'pending', 'reports', 'new'])
      await mkdir(join(dir, sub))
    await putDump('completed/c1.dmp', Buffer.from('c1'), base + 3000)
    await putDump('pending/p1.dmp', Buffer.from('p1'), base + 2000)
    await putDump('reports/r1.dmp', Buffer.from('r1'), base + 1000)
    await putDump('new/n1.dmp', Buffer.from('n1'), base + 4000)

    const result = await selectRecentCrashDumps(dir, LIMITS)
    expect(result.files.map(file => file.name)).toEqual(['completed/c1.dmp', 'pending/p1.dmp', 'reports/r1.dmp'])
  })

  it('caps the number of files at maxFiles', async () => {
    const base = Date.parse('2026-12-26T00:00:00.000Z')
    for (let index = 0; index < 5; index += 1)
      await putDump(`d${index}.dmp`, Buffer.from('x'), base + index * 1000)

    const result = await selectRecentCrashDumps(dir, { ...LIMITS, maxTotalBytes: 1000 })
    expect(result.files.map(file => file.name)).toEqual(['d4.dmp', 'd3.dmp', 'd2.dmp'])
    expect(result.skipped).toEqual([
      'd1.dmp: max files reached',
      'd0.dmp: max files reached',
    ])
  })

  it('skips empty and oversized dumps without truncating', async () => {
    const base = Date.parse('2026-12-26T00:00:00.000Z')
    await putDump('empty.dmp', Buffer.alloc(0), base + 3000)
    await putDump('huge.dmp', Buffer.alloc(101, 1), base + 2000)
    await putDump('ok.dmp', Buffer.from('fine'), base + 1000)

    const result = await selectRecentCrashDumps(dir, LIMITS)
    expect(result.files.map(file => file.name)).toEqual(['ok.dmp'])
    expect(result.skipped).toEqual([
      'empty.dmp: empty',
      'huge.dmp: too large (101 bytes)',
    ])
  })

  it('respects the total byte budget across dumps', async () => {
    const base = Date.parse('2026-12-26T00:00:00.000Z')
    await putDump('first.dmp', Buffer.alloc(90, 1), base + 2000)
    await putDump('second.dmp', Buffer.alloc(80, 2), base + 1000)
    await putDump('third.dmp', Buffer.alloc(10, 3), base)

    const result = await selectRecentCrashDumps(dir, LIMITS)
    // 90 + 80 > 150：第二个放不下；10 放得下（100 + 10 ≤ 150）
    expect(result.files.map(file => file.name)).toEqual(['first.dmp', 'third.dmp'])
    expect(result.skipped).toEqual(['second.dmp: total budget exceeded'])
  })
})