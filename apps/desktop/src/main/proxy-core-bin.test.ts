import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getAppPath: () => '/nonexistent' },
}))

const { inspectProxyCoreBinary } = await import('./proxy-core-bin')

const BIN_NAME = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo'
const PLATFORM_KEY = `${process.platform}-${process.arch}`

describe('inspectProxyCoreBinary', () => {
  let root: string
  let originalResourcesPath: string
  let originalOverride: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mb-proxy-core-bin-'))
    mkdirSync(join(root, 'proxy-core'))
    originalResourcesPath = process.resourcesPath
    originalOverride = process.env.MB_PROXY_CORE_BIN
    delete process.env.MB_PROXY_CORE_BIN
    Object.defineProperty(process, 'resourcesPath', { value: root, configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true })
    if (originalOverride === undefined)
      delete process.env.MB_PROXY_CORE_BIN
    else
      process.env.MB_PROXY_CORE_BIN = originalOverride
    rmSync(root, { recursive: true, force: true })
  })

  function writeBinary(content: string): string {
    const path = join(root, 'proxy-core', BIN_NAME)
    writeFileSync(path, content)
    return path
  }

  function writeLock(assets: Record<string, { binarySha256: string, binarySize?: number }>): void {
    writeFileSync(join(root, 'proxy-core', 'proxy-core.lock.json'), JSON.stringify({ version: 'v1.19.0', assets }))
  }

  const sha = (content: string) => createHash('sha256').update(content).digest('hex')

  it('reports ok with the pinned version when the binary matches the lock', () => {
    const path = writeBinary('good-binary')
    writeLock({ [PLATFORM_KEY]: { binarySha256: sha('good-binary'), binarySize: 11 } })
    expect(inspectProxyCoreBinary()).toEqual({ id: 'proxy_core', state: 'ok', version: 'v1.19.0', path })
  })

  it('reports missing when no candidate binary exists', () => {
    const status = inspectProxyCoreBinary()
    expect(status.state).toBe('missing')
    expect(status.reason).toBe('file_missing')
    expect(status.path).toBeNull()
  })

  it('reports mismatch on sha256 difference', () => {
    writeBinary('tampered')
    writeLock({ [PLATFORM_KEY]: { binarySha256: sha('original') } })
    const status = inspectProxyCoreBinary()
    expect(status).toMatchObject({ state: 'mismatch', reason: 'sha256_mismatch' })
    expect(status.detail).toMatch(/sha256 mismatch/)
  })

  it('reports mismatch on size difference before hashing', () => {
    writeBinary('short')
    writeLock({ [PLATFORM_KEY]: { binarySha256: sha('short'), binarySize: 999 } })
    expect(inspectProxyCoreBinary()).toMatchObject({ state: 'mismatch', reason: 'size_mismatch' })
  })

  it('reports mismatch when the lock is missing or unreadable', () => {
    writeBinary('x')
    expect(inspectProxyCoreBinary()).toMatchObject({ state: 'mismatch', reason: 'lock_missing' })
    writeFileSync(join(root, 'proxy-core', 'proxy-core.lock.json'), '{not json')
    expect(inspectProxyCoreBinary()).toMatchObject({ state: 'mismatch', reason: 'lock_invalid' })
  })

  it('reports unsupported when the lock has no entry for this platform', () => {
    writeBinary('x')
    writeLock({ 'plan9-mips': { binarySha256: sha('x') } })
    expect(inspectProxyCoreBinary()).toMatchObject({ state: 'unsupported', reason: 'platform_unsupported' })
  })

  it('flags the development override as unverified', () => {
    const path = writeBinary('custom')
    process.env.MB_PROXY_CORE_BIN = path
    expect(inspectProxyCoreBinary()).toMatchObject({ state: 'ok', reason: 'override_unverified', path })
  })
})
