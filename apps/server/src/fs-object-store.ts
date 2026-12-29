import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { type FileHandle, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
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
 * 布局：每个 key 一个目录 `<root>/objects/<key 各段>/`，里面是
 * - `.mbdata-<version>`：正文，写好后永不改动；
 * - `.mbobj`：小指针文件（元数据 JSON，含当前 version）。
 * 写入先落新正文，再 rename 替换指针——读者要么看到旧对象、要么看到完整的新对象。
 * 正文从不被替换，所以正在下载的对象被覆盖或删除时读者不受影响；这一点对 Windows 是必需的：
 * Windows 不允许 rename 替换或删除打开中的文件（EPERM）。指针只被读者占用一瞬间，撞上时短暂重试。
 * 旧正文在换指针后立即删除；删不掉（Windows 上仍有读者）就留给下次写同一 key 或启动时的 sweep。
 * 把对象放在以 key 命名的目录里，`a` 与 `a/b` 这样互为前缀的 key 可以同时存在。
 *
 * 落盘顺序：正文 fsync → rename 到位 → 指针临时文件 fsync → rename 替换 → 目录 fsync（非 Windows）。
 * 断电后要么是旧对象、要么是完整的新对象；读取时再核对正文长度，截断的正文报错而不是返回残缺数据。
 *
 * 条件写按 key 串行化（进程内锁）：判断条件与 rename 之间不会被同 key 的其它写入插入。
 * 只支持单进程（ADR-025 只承诺单实例）。
 */

/** 临时文件只在一次写入期间存在；超过这个年龄必然是中断留下的。 */
const TMP_MAX_AGE_MS = 6 * 60 * 60 * 1000
/** 分片上传可能跨越较长时间（大文件慢速上传），给足余量。 */
const MULTIPART_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const OBJECT_FILE = '.mbobj'

type ListEntry = { kind: 'object', key: string } | { kind: 'prefix', prefix: string }

function listEntryKey(entry: ListEntry): string {
  return entry.kind === 'object' ? entry.key : entry.prefix
}
const DATA_PREFIX = '.mbdata-'

interface StoredMeta {
  /** 正文文件 `.mbdata-<version>` 的版本号 */
  version: string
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

/** 指针或正文在磁盘上已损坏（断电截断、手工改动等）；需要人工处理或用备份恢复。 */
export class CorruptedObjectError extends Error {
  constructor(path: string, detail: string) {
    super(`corrupted object at ${path}: ${detail}`)
    this.name = 'CorruptedObjectError'
  }
}

/** 让目录项（rename 结果）落盘。Windows 不能对目录 fsync，NTFS 的元数据日志已保证 rename 持久。 */
async function fsyncDir(dir: string): Promise<void> {
  if (process.platform === 'win32')
    return
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  }
  finally {
    await handle.close()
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

/** Windows 上替换/删除打开中的文件会短暂报这些错；其它平台它们是真错误，不重试。 */
const TRANSIENT_CODES = process.platform === 'win32' ? new Set(['EPERM', 'EACCES', 'EBUSY']) : new Set<string>()
const TRANSIENT_RETRIES = 20
const TRANSIENT_DELAY_MS = 50

function isTransient(err: unknown): boolean {
  return TRANSIENT_CODES.has((err as NodeJS.ErrnoException).code ?? '')
}

async function retryTransient<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    }
    catch (err) {
      if (!isTransient(err) || attempt >= TRANSIENT_RETRIES)
        throw err
      await delay(TRANSIENT_DELAY_MS)
    }
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export interface FsObjectStore extends ObjectStore {
  readonly root: string
  /** 清理没有指针引用的旧正文（Windows 上当时删不掉的那些）与过期临时文件；启动后跑一次即可。 */
  sweep: () => Promise<void>
}

export function createFsObjectStore(root: string): FsObjectStore {
  const objectsRoot = join(root, 'objects')
  const tmpRoot = join(root, '.tmp')
  const locks = new Map<string, Promise<unknown>>()

  function objectPath(key: string): string {
    return join(keyDir(key), OBJECT_FILE)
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

  function keyDir(key: string): string {
    return join(objectsRoot, ...keySegments(key))
  }

  function dataPath(dir: string, version: string): string {
    return join(dir, DATA_PREFIX + version)
  }

  async function readPointer(path: string): Promise<StoredMeta | null> {
    let raw: string
    try {
      raw = await retryTransient(() => readFile(path, 'utf8'))
    }
    catch (err) {
      if (isMissing(err))
        return null
      throw err
    }
    let meta: StoredMeta
    try {
      meta = JSON.parse(raw) as StoredMeta
    }
    catch {
      throw new CorruptedObjectError(path, 'pointer is not valid JSON')
    }
    if (typeof meta?.version !== 'string' || typeof meta.size !== 'number')
      throw new CorruptedObjectError(path, 'pointer is missing version or size')
    return meta
  }

  async function writePointer(dir: string, meta: StoredMeta): Promise<void> {
    await mkdir(tmpRoot, { recursive: true })
    const tmp = join(tmpRoot, randomUUID())
    // flush：rename 之前内容已落盘，断电后不会留下空指针
    await writeFile(tmp, JSON.stringify(meta), { encoding: 'utf8', flush: true })
    try {
      await retryTransient(() => rename(tmp, join(dir, OBJECT_FILE)))
    }
    catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
    await fsyncDir(dir)
  }

  /** 删掉 dir 里除 keep 以外的正文；删不掉的（Windows 上仍被读）留给以后。 */
  async function removeStaleData(dir: string, keep: string | null): Promise<void> {
    let names: string[]
    try {
      names = await readdir(dir)
    }
    catch (err) {
      if (isMissing(err))
        return
      throw err
    }
    for (const name of names) {
      if (!name.startsWith(DATA_PREFIX) || name === (keep === null ? null : DATA_PREFIX + keep))
        continue
      await unlink(join(dir, name)).catch(() => {})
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
    // flush：关闭前 fsync，正文 rename 到位时内容一定已落盘
    const stream = createWriteStream(tmp, { flush: true })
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

  /** 正文落到新的版本文件，再替换指针；最后清理旧正文。调用方持有 key 锁。 */
  async function commit(key: string, spooled: Awaited<ReturnType<typeof spool>>, etag: string, options?: { httpMetadata?: ObjectHttpMetadata, customMetadata?: Record<string, string> }): Promise<StoredMeta> {
    const httpMetadata = options?.httpMetadata?.contentType ? { contentType: options.httpMetadata.contentType } : undefined
    const meta: StoredMeta = {
      version: randomUUID(),
      key,
      size: spooled.size,
      etag,
      uploaded: new Date().toISOString(),
      ...(httpMetadata ? { httpMetadata } : {}),
      ...(options?.customMetadata ? { customMetadata: { ...options.customMetadata } } : {}),
    }
    const dir = keyDir(key)
    const data = dataPath(dir, meta.version)
    try {
      await closeStream(spooled.stream)
      await mkdir(dir, { recursive: true })
      try {
        await retryTransient(() => rename(spooled.tmp, data))
      }
      catch (err) {
        // 别的 key 删除时可能刚好清理掉了这一级空目录：重建后再试一次
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
          throw err
        await mkdir(dir, { recursive: true })
        await retryTransient(() => rename(spooled.tmp, data))
      }
      await writePointer(dir, meta)
    }
    catch (err) {
      spooled.stream.destroy()
      await rm(spooled.tmp, { force: true })
      await rm(data, { force: true }).catch(() => {})
      throw err
    }
    await removeStaleData(dir, meta.version)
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

  async function toObjectList(slice: ListEntry[], truncated: boolean, includeCustom: boolean): Promise<ObjectList> {
    const objects: StoredObject[] = []
    for (const entry of slice) {
      if (entry.kind !== 'object')
        continue
      const meta = await readPointer(objectPath(entry.key))
      if (meta)
        objects.push(toObject(meta, includeCustom))
    }
    return {
      objects,
      delimitedPrefixes: slice.flatMap(e => (e.kind === 'prefix' ? [e.prefix] : [])),
      truncated,
      ...(truncated ? { cursor: listEntryKey(slice[slice.length - 1]!) } : {}),
    }
  }

  function isReservedName(name: string): boolean {
    return name.startsWith('.mb')
  }

  async function isObjectDir(dir: string): Promise<boolean> {
    try {
      return (await stat(join(dir, OBJECT_FILE))).isFile()
    }
    catch {
      return false
    }
  }

  /** dir 的子树里是否还有对象（不算 dir 自己）；找到第一个就停。 */
  async function hasObjectBelow(dir: string): Promise<boolean> {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    }
    catch {
      return false
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || isReservedName(entry.name))
        continue
      const child = join(dir, entry.name)
      if (await isObjectDir(child) || await hasObjectBelow(child))
        return true
    }
    return false
  }

  /**
   * delimiter 为 "/" 时只读前缀所在的一层目录：对象 `<dir>/<name>` 存在 `<dir>/<name>/.mbobj`，
   * `<dir>/<name>/` 作为折叠前缀出现当且仅当下面还有对象。候选按 key 排好序后从 cursor 起逐个确认，
   * 凑满一页就停，代价与页大小成正比，而不是与前缀下的对象总数成正比（按天清理时 browsers/ 下有全部同步对象）。
   */
  async function listOneLevel(prefix: string, limit: number, cursor: string | undefined): Promise<{ entries: ListEntry[], truncated: boolean } | null> {
    const cut = prefix.lastIndexOf('/') + 1
    const dirKey = prefix.slice(0, cut)
    const namePrefix = prefix.slice(cut)
    const dirParts = dirKey.split('/').filter(Boolean)
    if (dirParts.some(part => part === '.' || part === '..' || isReservedName(part)))
      return null
    const base = join(objectsRoot, ...dirParts)
    let names: string[]
    try {
      names = (await readdir(base, { withFileTypes: true }))
        .filter(e => e.isDirectory() && !isReservedName(e.name) && e.name.startsWith(namePrefix))
        .map(e => e.name)
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR')
        return { entries: [], truncated: false }
      throw err
    }
    // 每个目录名对应两个候选：对象 key 与折叠前缀 key/，统一按字符串排序（'-' < '/' 等情况会交错）
    const candidates: Array<{ kind: 'object' | 'prefix', key: string, name: string }> = []
    for (const name of names) {
      candidates.push({ kind: 'object', key: dirKey + name, name })
      candidates.push({ kind: 'prefix', key: `${dirKey}${name}/`, name })
    }
    candidates.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    const entries: ListEntry[] = []
    for (const c of candidates) {
      if (cursor !== undefined && c.key <= cursor)
        continue
      const dir = join(base, c.name)
      const exists = c.kind === 'object' ? await isObjectDir(dir) : await hasObjectBelow(dir)
      if (!exists)
        continue
      if (entries.length === limit)
        return { entries, truncated: true }
      entries.push(c.kind === 'object' ? { kind: 'object', key: c.key } : { kind: 'prefix', prefix: c.key })
    }
    return { entries, truncated: false }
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

  /** 删掉 dir 下修改时间早于 maxAgeMs 的条目（文件或目录）。 */
  async function removeOlderThan(dir: string, maxAgeMs: number): Promise<void> {
    let names: string[]
    try {
      names = await readdir(dir)
    }
    catch (err) {
      if (isMissing(err))
        return
      throw err
    }
    const cutoff = Date.now() - maxAgeMs
    for (const name of names) {
      const path = join(dir, name)
      const info = await stat(path).catch(() => null)
      if (info && info.mtimeMs < cutoff)
        await rm(path, { recursive: true, force: true }).catch(() => {})
    }
  }

  const store: FsObjectStore = {
    root,

    async sweep() {
      // 崩溃 / 中断留下的临时文件与没完成的分片上传：按年龄清理，避开正在进行的写入
      await removeOlderThan(tmpRoot, TMP_MAX_AGE_MS)
      await removeOlderThan(join(root, '.multipart'), MULTIPART_MAX_AGE_MS)
      const dirs: string[] = []
      async function collect(dir: string, segments: string[]): Promise<void> {
        let entries: import('node:fs').Dirent[]
        try {
          entries = await readdir(dir, { withFileTypes: true })
        }
        catch (err) {
          if (isMissing(err))
            return
          throw err
        }
        if (segments.length > 0 && entries.some(e => e.isFile() && e.name.startsWith(DATA_PREFIX)))
          dirs.push(segments.join('/'))
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.mb'))
            await collect(join(dir, entry.name), [...segments, entry.name])
        }
      }
      await collect(objectsRoot, [])
      for (const key of dirs) {
        const dir = join(objectsRoot, ...key.split('/'))
        await withKeyLock(key, async () => {
          const meta = await readPointer(join(dir, OBJECT_FILE)).catch(() => undefined)
          if (meta === undefined)
            return // 指针读不了：宁可留着正文
          await removeStaleData(dir, meta?.version ?? null)
        })
        await pruneEmptyDirs(dir)
      }
    },

    async head(key: string) {
      const meta = await readPointer(objectPath(key))
      return meta ? toObject(meta) : null
    },

    async get(key: string) {
      const dir = keyDir(key)
      // 先读指针再打开它指向的正文；正文从不被替换，打开后读到的一定是这一版。
      // 读指针与打开之间若被覆盖或删除（旧正文已删），重新读指针。
      let meta: StoredMeta | null = null
      let handle: FileHandle | null = null
      for (let attempt = 0; attempt < TRANSIENT_RETRIES && !handle; attempt++) {
        meta = await readPointer(join(dir, OBJECT_FILE))
        if (!meta)
          return null
        try {
          handle = await open(dataPath(dir, meta.version), 'r')
        }
        catch (err) {
          if (isTransient(err))
            await delay(TRANSIENT_DELAY_MS)
          else if (!isMissing(err))
            throw err
        }
      }
      if (!handle || !meta)
        throw new Error(`object kept changing while opening: ${key}`)
      let handleOwned = false
      try {
        const length = meta.size
        // 正文写好后不再改动：长度对不上只可能是磁盘层面的损坏（断电截断等），宁可报错也不返回残缺数据
        const actual = (await handle.stat()).size
        if (actual !== length)
          throw new CorruptedObjectError(dataPath(dir, meta.version), `expected ${length} bytes, found ${actual}`)
        let source: ObjectBodySource
        if (length <= INLINE_BODY_BYTES) {
          // 小对象当场读完，不占句柄
          const buf = Buffer.alloc(length)
          if (length > 0)
            await handle.read(buf, 0, length, 0)
          source = inlineSource(buf)
        }
        else {
          source = handleSource(handle, 0, length)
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
      let committed = false
      try {
        return await withKeyLock(key, async () => {
          if (options?.onlyIf) {
            const existing = await readPointer(objectPath(key))
            if (!passesConditional(options.onlyIf, existing))
              return null
          }
          const meta = await commit(key, spooled, spooled.md5, options)
          committed = true
          return toObject(meta)
        })
      }
      finally {
        // 条件不满足、读指针失败等所有未提交的路径都要关掉写流、删掉临时文件
        if (!committed)
          await discard(spooled)
      }
    },

    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        const dir = keyDir(key)
        await withKeyLock(key, async () => {
          await retryTransient(() => rm(join(dir, OBJECT_FILE), { force: true }))
          await removeStaleData(dir, null)
        })
        await pruneEmptyDirs(dir)
      }
    },

    async list(options?: ObjectListOptions): Promise<ObjectList> {
      const prefix = options?.prefix ?? ''
      const limit = Math.max(1, Math.min(options?.limit ?? 1000, 1000))
      const delimiter = options?.delimiter
      const includeCustom = options?.include?.includes('customMetadata') ?? false
      const fast = delimiter === '/' ? await listOneLevel(prefix, limit, options?.cursor) : null
      if (fast)
        return toObjectList(fast.entries, fast.truncated, includeCustom)

      // 其他 delimiter：遍历前缀下全部 key 再折叠
      const entries: ListEntry[] = []
      const seenPrefixes = new Set<string>()
      for (const key of await keysWithPrefix(prefix)) {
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
      const after = options?.cursor
      const startIndex = after ? entries.findIndex(e => listEntryKey(e) > after) : 0
      const start = startIndex < 0 ? entries.length : startIndex
      return toObjectList(entries.slice(start, start + limit), start + limit < entries.length, includeCustom)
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
          await retryTransient(() => rename(spooled.tmp, join(partsDir, String(partNumber))))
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
            .catch(async (err: unknown) => {
              await discard(spooled)
              throw err
            })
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
