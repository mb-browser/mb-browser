import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserContext } from 'playwright-core'
import type { BrowserLauncher } from '../browser/browser-launcher.js'
import type { BrowserPackageManifestV1 } from '@mb-browser/shared'

/**
 * 断电与 Windows 文件占用在 Linux 上造不出来，这里只验证「走了哪条路径、顺序对不对」：
 * - 回写的 `.enc` 与索引在 sealed 标记之前 fsync；
 * - 解密、索引、标记的 rename 都经过带重试的 `renameWithRetry`。
 */
const io = vi.hoisted(() => ({
  calls: [] as string[],
  /** 非空时：下一次 rename 到匹配路径先失败一次（模拟 Windows 上目标被短暂占用）。 */
  failRenameOnce: null as RegExp | null,
}))

vi.mock('../fs/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs/atomic-write.js')>()
  const { rename } = await import('node:fs/promises')
  const renameWithRetry: typeof actual.renameWithRetry = (from, to, options = {}) => {
    io.calls.push(`rename:${to}`)
    return actual.renameWithRetry(from, to, {
      ...options,
      platform: 'win32',
      delayMs: 1,
      rename: async (a, b) => {
        if (io.failRenameOnce?.test(b)) {
          io.failRenameOnce = null
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
        }
        await rename(a, b)
      },
    })
  }
  return {
    ...actual,
    renameWithRetry,
    fsyncFile: async (path: string) => {
      io.calls.push(`fsync:${path}`)
      await actual.fsyncFile(path)
    },
    fsyncDir: async (dir: string) => {
      io.calls.push(`fsyncDir:${dir}`)
      await actual.fsyncDir(dir)
    },
    writeFileAtomic: async (target: string, data: string | Uint8Array, options?: { mode?: number }) => {
      io.calls.push(`atomic:${target}:${typeof data === 'string' ? data.trim() : '<bytes>'}`)
      await actual.writeFileAtomic(target, data, options)
    },
  }
})

const { decryptFile, encryptFile } = await import('./crypto.js')
const { encryptPayload, readPayloadIndex } = await import('./payload.js')
const { openPackageBrowser } = await import('./launch.js')
const { writeBrowserPackageLicenseKey, writeBrowserPackageManifest } = await import('./manifest.js')

let root: string
let dataRoot: string
const key = randomBytes(32)

function manifest(): BrowserPackageManifestV1 {
  return {
    format: 1,
    packageId: 'pkg-1',
    browserId: 'browser-1',
    browserName: 'Test',
    createdAt: '2026-12-09T00:00:00.000Z',
    source: { platform: 'win32', machineId: 'source-machine', appVersion: '0.1.0', chromiumVersion: null },
    license: {
      id: 'lic-1',
      serverUrl: 'https://api.example.test',
      maxLaunches: 10,
      expiresAt: '2099-01-01T00:00:00.000Z',
      mode: 'strict',
      leaseSeconds: 300,
      leaseLaunches: 1,
    },
    payload: { algorithm: 'aes-256-gcm', indexFile: 'data/.payload/index.json.enc', fileCount: 0, plaintextBytes: 0, ciphertextBytes: 0 },
    runtime: { cloakbrowser: null, proxyCore: null },
    requirements: { proxyCore: false },
    install: { pinned: true },
  }
}

async function write(relativePath: string, content: string): Promise<void> {
  const path = join(dataRoot, ...relativePath.split('/'))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

function fakeLauncher(): BrowserLauncher {
  return {
    async launch() {
      const events = new EventEmitter()
      return {
        context: events as unknown as BrowserContext,
        pid: null,
        watchShutdown: () => () => {},
        async close() {
          events.emit('close')
        },
      }
    },
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-package-durability-'))
  dataRoot = join(root, 'data')
  await write('browsers/browser-1/Default/Preferences', JSON.stringify({ profile: { exit_type: 'Normal' } }))
  await write('browsers/browser-1/.mb-profile-format', '1\n')
  await write('launch/config.json', JSON.stringify({
    format: 1,
    launch: { userAgent: 'Test UA', timezone: 'UTC', locale: 'en-US' },
    proxyProfile: null,
    extensionDirs: [],
    sourcePlatform: 'win32',
    sourceMachineId: 'source-machine',
  }))
  await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
  await writeBrowserPackageManifest({ packageRoot: root, manifest: manifest() })
  await writeBrowserPackageLicenseKey(root, 'mbl_test')
  io.calls.length = 0
  io.failRenameOnce = null
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('write-back is flushed before the sealed marker', () => {
  it('fsyncs every rewritten .enc and the index, then writes sealed, then clears plaintext', async () => {
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher(),
      licenseOverride: { dek: key },
    })
    await write('browsers/browser-1/Default/History', 'new history')
    io.calls.length = 0
    await handle.close()

    const at = (pattern: RegExp): number => io.calls.findIndex(call => pattern.test(call))
    const encFsync = at(/^fsync:.*History\.enc\.[0-9a-f]+\.tmp$/)
    const encRename = at(/^rename:.*History\.enc$/)
    const dirFsync = at(/^fsyncDir:.*[\\/]\.payload[\\/]files[\\/]browsers[\\/]browser-1[\\/]Default$/)
    const indexWrite = at(/^atomic:.*index\.json\.enc:/)
    const sealed = at(/^atomic:.*\.mb-run:\{"phase":"sealed"\}$/)
    expect(encFsync).toBeGreaterThanOrEqual(0)
    expect(encRename).toBeGreaterThan(encFsync)
    expect(dirFsync).toBeGreaterThan(encRename)
    expect(indexWrite).toBeGreaterThan(encRename)
    expect(sealed).toBeGreaterThan(indexWrite)
    expect(sealed).toBeGreaterThan(dirFsync)
    // 明文是在 sealed 之后才清的：此刻已不存在
    await expect(readFile(join(dataRoot, 'browsers/browser-1/Default/History'))).rejects.toThrow()
  })

  it('export does not pay for per-file fsync', async () => {
    await rm(join(dataRoot, '.payload'), { recursive: true, force: true })
    io.calls.length = 0
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
    expect(io.calls.filter(call => call.startsWith('fsync:'))).toEqual([])
  })
})

describe('decrypt path retries a transiently blocked rename', () => {
  it('decryptFile survives one EPERM on the final rename', async () => {
    const plain = join(root, 'plain.txt')
    const enc = join(root, 'plain.txt.enc')
    const out = join(root, 'out.txt')
    await writeFile(plain, 'hello')
    await encryptFile({ inputPath: plain, outputPath: enc, key, aad: 'plain.txt' })
    io.failRenameOnce = /out\.txt$/
    await decryptFile({ inputPath: enc, outputPath: out, key, aad: 'plain.txt' })
    expect(io.failRenameOnce).toBeNull()
    expect(await readFile(out, 'utf8')).toBe('hello')
  })

  it('the payload index and the run marker go through writeFileAtomic (fsync + retried rename)', async () => {
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher(),
      licenseOverride: { dek: key },
    })
    // 解密出的每个文件都经过 renameWithRetry
    expect(io.calls.some(call => /^rename:.*[\\/]launch[\\/]config\.json$/.test(call))).toBe(true)
    expect(io.calls.some(call => /^atomic:.*\.mb-run:\{"phase":"running"/.test(call))).toBe(true)
    await write('browsers/browser-1/Default/History', 'new history')
    await handle.close()
    expect(io.calls.some(call => /^atomic:.*index\.json\.enc:/.test(call))).toBe(true)
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/History')
  })
})
