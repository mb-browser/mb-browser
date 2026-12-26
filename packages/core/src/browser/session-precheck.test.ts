import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MB_PROFILE_FORMAT, MB_PROFILE_FORMAT_FILE } from './profile-format.js'
import {
  formatSessionPrecheckFailure,
  precheckBrowserSession,
} from './session-precheck.js'

const dirs: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mb-precheck-'))
  dirs.push(dir)
  return dir
}

async function writePrefs(browserDir: string, exitType: string): Promise<void> {
  await mkdir(join(browserDir, 'Default'), { recursive: true })
  await writeFile(
    join(browserDir, 'Default', 'Preferences'),
    JSON.stringify({ profile: { exit_type: exitType } }),
    'utf8',
  )
}

describe('precheckBrowserSession', () => {
  it('passes for empty dir (first launch)', async () => {
    const dir = await tempDir()
    const result = await precheckBrowserSession(dir)
    expect(result.ok).toBe(true)
    expect(result.checks.some(c => c.id === 'profile_dir' && c.ok)).toBe(true)
  })

  it('fails hard on Crashed exit_type', async () => {
    const dir = await tempDir()
    await writePrefs(dir, 'Crashed')
    await writeFile(join(dir, MB_PROFILE_FORMAT_FILE), `${MB_PROFILE_FORMAT}\n`, 'utf8')
    await writeFile(join(dir, 'Default', 'Current Session'), 'x', 'utf8')

    const result = await precheckBrowserSession(dir)
    expect(result.ok).toBe(false)
    const exit = result.checks.find(c => c.id === 'exit_type')
    expect(exit?.ok).toBe(false)
    expect(exit?.severity).toBe('error')
    expect(formatSessionPrecheckFailure(result)).toContain('exit_type=Crashed')
  })

  it('warns on missing format stamp without blocking', async () => {
    const dir = await tempDir()
    await writePrefs(dir, 'Normal')
    await writeFile(join(dir, 'Default', 'Current Session'), 'payload', 'utf8')

    const result = await precheckBrowserSession(dir)
    expect(result.ok).toBe(true)
    const stamp = result.checks.find(c => c.id === 'format_stamp')
    expect(stamp?.ok).toBe(false)
    expect(stamp?.severity).toBe('warn')
  })

  it('passes when Normal exit and non-empty session', async () => {
    const dir = await tempDir()
    await writePrefs(dir, 'Normal')
    await writeFile(join(dir, MB_PROFILE_FORMAT_FILE), `${MB_PROFILE_FORMAT}\n`, 'utf8')
    await writeFile(join(dir, 'Default', 'Last Session'), 'session-bytes', 'utf8')

    const result = await precheckBrowserSession(dir)
    expect(result.ok).toBe(true)
    expect(result.checks.every(c => c.ok || c.severity === 'warn')).toBe(true)
  })

  it('passes when only an empty Sessions directory exists', async () => {
    const dir = await tempDir()
    await writePrefs(dir, 'Normal')
    await writeFile(join(dir, MB_PROFILE_FORMAT_FILE), `${MB_PROFILE_FORMAT}\n`, 'utf8')
    await mkdir(join(dir, 'Default', 'Sessions'), { recursive: true })

    const result = await precheckBrowserSession(dir)
    expect(result.ok).toBe(true)
    const nonempty = result.checks.find(c => c.id === 'session_nonempty')
    expect(nonempty?.ok).toBe(true)
  })
})
