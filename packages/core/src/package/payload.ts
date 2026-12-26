import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  BrowserPackagePayloadFileV1,
  BrowserPackagePayloadIndexV1,
} from '@mb-browser/shared'
import {
  BROWSER_PACKAGE_EXTENSIONS_DIR,
  BROWSER_PACKAGE_LAUNCH_CONFIG_FILE,
  BROWSER_PACKAGE_PROFILE_DIR,
  BROWSER_PACKAGE_STORAGE_STATE_FILE,
} from '@mb-browser/shared'
import { MB_COOKIE_QUARANTINE_DIR } from '../browser/portable-auth.js'
import { fsyncDir, writeFileAtomic } from '../fs/atomic-write.js'
import { shouldExcludeBrowserSyncPath } from '../sync/exclude-paths.js'
import { PAYLOAD_INDEX_AAD, decryptBuffer, decryptFile, encryptBuffer, encryptFile, payloadFileAad } from './crypto.js'

const PAYLOAD_INDEX_REL = '.payload/index.json.enc'
const PAYLOAD_FILES_REL = '.payload/files'

/**
 * ADR-022：payload 的加密/解密/增量回写。
 * dataRoot 下的 payload 根目录才会进入包；`.payload`、安装根标记、运行标记都不进入。
 * 同一套函数用于导出、首次解密和退出/崩溃后的增量回写。
 */

export const PACKAGE_PAYLOAD_ROOTS = [
  BROWSER_PACKAGE_PROFILE_DIR,
  BROWSER_PACKAGE_EXTENSIONS_DIR,
  'auth',
  'launch',
] as const

export interface PayloadWriteResult {
  index: BrowserPackagePayloadIndexV1
  fileCount: number
  plaintextBytes: number
  ciphertextBytes: number
}

export interface PayloadSyncResult extends PayloadWriteResult {
  added: number
  changed: number
  removed: number
}

export function payloadPath(dataRoot: string, relativePath: string): string {
  return join(dataRoot, ...relativePath.split('/'))
}

function safeRelativePath(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized))
    throw new Error(`payload path is absolute: ${value}`)
  const parts = normalized.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..'))
    throw new Error(`payload path escapes payload root: ${value}`)
  return normalized
}

export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', resolve)
  })
  return hash.digest('hex')
}

async function walkFiles(
  root: string,
  relativeDir: string,
  output: string[],
): Promise<void> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return
    throw error
  }

  for (const entry of entries) {
    const relativePath = `${relativeDir}/${entry.name}`
    const absolutePath = join(root, entry.name)
    if (entry.isDirectory()) {
      await walkFiles(absolutePath, relativePath, output)
      continue
    }
    // 只接受普通文件；symlink 等一律跳过，避免导出时穿透到包外。
    if (entry.isFile())
      output.push(relativePath)
  }
}

function isExcludedPayloadPath(relativePath: string): boolean {
  // 只对 browsers/ 下应用 sync 排除规则：Cache、quarantine、sync state 等不应进入加密包。
  if (!relativePath.startsWith(`${BROWSER_PACKAGE_PROFILE_DIR}/`))
    return false
  const rest = relativePath.slice(BROWSER_PACKAGE_PROFILE_DIR.length + 1)
  const browserRelative = rest.split('/').slice(1).join('/')
  // 包内的明文在退出时整目录删除，隔离出的 Cookies 不进密文就等于永久删除。
  // 导出不受影响：copyBrowserProfile 仍按同步排除规则，不会把源机的隔离目录带进包。
  if (browserRelative.startsWith(`${MB_COOKIE_QUARANTINE_DIR}/`))
    return false
  return Boolean(browserRelative) && shouldExcludeBrowserSyncPath(browserRelative)
}

export async function listPayloadFiles(dataRoot: string): Promise<string[]> {
  const files: string[] = []
  for (const root of PACKAGE_PAYLOAD_ROOTS)
    await walkFiles(join(dataRoot, root), root, files)
  return files.filter(file => !isExcludedPayloadPath(file)).sort()
}

export function validatePayloadIndex(
  value: unknown,
  packageId: string,
): BrowserPackagePayloadIndexV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('payload index must be an object')
  const record = value as Record<string, unknown>
  if (record.format !== 1)
    throw new Error('payload index format is not supported')
  if (record.packageId !== packageId)
    throw new Error('payload index packageId mismatch')
  if (!Array.isArray(record.files))
    throw new Error('payload index files must be an array')

  const seen = new Set<string>()
  const files: BrowserPackagePayloadFileV1[] = []
  for (const item of record.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error('payload index file entry is invalid')
    const entry = item as Record<string, unknown>
    if (typeof entry.path !== 'string')
      throw new Error('payload index file path is missing')
    const path = safeRelativePath(entry.path)
    if (seen.has(path))
      throw new Error(`payload index has duplicate path: ${path}`)
    seen.add(path)
    if (typeof entry.plaintextSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.plaintextSha256))
      throw new Error(`payload index sha256 is invalid: ${path}`)
    if (!Number.isInteger(entry.plaintextBytes) || Number(entry.plaintextBytes) < 0)
      throw new Error(`payload index plaintext size is invalid: ${path}`)
    if (!Number.isInteger(entry.ciphertextBytes) || Number(entry.ciphertextBytes) < 0)
      throw new Error(`payload index ciphertext size is invalid: ${path}`)
    files.push({
      path,
      plaintextSha256: entry.plaintextSha256,
      plaintextBytes: Number(entry.plaintextBytes),
      ciphertextBytes: Number(entry.ciphertextBytes),
    })
  }

  files.sort((left, right) => left.path.localeCompare(right.path))
  return { format: 1, packageId, files }
}

export async function readPayloadIndex(input: {
  dataRoot: string
  key: Buffer
  packageId: string
}): Promise<BrowserPackagePayloadIndexV1> {
  const raw = await readFile(payloadPath(input.dataRoot, PAYLOAD_INDEX_REL))
  const plaintext = decryptBuffer({ data: raw, key: input.key, aad: PAYLOAD_INDEX_AAD })
  return validatePayloadIndex(JSON.parse(plaintext.toString('utf8')), input.packageId)
}

async function writePayloadIndex(input: {
  dataRoot: string
  key: Buffer
  index: BrowserPackagePayloadIndexV1
}): Promise<number> {
  const encrypted = encryptBuffer({
    data: Buffer.from(JSON.stringify(input.index), 'utf8'),
    key: input.key,
    aad: PAYLOAD_INDEX_AAD,
  })
  const path = payloadPath(input.dataRoot, PAYLOAD_INDEX_REL)
  await mkdir(dirname(path), { recursive: true })
  // 索引丢了整包不可解，fsync 后再 rename（Windows 上带重试）
  await writeFileAtomic(path, encrypted, { mode: 0o600 })
  return encrypted.byteLength
}

/**
 * 导出：把 dataRoot 下白名单目录全部加密到 `<outputRoot ?? dataRoot>/.payload`。
 * 导出时明文 staging 在系统临时目录，密文直接写到包的 data 目录（outputRoot）。
 */
export async function encryptPayload(input: {
  dataRoot: string
  key: Buffer
  packageId: string
  outputRoot?: string
  /** 每个文件之间检查；已中止则抛 `signal.reason`。 */
  signal?: AbortSignal
}): Promise<PayloadWriteResult> {
  const outputRoot = input.outputRoot ?? input.dataRoot
  const files: BrowserPackagePayloadFileV1[] = []
  let plaintextBytes = 0
  let ciphertextBytes = 0

  for (const relativePath of await listPayloadFiles(input.dataRoot)) {
    input.signal?.throwIfAborted()
    const source = payloadPath(input.dataRoot, relativePath)
    const target = payloadPath(outputRoot, `${PAYLOAD_FILES_REL}/${relativePath}.enc`)
    const encrypted = await encryptFile({
      inputPath: source,
      outputPath: target,
      key: input.key,
      aad: payloadFileAad(relativePath),
    })
    files.push({
      path: relativePath,
      plaintextSha256: encrypted.plaintextSha256,
      plaintextBytes: encrypted.plaintextBytes,
      ciphertextBytes: encrypted.ciphertextBytes,
    })
    plaintextBytes += encrypted.plaintextBytes
    ciphertextBytes += encrypted.ciphertextBytes
  }

  const index: BrowserPackagePayloadIndexV1 = {
    format: 1,
    packageId: input.packageId,
    files,
  }
  ciphertextBytes += await writePayloadIndex({ dataRoot: outputRoot, key: input.key, index })

  return {
    index,
    fileCount: files.length,
    plaintextBytes,
    ciphertextBytes,
  }
}

/** 启动：用索引把 payload 解密到 dataRoot，并校验每个文件的明文哈希。 */
export async function decryptPayload(input: {
  dataRoot: string
  key: Buffer
  index: BrowserPackagePayloadIndexV1
}): Promise<{ fileCount: number, plaintextBytes: number }> {
  let plaintextBytes = 0
  for (const entry of input.index.files) {
    const source = payloadPath(input.dataRoot, `${PAYLOAD_FILES_REL}/${entry.path}.enc`)
    const target = payloadPath(input.dataRoot, entry.path)
    const decrypted = await decryptFile({
      inputPath: source,
      outputPath: target,
      key: input.key,
      aad: payloadFileAad(entry.path),
      expectedSha256: entry.plaintextSha256,
    })
    plaintextBytes += decrypted.plaintextBytes
  }
  return { fileCount: input.index.files.length, plaintextBytes }
}

/** 清除 dataRoot 下所有明文 payload 根；`.payload` 不动。 */
export async function clearPlaintextPayload(dataRoot: string): Promise<void> {
  for (const root of PACKAGE_PAYLOAD_ROOTS) {
    // Windows 上 Chromium 退出后句柄可能短暂占用，重试而不是半途放弃
    await rm(join(dataRoot, root), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

/**
 * 退出/崩溃恢复：把当前明文与旧索引对比，增量回写并删除多余密文。
 * 返回时本轮改写的 `.enc`、被删密文所在目录与索引都已刷盘——调用方接下来会删明文。
 */
export async function syncPayload(input: {
  dataRoot: string
  key: Buffer
  index: BrowserPackagePayloadIndexV1
  packageId: string
}): Promise<PayloadSyncResult> {
  if (input.index.packageId !== input.packageId)
    throw new Error('payload index packageId mismatch')

  const previous = new Map(input.index.files.map(entry => [entry.path, entry]))
  const currentFiles = await listPayloadFiles(input.dataRoot)
  const nextFiles: BrowserPackagePayloadFileV1[] = []
  let plaintextBytes = 0
  let ciphertextBytes = 0
  let added = 0
  let changed = 0
  const touchedDirs = new Set<string>()

  for (const relativePath of currentFiles) {
    const source = payloadPath(input.dataRoot, relativePath)
    const info = await stat(source)
    const previousEntry = previous.get(relativePath)
    if (previousEntry && previousEntry.plaintextBytes === info.size) {
      const digest = await hashFile(source)
      if (digest === previousEntry.plaintextSha256) {
        nextFiles.push(previousEntry)
        plaintextBytes += previousEntry.plaintextBytes
        ciphertextBytes += previousEntry.ciphertextBytes
        previous.delete(relativePath)
        continue
      }
    }

    const target = payloadPath(input.dataRoot, `${PAYLOAD_FILES_REL}/${relativePath}.enc`)
    const encrypted = await encryptFile({
      inputPath: source,
      outputPath: target,
      key: input.key,
      aad: payloadFileAad(relativePath),
      overwrite: true,
      durable: true,
    })
    touchedDirs.add(dirname(target))
    nextFiles.push({
      path: relativePath,
      plaintextSha256: encrypted.plaintextSha256,
      plaintextBytes: encrypted.plaintextBytes,
      ciphertextBytes: encrypted.ciphertextBytes,
    })
    plaintextBytes += encrypted.plaintextBytes
    ciphertextBytes += encrypted.ciphertextBytes
    if (previousEntry)
      changed += 1
    else
      added += 1
    previous.delete(relativePath)
  }

  for (const removedPath of previous.keys()) {
    const target = payloadPath(input.dataRoot, `${PAYLOAD_FILES_REL}/${removedPath}.enc`)
    await rm(target, { force: true })
    touchedDirs.add(dirname(target))
  }
  for (const dir of touchedDirs)
    await fsyncDir(dir)

  const index: BrowserPackagePayloadIndexV1 = {
    format: 1,
    packageId: input.packageId,
    files: nextFiles.sort((left, right) => left.path.localeCompare(right.path)),
  }
  ciphertextBytes += await writePayloadIndex({ dataRoot: input.dataRoot, key: input.key, index })

  return {
    index,
    fileCount: nextFiles.length,
    plaintextBytes,
    ciphertextBytes,
    added,
    changed,
    removed: previous.size,
  }
}

/** 只在包内导出的白名单：启动配置与 storageState 是固定路径。 */
export const PACKAGE_REQUIRED_PATHS = {
  launchConfig: BROWSER_PACKAGE_LAUNCH_CONFIG_FILE,
  storageState: BROWSER_PACKAGE_STORAGE_STATE_FILE,
} as const