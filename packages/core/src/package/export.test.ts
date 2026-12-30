import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BrowserContext } from 'playwright-core'
import type { BrowserLauncher, BrowserSession } from '../browser/browser-launcher.js'
import { buildBrowserPackage } from './export.js'
import { openPackageBrowser } from './launch.js'
import { readPayloadIndex } from './payload.js'

let root: string
let sourceRoot: string
let packageRoot: string
const key = randomBytes(32)
const extensionSha = 'a'.repeat(64)

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

function fakeLauncher() {
  const events = new EventEmitter()
  const launches: Array<{ storageState: unknown, config: unknown }> = []
  const launcher: BrowserLauncher = {
    async launch(options) {
      launches.push({ storageState: options.storageState, config: options.config })
      const session: BrowserSession = {
        context: events as unknown as BrowserContext,
        pid: null,
        watchShutdown() {
          return () => {}
        },
        async close() {
          events.emit('close')
        },
      }
      return session
    },
  }
  return { launcher, launches }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-package-export-'))
  sourceRoot = join(root, 'source')
  packageRoot = join(root, 'package')
  await write(join(sourceRoot, 'browsers/browser-1/Default/Preferences'), JSON.stringify({
    profile: { exit_type: 'Normal' },
  }))
  await write(join(sourceRoot, 'browsers/browser-1/.mb-profile-format'), '1\n')
  await write(join(sourceRoot, 'browsers/browser-1/Default/Cookies'), 'encrypted-cookies')
  await write(join(sourceRoot, 'browsers/browser-1/Default/Cache/data_0'), 'cache-should-be-excluded')
  await write(join(sourceRoot, 'extensions', extensionSha, 'manifest.json'), '{"manifest_version":3}')
  await write(join(sourceRoot, 'extensions', extensionSha, '.mb-ext-ok'), extensionSha)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('buildBrowserPackage', () => {
  it('copies the profile, excludes caches, encrypts, and can be opened again', async () => {
    const result = await buildBrowserPackage({
      packageRoot,
      browser: {
        id: 'browser-1',
        name: 'Test Browser',
        platform: 'win32',
        chromiumVersion: '146.0.7680.177.5',
      },
      license: {
        id: 'lic-1',
        serverUrl: 'https://api.example.test',
        maxLaunches: 10,
        expiresAt: '2099-01-01T00:00:00.000Z',
        mode: 'strict',
        leaseSeconds: 300,
        leaseLaunches: 1,
      },
      licenseKey: 'mbl_test',
      dek: key,
      sourceBrowserDir: join(sourceRoot, 'browsers/browser-1'),
      extensions: [{ sha256: extensionSha, dir: join(sourceRoot, 'extensions', extensionSha) }],
      storageState: { cookies: [{ name: 'sid', value: 'x', domain: 'example.test', path: '/' }] },
      launchConfig: {
        format: 1,
        launch: { userAgent: 'Test UA', timezone: 'UTC', locale: 'en-US' },
        proxyProfile: null,
        extensionDirs: [`.mb-extensions/${extensionSha}`],
        sourcePlatform: 'win32',
        sourceMachineId: 'source-machine',
      },
      runtime: { cloakbrowser: null, proxyCore: null },
      appVersion: '0.1.0',
      sourceMachineId: 'source-machine',
      packageId: 'pkg-1',
    })

    expect(result.manifest.payload.fileCount).toBeGreaterThan(0)
    // 不用代理内核的包：manifest 明示，组装与启动预检据此放行
    expect(result.manifest.requirements).toEqual({ proxyCore: false })
    // 导出后本地明文 staging 必须清掉
    await expect(readFile(join(packageRoot, 'data/browsers/browser-1/Default/Preferences'), 'utf8'))
      .rejects.toThrow()
    await expect(readFile(join(packageRoot, 'data/launch/config.json'), 'utf8')).rejects.toThrow()

    const index = await readPayloadIndex({ dataRoot: join(packageRoot, 'data'), key, packageId: 'pkg-1' })
    const paths = index.files.map(file => file.path)
    expect(paths).toContain('browsers/browser-1/Default/Preferences')
    expect(paths).toContain(`.mb-extensions/${extensionSha}/manifest.json`)
    expect(paths).toContain('auth/storage-state.json')
    expect(paths.some(path => path.includes('/Cache/'))).toBe(false)

    const { launcher, launches } = fakeLauncher()
    const handle = await openPackageBrowser({
      packageRoot,
      publicKey: '',
      machineHash: 'machine-a',
      launcher,
      licenseOverride: { dek: key },
    })
    expect(launches[0]!.storageState).toMatchObject({ cookies: expect.any(Array) })
    expect((launches[0]!.config as { extensionDirs: string[] }).extensionDirs[0]!.replace(/\\/g, '/'))
      .toContain(`.mb-extensions/${extensionSha}`)
    await handle.close()

    // 重新解密后配置与扩展仍在
    const again = await readPayloadIndex({ dataRoot: join(packageRoot, 'data'), key, packageId: 'pkg-1' })
    expect(again.files.map(file => file.path)).toContain('launch/config.json')
  })

  it('refuses a non-empty package root', async () => {
    await write(join(packageRoot, 'existing.txt'), 'x')
    await expect(buildBrowserPackage({
      packageRoot,
      browser: { id: 'browser-1', name: 'Test', platform: 'win32' },
      license: {
        id: 'lic-1',
        serverUrl: 'https://api.example.test',
        maxLaunches: 1,
        expiresAt: null,
        mode: 'strict',
        leaseSeconds: 300,
        leaseLaunches: 1,
      },
      licenseKey: 'mbl_test',
      dek: key,
      sourceBrowserDir: join(sourceRoot, 'browsers/browser-1'),
      extensions: [],
      storageState: null,
      launchConfig: {
        format: 1,
        launch: {},
        proxyProfile: null,
        extensionDirs: [],
        sourcePlatform: 'win32',
        sourceMachineId: 'source-machine',
      },
      appVersion: '0.1.0',
      sourceMachineId: 'source-machine',
    })).rejects.toMatchObject({ code: 'package_root_not_empty' })
  })
})