import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearPlaintextPayload,
  decryptPayload,
  encryptPayload,
  readPayloadIndex,
  syncPayload,
} from './payload.js'

let root: string
let dataRoot: string
const key = randomBytes(32)

async function write(relativePath: string, content: string | Buffer): Promise<void> {
  const path = join(dataRoot, ...relativePath.split('/'))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

async function read(relativePath: string): Promise<string> {
  return readFile(join(dataRoot, ...relativePath.split('/')), 'utf8')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-package-payload-'))
  dataRoot = join(root, 'data')
  await write('browsers/b1/Default/Preferences', '{"profile":{"exit_type":"Normal"}}')
  await write('browsers/b1/Default/Cookies', Buffer.from([1, 2, 3, 4, 5]))
  await write('browsers/b1/Default/empty', '')
  await write('.mb-extensions/abc/manifest.json', '{"manifest_version":3}')
  await write('auth/storage-state.json', '{"cookies":[]}')
  await write('launch/config.json', '{"format":1}')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('encrypted payload', () => {
  it('encrypts, indexes and decrypts every payload file', async () => {
    const written = await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
    expect(written.fileCount).toBe(6)
    expect(written.ciphertextBytes).toBeGreaterThan(written.plaintextBytes)

    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/b1/Default/empty')
    expect(index.files.map(file => file.path)).toContain('launch/config.json')

    await clearPlaintextPayload(dataRoot)
    const decrypted = await decryptPayload({ dataRoot, key, index })
    expect(decrypted.fileCount).toBe(6)
    expect(await read('browsers/b1/Default/Preferences')).toContain('Normal')
    expect(await read('auth/storage-state.json')).toBe('{"cookies":[]}')
    expect(await read('browsers/b1/Default/empty')).toBe('')
  })

  it('rejects a tampered ciphertext', async () => {
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    const target = join(dataRoot, '.payload/files/launch/config.json.enc')
    const bytes = await readFile(target)
    bytes[bytes.byteLength - 20] ^= 0xff
    await writeFile(target, bytes)

    await clearPlaintextPayload(dataRoot)
    await expect(decryptPayload({ dataRoot, key, index })).rejects.toThrow()
  })

  it('binds ciphertext to its relative path (AAD swap is rejected)', async () => {
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    const source = join(dataRoot, '.payload/files/.mb-extensions/abc/manifest.json.enc')
    const target = join(dataRoot, '.payload/files/launch/config.json.enc')
    await writeFile(target, await readFile(source))

    await clearPlaintextPayload(dataRoot)
    await expect(decryptPayload({ dataRoot, key, index })).rejects.toThrow()
  })

  it('syncs changed, added and removed files incrementally', async () => {
    const written = await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
    await clearPlaintextPayload(dataRoot)
    await decryptPayload({ dataRoot, key, index: written.index })

    await write('browsers/b1/Default/Preferences', '{"profile":{"exit_type":"Crashed"}}')
    await write('browsers/b1/Default/History', 'history')
    await rm(join(dataRoot, 'auth/storage-state.json'))
    await writeFile(join(dataRoot, 'browsers/b1/Default/stable.txt'), 'stable')

    const first = await syncPayload({
      dataRoot,
      key,
      index: written.index,
      packageId: 'pkg-1',
    })
    expect(first.added).toBe(2)
    expect(first.changed).toBe(1)
    expect(first.removed).toBe(1)

    const second = await syncPayload({
      dataRoot,
      key,
      index: first.index,
      packageId: 'pkg-1',
    })
    expect(second.added).toBe(0)
    expect(second.changed).toBe(0)
    expect(second.removed).toBe(0)

    await clearPlaintextPayload(dataRoot)
    const decrypted = await decryptPayload({ dataRoot, key, index: second.index })
    expect(decrypted.fileCount).toBe(7)
    expect(await read('browsers/b1/Default/Preferences')).toContain('Crashed')
    expect(await read('browsers/b1/Default/History')).toBe('history')
    await expect(read('auth/storage-state.json')).rejects.toThrow()
  })

  it('does not include .payload itself when rescanning', async () => {
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.some(file => file.path.includes('.payload'))).toBe(false)
  })
})