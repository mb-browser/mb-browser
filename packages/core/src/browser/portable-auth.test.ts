import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MB_COOKIE_PLATFORM_FILE,
  MB_COOKIE_QUARANTINE_DIR,
  planPortableAuth,
  quarantineForeignCookieStore,
  readCookiePlatform,
  writeCookiePlatform,
} from './portable-auth.js'

describe('planPortableAuth', () => {
  it('injects when recorded platform differs', () => {
    const plan = planPortableAuth('darwin', 'linux')
    expect(plan.mode).toBe('inject')
    expect(plan.quarantineCookies).toBe(true)
  })

  it('skips when same platform', () => {
    const plan = planPortableAuth('linux', 'linux')
    expect(plan.mode).toBe('none')
    expect(plan.quarantineCookies).toBe(false)
  })

  it('skips when no stamp (adopt path)', () => {
    const plan = planPortableAuth(null, 'darwin')
    expect(plan.mode).toBe('none')
  })
})

describe('cookie platform stamp + quarantine', () => {
  const dirs: string[] = []

  afterEach(async () => {
    const { rm } = await import('node:fs/promises')
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  it('reads and writes platform stamp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-cookie-plat-'))
    dirs.push(dir)
    expect(await readCookiePlatform(dir)).toBeNull()
    await writeCookiePlatform(dir, 'darwin')
    expect(await readCookiePlatform(dir)).toBe('darwin')
    expect((await readFile(join(dir, MB_COOKIE_PLATFORM_FILE), 'utf8')).trim()).toBe('darwin')
  })

  it('quarantines Cookies and Network/Cookies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-cookie-q-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default', 'Network'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Cookies'), 'mac-encrypted', 'utf8')
    await writeFile(join(dir, 'Default', 'Network', 'Cookies'), 'mac-net', 'utf8')

    const moved = await quarantineForeignCookieStore(dir)
    expect(moved).toContain('Default/Cookies')
    expect(moved).toContain('Default/Network/Cookies')

    await expect(access(join(dir, 'Default', 'Cookies'))).rejects.toThrow()
    await expect(access(join(dir, MB_COOKIE_QUARANTINE_DIR))).resolves.toBeUndefined()
  })
})
