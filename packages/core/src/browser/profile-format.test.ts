import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ensureModernBrowserProfile,
  MB_PROFILE_FORMAT,
  MB_PROFILE_FORMAT_FILE,
} from './profile-format.js'

describe('profile-format', () => {
  it('resets when a profile has no format stamp and no sessions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-profile-fmt-'))
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), '{"stale":true}\n')

    expect(await ensureModernBrowserProfile(dir)).toBe('reset')
    await expect(readFile(join(dir, 'Default', 'Preferences'), 'utf8')).rejects.toThrow()
    expect((await readFile(join(dir, MB_PROFILE_FORMAT_FILE), 'utf8')).trim()).toBe(String(MB_PROFILE_FORMAT))

    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), '{"keep":true}\n')
    expect(await ensureModernBrowserProfile(dir)).toBe('ok')
    expect(await readFile(join(dir, 'Default', 'Preferences'), 'utf8')).toContain('keep')
  })

  it('adopts chromium sessions when stamp is missing (cross-OS sync)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-profile-adopt-'))
    await mkdir(join(dir, 'Default', 'Sessions'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Sessions', 'Tabs_99'), 'keep-me')

    expect(await ensureModernBrowserProfile(dir)).toBe('adopted')
    expect(await readFile(join(dir, 'Default', 'Sessions', 'Tabs_99'), 'utf8')).toBe('keep-me')
    expect((await readFile(join(dir, MB_PROFILE_FORMAT_FILE), 'utf8')).trim()).toBe(String(MB_PROFILE_FORMAT))
    expect(await ensureModernBrowserProfile(dir)).toBe('ok')
  })
})
