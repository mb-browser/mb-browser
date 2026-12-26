import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decryptFile, encryptFile } from './crypto.js'

/** `.enc` 不再原地截断覆盖——回写中途失败 / 崩溃时旧密文必须完好。 */
let root: string
const key = randomBytes(32)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-package-crypto-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('encryptFile', () => {
  it('a failed overwrite leaves the previous ciphertext intact and no temp file', async () => {
    const plain = join(root, 'plain')
    const enc = join(root, 'out', 'file.enc')
    await writeFile(plain, 'version-1')
    await encryptFile({ inputPath: plain, outputPath: enc, key, aad: 'a' })

    // 源文件读取失败（代表回写中途的任何错误）
    await expect(encryptFile({ inputPath: join(root, 'missing'), outputPath: enc, key, aad: 'a', overwrite: true }))
      .rejects.toThrow()

    const restored = join(root, 'restored')
    await decryptFile({ inputPath: enc, outputPath: restored, key, aad: 'a' })
    expect(await readFile(restored, 'utf8')).toBe('version-1')
    expect(await readdir(join(root, 'out'))).toEqual(['file.enc'])
  })

  it('overwrite replaces the ciphertext; without overwrite an existing file is refused', async () => {
    const plain = join(root, 'plain')
    const enc = join(root, 'file.enc')
    await writeFile(plain, 'version-1')
    await encryptFile({ inputPath: plain, outputPath: enc, key, aad: 'a' })
    await writeFile(plain, 'version-2')
    await expect(encryptFile({ inputPath: plain, outputPath: enc, key, aad: 'a' })).rejects.toMatchObject({ code: 'EEXIST' })

    await encryptFile({ inputPath: plain, outputPath: enc, key, aad: 'a', overwrite: true })
    const restored = join(root, 'restored')
    await decryptFile({ inputPath: enc, outputPath: restored, key, aad: 'a' })
    expect(await readFile(restored, 'utf8')).toBe('version-2')
  })
})
