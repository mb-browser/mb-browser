import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renameWithRetry, renameWithRetrySync, writeFileAtomicSync } from './atomic-write.js'

/** Windows 上目标文件被杀软 / 索引器短暂占用时 rename 报 EPERM / EBUSY。 */
function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code })
}

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

describe('renameWithRetrySync', () => {
  it('win32: retries EPERM / EBUSY and succeeds once the file is released', () => {
    const rename = vi.fn()
      .mockImplementationOnce(() => { throw errno('EPERM') })
      .mockImplementationOnce(() => { throw errno('EBUSY') })
      .mockImplementationOnce(() => {})
    renameWithRetrySync('a', 'b', { platform: 'win32', rename, delayMs: 1 })
    expect(rename).toHaveBeenCalledTimes(3)
  })

  it('win32: gives up after the attempt limit and rethrows the last error', () => {
    const rename = vi.fn(() => { throw errno('EPERM') })
    expect(() => renameWithRetrySync('a', 'b', { platform: 'win32', rename, delayMs: 1, attempts: 4 }))
      .toThrow('EPERM')
    expect(rename).toHaveBeenCalledTimes(4)
  })

  it('win32: other errors are not retried', () => {
    const rename = vi.fn(() => { throw errno('ENOSPC') })
    expect(() => renameWithRetrySync('a', 'b', { platform: 'win32', rename, delayMs: 1 })).toThrow('ENOSPC')
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('other platforms: EPERM is a real permission error and is not retried', () => {
    const rename = vi.fn(() => { throw errno('EPERM') })
    expect(() => renameWithRetrySync('a', 'b', { platform: 'linux', rename, delayMs: 1 })).toThrow('EPERM')
    expect(rename).toHaveBeenCalledTimes(1)
  })
})

describe('renameWithRetry', () => {
  it('win32: retries EPERM and succeeds', async () => {
    const rename = vi.fn()
      .mockRejectedValueOnce(errno('EPERM'))
      .mockRejectedValueOnce(errno('EPERM'))
      .mockResolvedValueOnce(undefined)
    await renameWithRetry('a', 'b', { platform: 'win32', rename, delayMs: 1 })
    expect(rename).toHaveBeenCalledTimes(3)
  })
})

describe('writeFileAtomicSync', () => {
  it('writes the file and leaves no temp file behind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-atomic-'))
    roots.push(dir)
    writeFileAtomicSync(join(dir, 'x.json'), '{"a":1}\n')
    expect(await readFile(join(dir, 'x.json'), 'utf8')).toBe('{"a":1}\n')
    expect(await readdir(dir)).toEqual(['x.json'])
  })
})
