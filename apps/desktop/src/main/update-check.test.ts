import { describe, expect, it, vi } from 'vitest'
import { aboutLinkUrl, checkForUpdate, clearClientUpgradeRequired, noteClientUpgradeRequired } from './update-check'

const sent = vi.hoisted(() => [] as Array<[string, unknown]>)

vi.mock('electron', () => ({
  app: { getVersion: () => '0.2.0', isPackaged: false },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push([channel, payload]) },
    }],
  },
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

describe('client upgrade required notice', () => {
  it('is raised once for errors carrying the code and cleared after switching servers', () => {
    sent.length = 0
    noteClientUpgradeRequired(new Error('offline'))
    expect(sent).toEqual([])
    noteClientUpgradeRequired(Object.assign(new Error('API 426'), { code: 'client_upgrade_required' }))
    noteClientUpgradeRequired({ code: 'client_upgrade_required' })
    expect(sent).toEqual([['update:required', { currentVersion: '0.2.0', canDownload: false }]])
    clearClientUpgradeRequired()
    clearClientUpgradeRequired()
    expect(sent.at(-1)).toEqual(['update:required', null])
    expect(sent).toHaveLength(2)
    // 新服务器再次要求升级：重新提示
    noteClientUpgradeRequired({ code: 'client_upgrade_required' })
    expect(sent).toHaveLength(3)
  })
})

describe('aboutLinkUrl', () => {
  it('maps link kinds to fixed GitHub pages and rejects anything else', () => {
    expect(aboutLinkUrl('source')).toBe('https://github.com/mb-browser/mb-browser')
    // 测试环境没有 VITE_RELEASES_REPO：版本发布页回落到上游仓库
    expect(aboutLinkUrl('releases')).toBe('https://github.com/mb-browser/mb-browser/releases/latest')
    for (const link of ['https://evil.example', 'file:///etc/passwd', undefined, 42])
      expect(aboutLinkUrl(link)).toBeNull()
  })
})
