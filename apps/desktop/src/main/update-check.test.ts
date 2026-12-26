import { describe, expect, it, vi } from 'vitest'
import { checkForUpdate } from './update-check'

vi.mock('electron', () => ({
  app: { getVersion: () => '0.2.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  net: { fetch: vi.fn() },
  shell: { openExternal: vi.fn() },
  ipcMain: { handle: vi.fn() },
}))
vi.mock('./settings-store.js', () => ({ getSettings: () => ({}), updateSettings: vi.fn() }))
vi.mock('./ipc/secure-handle.js', () => ({ secureHandle: vi.fn() }))

const repo = 'acme/app'
const release = { tag_name: '0.2.1', html_url: 'https://github.com/acme/app/releases/tag/0.2.1' }

describe('checkForUpdate', () => {
  it('queries the latest release of the configured repo', async () => {
    const fetchJson = vi.fn().mockResolvedValue(release)
    await expect(checkForUpdate({ repo, currentVersion: '0.2.0', fetchJson }))
      .resolves.toEqual({ version: '0.2.1', url: 'https://github.com/acme/app/releases/tag/0.2.1' })
    expect(fetchJson).toHaveBeenCalledWith('https://api.github.com/repos/acme/app/releases/latest')
  })

  it('stays quiet when up to date or the version was dismissed', async () => {
    const fetchJson = vi.fn().mockResolvedValue(release)
    await expect(checkForUpdate({ repo, currentVersion: '0.2.1', fetchJson })).resolves.toBeNull()
    await expect(checkForUpdate({ repo, currentVersion: '0.2.0', dismissedVersion: '0.2.1', fetchJson })).resolves.toBeNull()
  })

  it('treats network errors as no update', async () => {
    const fetchJson = vi.fn().mockRejectedValue(new Error('offline'))
    await expect(checkForUpdate({ repo, currentVersion: '0.2.0', fetchJson })).resolves.toBeNull()
  })
})
