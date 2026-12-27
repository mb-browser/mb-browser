import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { type FileHandle, mkdir, open, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import type {
  MultipartUpload,
  ObjectHttpMetadata,
  ObjectList,
  ObjectListOptions,
  ObjectPutOptions,
  ObjectStore,
  ObjectValue,
  PutCondition,
  StoredObject,
  StoredObjectBody,
  UploadedPart,
} from '@mb-browser/api/object-store'

/**
 * ADR-025 `local` 存储适配器：在本地目录上实现 ObjectStore 端口（apps/api/src/ports/object-store.ts），
 * 通过同一套契约测试（object-store.contract.ts）。
 *
 * 布局：`<root>/objects/<key 各段>/.mbobj` 一个文件存一个对象，
 * 内容为「正文 + 元数据 JSON + 8 字节元数据长度」。正文可以边收边写，
 * 写完 rename 原子替换——读者要么看到旧对象、要么看到完整的新对象。
 * 把对象放在以 key 命名的目录里，`a` 与 `a/b` 这样互为前缀的 key 可以同时存在。
 *
 * 条件写按 key 串行化（进程内锁）：判断条件与 rename 之间不会被同 key 的其它写入插入。
 * 只支持单进程（ADR-025 只承诺单实例）。
 */

const OBJECT_FILE = '.mbobj'
const TRAILER_BYTES = 8

interface StoredMeta {
  key: string
  size: number
  etag: string
  uploaded: string
  httpMetadata?: ObjectHttpMetadata
  customMetadata?: Record<string, string>
}

/** 不超过该大小的正文在 get 时直接读进内存。 */
const INLINE_BODY_BYTES = 1024 * 1024
/** 大对象的句柄在 get 之后这么久没被读取就关闭（调用方只看了元数据）。 */
const IDLE_HANDLE_MS = 60_000

interface ObjectBodySource {
  stream: () => ReadableStream<Uint8Array>
  readAll: () => Promise<Buffer>
  readonly used: boolean
}

function inlineSource(buf: Buffer): ObjectBodySource {
  let stream: ReadableStream<Uint8Array> | null = null
  let used = false
  return {
    stream() {
      used = true
      stream ??= new ReadableStream({
        start(controller) {
          if (buf.byteLength > 0)
            controller.enqueue(new Uint8Array(buf))
          controller.close()
        },
      })
      return stream
    },
    async readAll() {
      used = true
      return buf
    },
    get used() {
      return used
    },
  }
}

/** 正文只能被消费一次（端口约定）；消费完或闲置超时后关闭句柄。 */
function handleSource(handle: FileHandle, start: number, length: number): ObjectBodySource {
  let stream: ReadableStream<Uint8Array> | null = null
  let used = false
  let closed = false
  const close = () => {
    if (closed)
      return
    closed = true
    clearTimeout(idle)
    void handle.close().catch(() => {})
  }
  const idle = setTimeout(close, IDLE_HANDLE_MS)
  idle.unref()
  const claim = () => {
    if (used)
      throw new TypeError('object body has already been used')
    if (closed)
      throw new Error('object body is no longer available (read it right after get)')
    used = true
    clearTimeout(idle)
  }
  return {
    stream() {
      if (stream)
        return stream
      claim()
      const nodeStream = handle.createReadStream({ start, end: start + length - 1, autoClose: true })
      nodeStream.once('close', () => {
        closed = true
      })
      stream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
      return stream
    },
    async readAll() {
      claim()
      try {
        const buf = Buffer.alloc(length)
        await handle.read(buf, 0, length, start)
        return buf
      }
      finally {
        close()
      }
    },
    get used() {
      return used
    },
  }
}

export class InvalidObjectKeyError extends Error {
  constructor(key: string) {
    super(`invalid object key: ${JSON.stringify(key)}`)
    this.name = 'InvalidObjectKeyError'
  }
}

/** key 各段必须是安全的目录名：不能为空、不能是 . / ..，不能撞上内部文件名。 */
function keySegments(key: string): string[] {
  if (typeof key !== 'string' || key === '' || key.length > 1024 || key.includes('\0') || key.includes('\\'))
    throw new InvalidObjectKeyError(key)
  const segments = key.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.startsWith('.mb'))
      throw new InvalidObjectKeyError(key)
  }
  return segments
}

function passesConditional(cond: PutCondition | undefined, existing: StoredMeta | null): boolean {
  if (!cond)
    return true
  if ('absent' in cond)
    return existing === null
  return existing !== null && cond.etagMatches === existing.etag
}


async function* chunksOf(value: ObjectValue): AsyncGenerator<Uint8Array> {
  if (value == null)
    return
  if (typeof value === 'string') {
    yield new TextEncoder().encode(value)
    return
  }
  if (value instanceof ArrayBuffer) {
    yield new Uint8Array(value)
    return
  }
  if (ArrayBuffer.isView(value)) {
    yield new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    return
  }
  if (value instanceof Blob) {
    yield new Uint8Array(await value.arrayBuffer())
    return
  }
  const reader = (value as ReadableStream<Uint8Array>).getReader()
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read()
      if (done)
        return
      yield chunk
    }
  }
  finally {
    reader.releaseLock()
  }
}

function writeChunk(stream: WriteStream, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, err => (err ? reject(err) : resolve()))
  })
}

function closeStream(stream: WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.end((err?: Error | null) => (err ? reject(err) : resolve()))
  })
}

export interface FsObjectStore extends ObjectStore {
  readonly root: string
}

export function createFsObjectStore(root: string): FsObjectStore {
  const objectsRoot = join(root, 'objects')
  const tmpRoot = join(root, '.tmp')
  const locks = new Map<string, Promise<unknown>>()

  function objectPath(key: string): string {
    return join(objectsRoot, ...keySegments(key), OBJECT_FILE)
  }

  /** 同 key 的写入串行执行；不同 key 互不影响。 */
  async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(fn)
    locks.set(key, run)
    try {
      return await run
    }
    finally {
      if (locks.get(key) === run)
        locks.delete(key)
    }
  }

  async function openObject(path: string): Promise<FileHandle | null> {
    try {
      return await open(path, 'r')
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR')
        return null
      throw err
    }
  }

  async function readMetaFrom(handle: FileHandle, path: string): Promise<{ meta: StoredMeta, bodyBytes: number }> {
    const { size } = await handle.stat()
    if (size < TRAILER_BYTES)
      throw new Error(`corrupted object file: ${path}`)
    const trailer = Buffer.alloc(TRAILER_BYTES)
    await handle.read(trailer, 0, TRAILER_BYTES, size - TRAILER_BYTES)
    const metaBytes = Number(trailer.readBigUInt64BE(0))
    if (metaBytes > size - TRAILER_BYTES)
      throw new Error(`corrupted object file: ${path}`)
    const metaBuf = Buffer.alloc(metaBytes)
    await handle.read(metaBuf, 0, metaBytes, size - TRAILER_BYTES - metaBytes)
    const meta = JSON.parse(metaBuf.toString('utf8')) as StoredMeta
    return { meta, bodyBytes: size - TRAILER_BYTES - metaBytes }
  }

  async function readMeta(path: string): Promise<{ meta: StoredMeta, bodyBytes: number } | null> {
    const handle = await openObject(path)
    if (!handle)
      return null
    try {
      return await readMetaFrom(handle, path)
    }
    finally {
      await handle.close()
    }
  }

  function toObject(meta: StoredMeta, includeCustom = true): StoredObject {
    return {
      key: meta.key,
      size: meta.size,
      etag: meta.etag,
      uploaded: new Date(meta.uploaded),
      httpMetadata: meta.httpMetadata ?? {},
      customMetadata: includeCustom ? (meta.customMetadata ?? {}) : undefined,
    }
  }

  /** 把正文写进临时文件并算出 md5；返回临时路径与大小。 */
  async function spool(chunks: AsyncIterable<Uint8Array>): Promise<{ tmp: string, size: number, md5: string, stream: WriteStream }> {
    await mkdir(tmpRoot, { recursive: true })
    const tmp = join(tmpRoot, randomUUID())
    const stream = createWriteStream(tmp)
    const hash = createHash('md5')
    let size = 0
    try {
      for await (const chunk of chunks) {
        hash.update(chunk)
        size += chunk.byteLength
        await writeChunk(stream, chunk)
      }
    }
    catch (err) {
      stream.destroy()
      await rm(tmp, { force: true })
      throw err
    }
    return { tmp, size, md5: hash.digest('hex'), stream }
  }

  /** 追加元数据尾部后原子替换目标对象。 */
  async function commit(key: string, spooled: Awaited<ReturnType<typeof spool>>, etag: string, options?: { httpMetadata?: ObjectHttpMetadata, customMetadata?: Record<string, string> }): Promise<StoredMeta> {
    const httpMetadata = options?.httpMetadata?.contentType ? { contentType: options.httpMetadata.contentType } : undefined
    const meta: StoredMeta = {
      key,
      size: spooled.size,
      etag,
      uploaded: new Date().toISOString(),
      ...(httpMetadata ? { httpMetadata } : {}),
      ...(options?.customMetadata ? { customMetadata: { ...options.customMetadata } } : {}),
    }
    const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
    const trailer = Buffer.alloc(TRAILER_BYTES)
    trailer.writeBigUInt64BE(BigInt(metaBuf.byteLength), 0)
    try {
      await writeChunk(spooled.stream, metaBuf)
      await writeChunk(spooled.stream, trailer)
      await closeStream(spooled.stream)
      const target = objectPath(key)
      await mkdir(dirname(target), { recursive: true })
      try {
        await rename(spooled.tmp, target)
      }
      catch (err) {
        // 别的 key 删除时可能刚好清理掉了这一级空目录：重建后再试一次
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
          throw err
        await mkdir(dirname(target), { recursive: true })
        await rename(spooled.tmp, target)
      }
    }
    catch (err) {
      spooled.stream.destroy()
      await rm(spooled.tmp, { force: true })
      throw err
    }
    return meta
  }

  async function discard(spooled: Awaited<ReturnType<typeof spool>>): Promise<void> {
    await closeStream(spooled.stream).catch(() => {})
    await rm(spooled.tmp, { force: true })
  }

  /** 删除对象后顺手清理空目录（到 objects 根为止），避免目录无限增长。 */
  async function pruneEmptyDirs(dir: string): Promise<void> {
    let current = dir
    while (current.startsWith(objectsRoot + sep) && current !== objectsRoot) {
      try {
        // rmdir 只删空目录；非空（ENOTEMPTY）或已不存在即停止
        await rmdir(current)
      }
      catch {
        return
      }
      current = dirname(current)
    }
  }

  /** 递归列出 dir 下全部对象 key（字典序）。 */
  async function walk(dir: string, prefixSegments: string[], out: string[]): Promise<void> {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR')
        return
      throw err
    }
    for (const entry of entries) {
      if (entry.name === OBJECT_FILE && entry.isFile())
        out.push(prefixSegments.join('/'))
      else if (entry.isDirectory() && !entry.name.startsWith('.mb'))
        await walk(join(dir, entry.name), [...prefixSegments, entry.name], out)
    }
  }

  async function keysWithPrefix(prefix: string): Promise<string[]> {
    // 从前缀里最深的完整目录开始遍历，避免每次都扫整个桶
    const parts = prefix.split('/')
    const dirParts = parts.slice(0, -1).filter(Boolean)
    const safeDirParts = dirParts.every(part => part !== '.' && part !== '..' && !part.startsWith('.mb')) ? dirParts : []
    const out: string[] = []
    await walk(join(objectsRoot, ...safeDirParts), safeDirParts, out)
    return out.filter(key => key.startsWith(prefix)).sort()
  }

  const store: FsObjectStore = {
    root,

    async head(key: string) {
      const found = await readMeta(objectPath(key))
      return found ? toObject(found.meta) : null
    },

    async get(key: string) {
      const path = objectPath(key)
      // 元数据与正文都从同一个句柄读：并发 put 用 rename 换掉文件后，
      // 已打开的句柄仍指向旧 inode，读到的一定是 get 那一刻的完整对象
      const handle = await openObject(path)
      if (!handle)
        return null
      let handleOwned = false
      try {
        const { meta, bodyBytes } = await readMetaFrom(handle, path)
        const start = 0
        const length = bodyBytes

        let source: ObjectBodySource
        if (length <= INLINE_BODY_BYTES) {
          // 小对象当场读完，不占句柄
          const buf = Buffer.alloc(length)
          if (length > 0)
            await handle.read(buf, 0, length, start)
          source = inlineSource(buf)
        }
        else {
          source = handleSource(handle, start, length)
          handleOwned = true
        }
        const body: StoredObjectBody = {
          ...toObject(meta),
          get body() {
            return source.stream()
          },
          arrayBuffer: async () => {
            const buf = await source.readAll()
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
          },
          text: async () => (await source.readAll()).toString('utf8'),
          json: async <T>() => JSON.parse((await source.readAll()).toString('utf8')) as T,
        }
        return body
      }
      finally {
        if (!handleOwned)
          await handle.close()
      }
    },

    async put(key: string, value: ObjectValue, options?: ObjectPutOptions) {
      objectPath(key)
      // 正文先落临时文件（可能是大流），再在 key 锁内判断条件并原子替换
      const spooled = await spool(chunksOf(value))
      return withKeyLock(key, async () => {
        if (options?.onlyIf) {
          const existing = await readMeta(objectPath(key))
          if (!passesConditional(options.onlyIf, existing?.meta ?? null)) {
            await discard(spooled)
            return null
          }
        }
        const meta = await commit(key, spooled, spooled.md5, options)
        return toObject(meta)
      })
    },

    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        const path = objectPath(key)
        await withKeyLock(key, async () => {
          await rm(path, { force: true })
        })
        await pruneEmptyDirs(dirname(path))
      }
    },

    async list(options?: ObjectListOptions): Promise<ObjectList> {
      const prefix = options?.prefix ?? ''
      const limit = Math.max(1, Math.min(options?.limit ?? 1000, 1000))
      const delimiter = options?.delimiter
      const keys = await keysWithPrefix(prefix)

      const entries: Array<{ kind: 'object', key: string } | { kind: 'prefix', prefix: string }> = []
      const seenPrefixes = new Set<string>()
      for (const key of keys) {
        if (delimiter) {
          const rest = key.slice(prefix.length)
          const idx = rest.indexOf(delimiter)
          if (idx >= 0) {
            const p = prefix + rest.slice(0, idx + delimiter.length)
            if (!seenPrefixes.has(p)) {
              seenPrefixes.add(p)
              entries.push({ kind: 'prefix', prefix: p })
            }
            continue
          }
        }
        entries.push({ kind: 'object', key })
      }
      const sortKey = (e: typeof entries[number]) => (e.kind === 'object' ? e.key : e.prefix)
      const after = options?.cursor
      const startIndex = after ? entries.findIndex(e => sortKey(e) > after) : 0
      const start = startIndex < 0 ? entries.length : startIndex
      const slice = entries.slice(start, start + limit)
      const truncated = start + limit < entries.length

      const includeCustom = options?.include?.includes('customMetadata') ?? false
      const objects: StoredObject[] = []
      for (const entry of slice) {
        if (entry.kind !== 'object')
          continue
        const found = await readMeta(objectPath(entry.key))
        if (found)
          objects.push(toObject(found.meta, includeCustom))
      }
      return {
        objects,
        delimitedPrefixes: slice.filter(e => e.kind === 'prefix').map(e => (e as { prefix: string }).prefix),
        truncated,
        ...(truncated ? { cursor: sortKey(slice[slice.length - 1]!) } : {}),
      }
    },

    async createMultipartUpload(key: string, options?: { httpMetadata?: ObjectHttpMetadata, customMetadata?: Record<string, string> }): Promise<MultipartUpload> {
      objectPath(key)
      const uploadId = randomUUID()
      const partsDir = join(root, '.multipart', uploadId)
      await mkdir(partsDir, { recursive: true })
      let finished = false
      const upload: MultipartUpload = {
        key,
        uploadId,
        async uploadPart(partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob) {
          if (finished)
            throw new Error('multipart upload already finished')
          const spooled = await spool(chunksOf(value))
          await closeStream(spooled.stream)
          await rename(spooled.tmp, join(partsDir, String(partNumber)))
          return { partNumber, etag: spooled.md5 }
        },
        async abort() {
          finished = true
          await rm(partsDir, { recursive: true, force: true })
        },
        async complete(parts: UploadedPart[]) {
          if (finished)
            throw new Error('multipart upload already finished')
          const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber)
          const sizes: number[] = []
          for (const part of ordered)
            sizes.push((await stat(join(partsDir, String(part.partNumber)))).size)
          // 端口约定（与 S3 / R2 一致）：除最后一片外各片等长
          const head = sizes.slice(0, -1)
          if (new Set(head).size > 1 || (head.length > 0 && sizes[sizes.length - 1]! > head[0]!))
            throw new Error('all non-trailing parts must have the same length')
          async function* concat(): AsyncGenerator<Uint8Array> {
            for (const part of ordered)
              yield await readFile(join(partsDir, String(part.partNumber)))
          }
          const spooled = await spool(concat())
          // S3 / R2 的分片 etag 形如 `<md5 of part md5s>-<n>`
          const partHash = createHash('md5')
          for (const part of ordered)
            partHash.update(Buffer.from(part.etag.replace(/"/g, ''), 'hex'))
          const etag = `${partHash.digest('hex')}-${ordered.length}`
          const meta = await withKeyLock(key, () => commit(key, spooled, etag, options))
          finished = true
          await rm(partsDir, { recursive: true, force: true })
          return toObject(meta)
        },
      }
      return upload
    },
  }
  return store
}
