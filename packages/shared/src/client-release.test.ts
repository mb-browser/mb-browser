import { describe, expect, it } from 'vitest'
import { compareVersions, latestReleaseApiUrl, parseLatestRelease, parseReleasesRepo, releasePageUrl, repoPageUrl, resolveDownloadsRepo, shouldNotifyUpdate, SOURCE_REPO } from './client-release.js'

describe('parseReleasesRepo', () => {
  it('accepts owner/name', () => {
    expect(parseReleasesRepo('mb-browser/mb-browser')).toBe('mb-browser/mb-browser')
    expect(parseReleasesRepo('  acme/app.desktop_1 ')).toBe('acme/app.desktop_1')
  })

  it('rejects anything else', () => {
    for (const raw of [undefined, null, '', 'acme', 'acme/app/extra', 'https://github.com/acme/app', 'acme/..', '-acme/app'])
      expect(parseReleasesRepo(raw)).toBeNull()
  })

  it('builds GitHub URLs', () => {
    expect(releasePageUrl('acme/app')).toBe('https://github.com/acme/app/releases/latest')
    expect(latestReleaseApiUrl('acme/app')).toBe('https://api.github.com/repos/acme/app/releases/latest')
  })
})

describe('resolveDownloadsRepo', () => {
  it('defaults to the upstream repository when unset', () => {
    for (const raw of [undefined, null, '', '  '])
      expect(resolveDownloadsRepo(raw)).toBe(SOURCE_REPO)
    expect(repoPageUrl(SOURCE_REPO)).toBe('https://github.com/mb-browser/mb-browser')
  })

  it('can be switched off or pointed at a fork', () => {
    for (const raw of ['off', 'OFF', 'none', 'false', '0'])
      expect(resolveDownloadsRepo(raw)).toBeNull()
    expect(resolveDownloadsRepo('acme/app')).toBe('acme/app')
    expect(resolveDownloadsRepo('not a repo')).toBeNull()
  })
})

describe('compareVersions', () => {
  it('orders semantic versions numerically', () => {
    expect(compareVersions('0.2.1', '0.2.0')).toBe(1)
    expect(compareVersions('0.2.0', '0.10.0')).toBe(-1)
    expect(compareVersions('v1.0.0', '1.0.0')).toBe(0)
  })

  it('treats a release as newer than its prerelease', () => {
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBe(1)
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1)
  })

  it('returns null for unparseable input', () => {
    expect(compareVersions('latest', '1.0.0')).toBeNull()
    expect(compareVersions('1.0', '1.0.0')).toBeNull()
  })
})

describe('parseLatestRelease', () => {
  const repo = 'acme/app'

  it('reads the tag and release page', () => {
    expect(parseLatestRelease(repo, { tag_name: '0.2.1', html_url: 'https://github.com/acme/app/releases/tag/0.2.1' }))
      .toEqual({ version: '0.2.1', url: 'https://github.com/acme/app/releases/tag/0.2.1' })
    expect(parseLatestRelease(repo, { tag_name: 'v1.2.3' })?.version).toBe('1.2.3')
  })

  it('never returns a link outside the repo releases', () => {
    expect(parseLatestRelease(repo, { tag_name: '0.2.1', html_url: 'https://evil.example/download' })?.url)
      .toBe('https://github.com/acme/app/releases/latest')
  })

  it('ignores drafts, prereleases and malformed bodies', () => {
    expect(parseLatestRelease(repo, { tag_name: '0.3.0', draft: true })).toBeNull()
    expect(parseLatestRelease(repo, { tag_name: '0.3.0', prerelease: true })).toBeNull()
    expect(parseLatestRelease(repo, { tag_name: '0.3.0-rc.1' })).toBeNull()
    expect(parseLatestRelease(repo, { message: 'Not Found' })).toBeNull()
    expect(parseLatestRelease(repo, null)).toBeNull()
  })
})

describe('shouldNotifyUpdate', () => {
  const latest = { version: '0.2.1', url: 'https://github.com/acme/app/releases/tag/0.2.1' }

  it('notifies only when the release is newer', () => {
    expect(shouldNotifyUpdate('0.2.0', latest)).toBe(true)
    expect(shouldNotifyUpdate('0.2.1', latest)).toBe(false)
    expect(shouldNotifyUpdate('0.3.0', latest)).toBe(false)
    expect(shouldNotifyUpdate('0.2.0', null)).toBe(false)
  })

  it('stays quiet for a dismissed version but not for a newer one', () => {
    expect(shouldNotifyUpdate('0.2.0', latest, '0.2.1')).toBe(false)
    expect(shouldNotifyUpdate('0.2.0', { ...latest, version: '0.2.2' }, '0.2.1')).toBe(true)
  })
})
