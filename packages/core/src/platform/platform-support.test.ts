import { describe, expect, it } from 'vitest'
import { evaluatePlatformSupport, parseOsRelease } from './platform-support.js'

const UBUNTU_OS_RELEASE = `PRETTY_NAME="Ubuntu 24.04 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
ID=ubuntu
ID_LIKE=debian
HOME_URL="https://www.ubuntu.com/"
`

const MINT_OS_RELEASE = `NAME="Linux Mint"
ID=linuxmint
ID_LIKE="debian ubuntu"
`

const DEBIAN_OS_RELEASE = `PRETTY_NAME="Debian GNU/Linux 12"
NAME="Debian GNU/Linux"
ID=debian
ID_LIKE=debian
`

describe('parseOsRelease', () => {
  it('extracts ID and ID_LIKE with quotes stripped', () => {
    expect(parseOsRelease(UBUNTU_OS_RELEASE)).toEqual({ id: 'ubuntu', idLike: ['debian'] })
    expect(parseOsRelease(MINT_OS_RELEASE)).toEqual({ id: 'linuxmint', idLike: ['debian', 'ubuntu'] })
  })

  it('skips comments and malformed lines', () => {
    expect(parseOsRelease('# comment\nID=ubuntu\nbroken-line\n=oops\n')).toEqual({ id: 'ubuntu', idLike: [] })
  })

  it('returns null for empty or ID-less text', () => {
    expect(parseOsRelease('')).toBeNull()
    expect(parseOsRelease('PRETTY_NAME=Test')).toBeNull()
    expect(parseOsRelease(null)).toBeNull()
    expect(parseOsRelease(undefined)).toBeNull()
  })
})

describe('evaluatePlatformSupport', () => {
  it('accepts the four supported targets', () => {
    expect(evaluatePlatformSupport({ platform: 'darwin', arch: 'arm64' })).toEqual({
      supported: true,
      target: 'darwin-arm64',
    })
    expect(evaluatePlatformSupport({ platform: 'win32', arch: 'x64' })).toEqual({
      supported: true,
      target: 'win-x64',
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'x64', osReleaseText: UBUNTU_OS_RELEASE })).toEqual({
      supported: true,
      target: 'linux-x64-ubuntu',
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'arm64', osReleaseText: UBUNTU_OS_RELEASE })).toEqual({
      supported: true,
      target: 'linux-arm64-ubuntu',
    })
  })

  it('accepts Ubuntu derivatives via ID_LIKE on both architectures', () => {
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'x64', osReleaseText: MINT_OS_RELEASE })).toEqual({
      supported: true,
      target: 'linux-x64-ubuntu',
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'arm64', osReleaseText: MINT_OS_RELEASE })).toEqual({
      supported: true,
      target: 'linux-arm64-ubuntu',
    })
  })

  it('rejects Intel Mac', () => {
    expect(evaluatePlatformSupport({ platform: 'darwin', arch: 'x64' })).toMatchObject({
      supported: false,
      reason: 'intel-mac',
    })
  })

  it('rejects Windows ARM64', () => {
    expect(evaluatePlatformSupport({ platform: 'win32', arch: 'arm64' })).toMatchObject({
      supported: false,
      reason: 'win-arm64',
    })
  })

  it('rejects non-Ubuntu distros and reports the distro id', () => {
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'x64', osReleaseText: DEBIAN_OS_RELEASE })).toMatchObject({
      supported: false,
      reason: 'non-ubuntu-distro',
      distroId: 'debian',
      distroLike: ['debian'],
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'arm64', osReleaseText: DEBIAN_OS_RELEASE })).toMatchObject({
      supported: false,
      reason: 'non-ubuntu-distro',
      distroId: 'debian',
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'x64', osReleaseText: 'ID=fedora\n' })).toMatchObject({
      supported: false,
      reason: 'non-ubuntu-distro',
    })
  })

  it('rejects Linux when os-release is unavailable', () => {
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'x64', osReleaseText: null })).toMatchObject({
      supported: false,
      reason: 'os-release-unavailable',
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'arm64', osReleaseText: '' })).toMatchObject({
      supported: false,
      reason: 'os-release-unavailable',
    })
  })

  it('rejects unknown platforms and arches', () => {
    expect(evaluatePlatformSupport({ platform: 'freebsd', arch: 'x64' })).toMatchObject({
      supported: false,
      reason: 'unsupported-platform',
    })
    expect(evaluatePlatformSupport({ platform: 'win32', arch: 'ia32' })).toMatchObject({
      supported: false,
      reason: 'unsupported-platform',
    })
    expect(evaluatePlatformSupport({ platform: 'darwin', arch: 'ia32' })).toMatchObject({
      supported: false,
      reason: 'unsupported-platform',
    })
    expect(evaluatePlatformSupport({ platform: 'linux', arch: 'riscv64', osReleaseText: UBUNTU_OS_RELEASE })).toMatchObject({
      supported: false,
      reason: 'unsupported-platform',
    })
  })
})
