import { access, mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  captureSessionDiskFingerprint,
  hasSavedSessionData,
  prepareBrowserDirForLaunch,
  promoteLatestSessionFiles,
  sessionDiskFingerprintChanged,
  waitForSessionFlushOrProcessExit,
} from './browser-restore.js'
import { writeCookiePlatform } from './portable-auth.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: vi.fn(async () => true),
}))

describe('hasSavedSessionData', () => {
  const dirs: string[] = []

  afterEach(async () => {
    const { rm } = await import('node:fs/promises')
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  it('returns false for empty Sessions directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-empty-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default', 'Sessions'), { recursive: true })
    expect(await hasSavedSessionData(dir)).toBe(false)
  })

  it('returns true when Sessions has a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-file-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default', 'Sessions'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Sessions', 'Tabs_123'), 'payload', 'utf8')
    expect(await hasSavedSessionData(dir)).toBe(true)
  })

  it('returns true for Current Session file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-current-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Current Session'), 'x', 'utf8')
    expect(await hasSavedSessionData(dir)).toBe(true)
  })
})

describe('prepareBrowserDirForLaunch portable auth', () => {
  const dirs: string[] = []

  afterEach(async () => {
    const { rm } = await import('node:fs/promises')
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  it('quarantines and loads storageState on cross-OS stamp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-prep-cross-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Cookies'), 'foreign', 'utf8')
    await writeCookiePlatform(dir, 'darwin')

    const storageState = { cookies: [{ name: 'a', value: 'b', domain: 'example.com' }] }
    const sync = {
      downloadStorageState: vi.fn(async () => storageState),
      downloadBundle: vi.fn(async () => false),
    }

    const result = await prepareBrowserDirForLaunch(
      sync as never,
      'browser-1',
      dir,
      { platform: 'linux' },
    )

    expect(result.portableAuthMode).toBe('inject')
    expect(result.portableAuthRestored).toBe(true)
    expect(result.storageState).toEqual(storageState)
    await expect(access(join(dir, 'Default', 'Cookies'))).rejects.toThrow()
  })

  it('skips inject on same-OS stamp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-prep-same-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Cookies'), 'local', 'utf8')
    await writeCookiePlatform(dir, 'darwin')

    const sync = {
      downloadStorageState: vi.fn(async () => ({ cookies: [] })),
      downloadBundle: vi.fn(async () => false),
    }

    const result = await prepareBrowserDirForLaunch(
      sync as never,
      'browser-1',
      dir,
      { platform: 'darwin' },
    )

    expect(result.portableAuthMode).toBe('none')
    expect(result.storageState).toBeNull()
    expect(sync.downloadStorageState).not.toHaveBeenCalled()
    await expect(access(join(dir, 'Default', 'Cookies'))).resolves.toBeUndefined()
  })
})

describe('prepareBrowserDirForLaunch fails closed', () => {
  const dirs: string[] = []

  afterEach(async () => {
    const { rm } = await import('node:fs/promises')
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  const failingDownload = () => vi.fn(async () => {
    throw new Error('read ECONNRESET')
  })

  it('cross-OS stamp: storageState download fails → rejects and the cookie store is not quarantined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-prep-cross-fail-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Cookies'), 'foreign', 'utf8')
    await writeCookiePlatform(dir, 'linux')
    const sync = { downloadStorageState: failingDownload(), downloadBundle: vi.fn(async () => false) }

    await expect(prepareBrowserDirForLaunch(sync as never, 'browser-1', dir, { platform: 'darwin' }))
      .rejects.toThrow('ECONNRESET')
    expect(await readFile(join(dir, 'Default', 'Cookies'), 'utf8')).toBe('foreign')
    await expect(access(join(dir, '.mb-cookie-quarantine'))).rejects.toThrow()
  })

  it('cross-OS stamp: cloud has no storageState (null) → still quarantines and continues', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-prep-cross-none-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Cookies'), 'foreign', 'utf8')
    await writeCookiePlatform(dir, 'linux')
    const sync = { downloadStorageState: vi.fn(async () => null), downloadBundle: vi.fn(async () => false) }

    const result = await prepareBrowserDirForLaunch(sync as never, 'browser-1', dir, { platform: 'darwin' })
    expect(result).toMatchObject({ portableAuthMode: 'inject', portableAuthRestored: false, storageState: null })
    await expect(access(join(dir, 'Default', 'Cookies'))).rejects.toThrow()
  })

  it('empty dir and unstamped profile: storageState download fails → rejects', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'mb-prep-empty-fail-'))
    const unstamped = await mkdtemp(join(tmpdir(), 'mb-prep-nostamp-fail-'))
    dirs.push(empty, unstamped)
    await mkdir(join(unstamped, 'Default'), { recursive: true })
    for (const dir of [empty, unstamped]) {
      const sync = { downloadStorageState: failingDownload(), downloadBundle: vi.fn(async () => false) }
      await expect(prepareBrowserDirForLaunch(sync as never, 'browser-1', dir, { platform: 'darwin' }))
        .rejects.toThrow('ECONNRESET')
    }
    // 没有戳记的 profile 不能在失败时被盖上本机戳记
    await expect(access(join(unstamped, '.mb-cookie-platform'))).rejects.toThrow()
  })

  it('legacy bundle that cannot be extracted → rejects instead of continuing with a partial dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mb-prep-badbundle-'))
    dirs.push(root)
    const dir = join(root, 'b1')
    const sync = {
      downloadStorageState: vi.fn(async () => null),
      downloadBundle: vi.fn(async (_id: string, dest: string) => {
        await writeFile(dest, 'not a tarball')
        return true
      }),
    }
    await expect(prepareBrowserDirForLaunch(sync as never, 'b1', dir, { platform: 'darwin' })).rejects.toThrow()
    expect(sync.downloadStorageState).not.toHaveBeenCalled()
  })
})

describe('session disk fingerprint', () => {
  const dirs: string[] = []

  afterEach(async () => {
    const { rm } = await import('node:fs/promises')
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
    vi.clearAllMocks()
  })

  it('detects session file mtime/size changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-fp-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    const sessionPath = join(dir, 'Default', 'Current Session')
    await writeFile(sessionPath, 'v1', 'utf8')

    const before = await captureSessionDiskFingerprint(dir)
    await writeFile(sessionPath, 'v2-longer', 'utf8')
    const after = await captureSessionDiskFingerprint(dir)

    expect(sessionDiskFingerprintChanged(before, after)).toBe(true)
    expect(sessionDiskFingerprintChanged(before, before)).toBe(false)
  })

  it('returns session-flushed when fingerprint changes while process still runs', async () => {
    const { isBrowserProcessRunning } = await import('./process-exit.js')
    vi.mocked(isBrowserProcessRunning).mockResolvedValue(true)

    const dir = await mkdtemp(join(tmpdir(), 'mb-session-flush-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    const sessionPath = join(dir, 'Default', 'Last Session')
    await writeFile(sessionPath, 'a', 'utf8')
    const baseline = await captureSessionDiskFingerprint(dir)

    setTimeout(() => {
      void writeFile(sessionPath, 'b', 'utf8')
    }, 80)

    const result = await waitForSessionFlushOrProcessExit(dir, {
      baseline,
      maxWaitMs: 1_500,
      pollMs: 50,
    })
    expect(result).toBe('session-flushed')
  })

  it('returns process-exited when chromium is gone', async () => {
    const { isBrowserProcessRunning } = await import('./process-exit.js')
    vi.mocked(isBrowserProcessRunning).mockResolvedValue(false)

    const dir = await mkdtemp(join(tmpdir(), 'mb-session-exit-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    const baseline = await captureSessionDiskFingerprint(dir)

    const result = await waitForSessionFlushOrProcessExit(dir, {
      baseline,
      maxWaitMs: 500,
      pollMs: 50,
    })
    expect(result).toBe('process-exited')
  })
})

describe('promoteLatestSessionFiles', () => {
  const dirs: string[] = []

  afterEach(async () => {
    const { rm } = await import('node:fs/promises')
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  it('promotes the newest Session/Tabs pair to Last Session/Last Tabs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-promote-'))
    dirs.push(dir)
    const sessions = join(dir, 'Default', 'Sessions')
    await mkdir(sessions, { recursive: true })

    const oldSession = join(sessions, 'Session_old')
    const oldTabs = join(sessions, 'Tabs_old')
    const newSession = join(sessions, 'Session_new')
    const newTabs = join(sessions, 'Tabs_new')
    await writeFile(oldSession, 'old-session', 'utf8')
    await writeFile(oldTabs, 'old-tabs', 'utf8')
    await writeFile(newSession, 'new-session', 'utf8')
    await writeFile(newTabs, 'new-tabs', 'utf8')
    await utimes(oldSession, new Date(1_000), new Date(1_000))
    await utimes(oldTabs, new Date(1_000), new Date(1_000))

    expect(await promoteLatestSessionFiles(dir)).toBe(true)
    expect(await readFile(join(dir, 'Default', 'Last Session'), 'utf8')).toBe('new-session')
    expect(await readFile(join(dir, 'Default', 'Last Tabs'), 'utf8')).toBe('new-tabs')
  })

  it('returns false when there is no saved session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-promote-empty-'))
    dirs.push(dir)
    await mkdir(join(dir, 'Default'), { recursive: true })
    expect(await promoteLatestSessionFiles(dir)).toBe(false)
  })
})
