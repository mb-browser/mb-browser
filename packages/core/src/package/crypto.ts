import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fsyncFile, renameWithRetry } from '../fs/atomic-write.js'

/**
 * ADR-022：导出包 payload 的按文件加密。
 * 文件格式：`MBE1` + version(1) + nonce(12) + ciphertext + tag(16)。
 * AAD 绑定相对路径，防止把 A 文件挪到 B 路径后仍能解密。
 */

const MAGIC = Buffer.from('MBE1', 'ascii')
const VERSION = 1
const HEADER_BYTES = MAGIC.byteLength + 1 + 12
const TAG_BYTES = 16
export const PAYLOAD_INDEX_AAD = 'payload/index.json'

export interface EncryptedFileStats {
  plaintextBytes: number
  ciphertextBytes: number
  plaintextSha256: string
}

export interface DecryptedFileStats {
  plaintextBytes: number
  plaintextSha256: string
}

export function payloadFileAad(relativePath: string): string {
  return relativePath.replace(/\\/g, '/')
}

function headerFor(nonce: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES)
  MAGIC.copy(header, 0)
  header.writeUInt8(VERSION, MAGIC.byteLength)
  nonce.copy(header, MAGIC.byteLength + 1)
  return header
}

function parseHeader(header: Buffer): { nonce: Buffer } {
  if (header.byteLength !== HEADER_BYTES)
    throw new Error('encrypted payload header is truncated')
  if (!header.subarray(0, MAGIC.byteLength).equals(MAGIC))
    throw new Error('encrypted payload magic mismatch')
  if (header.readUInt8(MAGIC.byteLength) !== VERSION)
    throw new Error('encrypted payload version is not supported')
  return { nonce: header.subarray(MAGIC.byteLength + 1, HEADER_BYTES) }
}

export async function encryptFile(input: {
  inputPath: string
  outputPath: string
  key: Buffer
  aad: string
  /** 同步/恢复时允许覆盖已有密文；新建 payload 默认 fail-closed。 */
  overwrite?: boolean
  /**
   * rename 之前把密文刷盘。回写后会删明文，密文是唯一副本时才需要；
   * 导出时明文源还在，不为每个文件付一次 fsync。目录项由调用方按目录统一刷。
   */
  durable?: boolean
}): Promise<EncryptedFileStats> {
  if (input.key.byteLength !== 32)
    throw new Error('payload key must be 32 bytes')

  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', input.key, nonce)
  cipher.setAAD(Buffer.from(input.aad, 'utf8'))

  const hash = createHash('sha256')
  let plaintextBytes = 0

  await mkdir(dirname(input.outputPath), { recursive: true })
  if (!input.overwrite && await stat(input.outputPath).then(() => true, () => false))
    throw Object.assign(new Error(`EEXIST: encrypted file already exists: ${input.outputPath}`), { code: 'EEXIST' })

  // 先写同目录临时文件再 rename。原地截断覆盖的话，回写中途失败 / 崩溃会同时失去旧密文和新密文。
  const tempPath = `${input.outputPath}.${randomBytes(6).toString('hex')}.tmp`
  const output = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })

  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        hash.update(chunk)
        plaintextBytes += chunk.byteLength
        callback(null, cipher.update(chunk))
      }
      catch (error) {
        callback(error as Error)
      }
    },
    flush(callback) {
      try {
        const final = cipher.final()
        callback(null, Buffer.concat([final, cipher.getAuthTag()]))
      }
      catch (error) {
        callback(error as Error)
      }
    },
  })

  try {
    await new Promise<void>((resolve, reject) => {
      output.write(headerFor(nonce), error => error ? reject(error) : resolve())
    })
    await pipeline(createReadStream(input.inputPath), transform, output)
    if (input.durable)
      await fsyncFile(tempPath)
    await renameWithRetry(tempPath, input.outputPath)
  }
  catch (error) {
    output.destroy()
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }

  return {
    plaintextBytes,
    ciphertextBytes: plaintextBytes + TAG_BYTES,
    plaintextSha256: hash.digest('hex'),
  }
}

export function encryptBuffer(input: {
  data: Buffer
  key: Buffer
  aad: string
}): Buffer {
  if (input.key.byteLength !== 32)
    throw new Error('payload key must be 32 bytes')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', input.key, nonce)
  cipher.setAAD(Buffer.from(input.aad, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(input.data), cipher.final()])
  return Buffer.concat([headerFor(nonce), ciphertext, cipher.getAuthTag()])
}

export async function decryptFile(input: {
  inputPath: string
  outputPath: string
  key: Buffer
  aad: string
  expectedSha256?: string
}): Promise<DecryptedFileStats> {
  if (input.key.byteLength !== 32)
    throw new Error('payload key must be 32 bytes')

  const info = await stat(input.inputPath)
  if (info.size < HEADER_BYTES + TAG_BYTES)
    throw new Error(`encrypted payload is truncated: ${input.inputPath}`)

  const handle = await open(input.inputPath, 'r')
  let header: Buffer
  let tag: Buffer
  try {
    header = Buffer.alloc(HEADER_BYTES)
    await handle.read(header, 0, HEADER_BYTES, 0)
    tag = Buffer.alloc(TAG_BYTES)
    await handle.read(tag, 0, TAG_BYTES, info.size - TAG_BYTES)
  }
  finally {
    await handle.close()
  }

  const { nonce } = parseHeader(header)
  const decipher = createDecipheriv('aes-256-gcm', input.key, nonce)
  decipher.setAAD(Buffer.from(input.aad, 'utf8'))
  decipher.setAuthTag(tag)

  const hash = createHash('sha256')
  let plaintextBytes = 0
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        const plaintext = decipher.update(chunk)
        hash.update(plaintext)
        plaintextBytes += plaintext.byteLength
        callback(null, plaintext)
      }
      catch (error) {
        callback(error as Error)
      }
    },
    flush(callback) {
      try {
        callback(null, decipher.final())
      }
      catch (error) {
        callback(error as Error)
      }
    },
  })

  await mkdir(dirname(input.outputPath), { recursive: true })
  const tempPath = `${input.outputPath}.tmp-${randomBytes(6).toString('hex')}`
  const output = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
  try {
    const ciphertextBytes = info.size - HEADER_BYTES - TAG_BYTES
    if (ciphertextBytes > 0) {
      await pipeline(
        createReadStream(input.inputPath, {
          start: HEADER_BYTES,
          end: info.size - TAG_BYTES - 1,
        }),
        transform,
        output,
      )
    }
    else {
      // 空文件也要执行 final()，确保 GCM tag 校验。
      const final = decipher.final()
      hash.update(final)
      plaintextBytes += final.byteLength
      output.end(final)
      await once(output, 'finish')
    }

    const digest = hash.digest('hex')
    if (input.expectedSha256 && digest !== input.expectedSha256)
      throw new Error(`decrypted payload sha256 mismatch: ${input.inputPath}`)
    // 解密发生在扣次之后；Windows 上目标被杀软 / 索引器短暂占用时重试，不白扣一次
    await renameWithRetry(tempPath, input.outputPath)
    return { plaintextBytes, plaintextSha256: digest }
  }
  catch (error) {
    output.destroy()
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

export function decryptBuffer(input: {
  data: Buffer
  key: Buffer
  aad: string
}): Buffer {
  if (input.key.byteLength !== 32)
    throw new Error('payload key must be 32 bytes')
  if (input.data.byteLength < HEADER_BYTES + TAG_BYTES)
    throw new Error('encrypted payload buffer is truncated')
  const header = input.data.subarray(0, HEADER_BYTES)
  const { nonce } = parseHeader(header)
  const tag = input.data.subarray(input.data.byteLength - TAG_BYTES)
  const ciphertext = input.data.subarray(HEADER_BYTES, input.data.byteLength - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', input.key, nonce)
  decipher.setAAD(Buffer.from(input.aad, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}
