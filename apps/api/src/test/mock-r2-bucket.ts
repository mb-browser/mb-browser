interface StoredObject {
  body: Uint8Array
  etag: string
  uploaded: Date
  httpMetadata?: { contentType?: string }
  customMetadata?: Record<string, string>
}

export interface MockR2Options {
  /** 可控时钟：put 时记录的 uploaded 取自它（GC 存活期等用例需要）。 */
  now?: () => Date
}

/** 测试专用扩展：直接篡改 uploaded、列出全部 key、注入失败。 */
export interface MockR2Bucket extends R2Bucket {
  setUploaded: (key: string, uploaded: Date) => void
  allKeys: (prefix?: string) => string[]
  /** 让后续匹配的操作抛错（用于验证失败隔离）；返回撤销函数。 */
  failOn: (op: 'get' | 'put' | 'head' | 'delete' | 'list', match: (key: string) => boolean) => () => void
  /**
   * 让后续匹配的 put 在真正写入前挂起，直到调用返回的 release()（用于构造并发交错）。
   * 条件写的判定发生在 release 之后，与 R2 的原子条件写语义一致。
   */
  gatePut: (match: (key: string) => boolean) => { release: () => void, waiting: () => number }
  /** 同 gatePut，但挂起的是匹配的 get（用于把后台物化卡在读对象这一步）。 */
  gateGet: (match: (key: string) => boolean) => { release: () => void, waiting: () => number }
  /** 分片上传的累计调用次数（验证大 bundle 走分片而不是整块缓冲）。 */
  multipartStats: () => { created: number, parts: number, completed: number, aborted: number }
}

/** 与 R2 一致：读出的 body 是流；分块返回便于测流式路径的内存占用。 */
const MOCK_BODY_CHUNK = 64 * 1024
function bodyStream(body: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= body.byteLength) {
        controller.close()
        return
      }
      const end = Math.min(offset + MOCK_BODY_CHUNK, body.byteLength)
      // 拷贝一份：真实 R2 的每个 chunk 都是独立缓冲区
      controller.enqueue(body.slice(offset, end))
      offset = end
    },
  })
}

/**
 * R2 条件写的子集，按文档语义：
 * - `R2Conditional` 的 etagMatches / etagDoesNotMatch 是字面比较，`*` 不当通配（文档没有承诺）；
 * - `Headers` 形式的 If-Match / If-None-Match 按 RFC 7232，`*` 表示「对象存在」。
 * 这样「用 R2Conditional 写 `*` 表达仅不存在时写入」这种依赖未承诺行为的写法会在测试里失败。
 */
function passesConditional(cond: R2Conditional | Headers | undefined, existing: StoredObject | undefined): boolean {
  if (!cond)
    return true
  const strip = (etag: string) => etag.trim().replace(/^W\//, '').replace(/"/g, '')
  if (cond instanceof Headers) {
    const listMatches = (header: string) =>
      header.trim() === '*' ? existing !== undefined : header.split(',').some(tag => existing !== undefined && strip(tag) === existing.etag)
    const ifMatch = cond.get('If-Match')
    if (ifMatch !== null && !listMatches(ifMatch))
      return false
    const ifNoneMatch = cond.get('If-None-Match')
    if (ifNoneMatch !== null && listMatches(ifNoneMatch))
      return false
    return true
  }
  if (cond.etagMatches !== undefined) {
    if (!existing || strip(cond.etagMatches) !== existing.etag)
      return false
  }
  if (cond.etagDoesNotMatch !== undefined) {
    if (existing && strip(cond.etagDoesNotMatch) === existing.etag)
      return false
  }
  return true
}

type FailRule = { op: string, match: (key: string) => boolean }

function toBody(value: string | ArrayBuffer | ArrayBufferView | Blob | null): Promise<Uint8Array> | Uint8Array {
  if (value == null)
    return new Uint8Array(0)
  if (typeof value === 'string')
    return new TextEncoder().encode(value)
  if (value instanceof ArrayBuffer)
    return new Uint8Array(value)
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof Blob)
    return value.arrayBuffer().then(buf => new Uint8Array(buf))
  throw new Error('Unsupported body in mock R2')
}

export function createMockR2Bucket(options: MockR2Options = {}): MockR2Bucket {
  const store = new Map<string, StoredObject>()
  const failRules: FailRule[] = []
  type Gate = { match: (key: string) => boolean, waiters: Array<() => void>, released: boolean }
  const gates: Gate[] = []
  const getGates: Gate[] = []
  const multipart = { created: 0, parts: 0, completed: 0, aborted: 0 }
  function makeGate(list: Gate[], match: (key: string) => boolean) {
    const gate: Gate = { match, waiters: [], released: false }
    list.push(gate)
    return {
      release: () => {
        gate.released = true
        for (const wake of gate.waiters.splice(0))
          wake()
      },
      waiting: () => gate.waiters.length,
    }
  }
  const now = options.now ?? (() => new Date())
  let etagSeq = 0

  function check(op: string, key: string): void {
    if (failRules.some(rule => rule.op === op && rule.match(key)))
      throw new Error(`mock R2 injected failure: ${op} ${key}`)
  }

  function sortedKeys(prefix?: string): string[] {
    const keys = [...store.keys()]
    if (!prefix)
      return keys.sort()
    return keys.filter(key => key.startsWith(prefix)).sort()
  }

  function meta(key: string, obj: StoredObject) {
    return {
      key,
      size: obj.body.byteLength,
      etag: obj.etag,
      httpEtag: `"${obj.etag}"`,
      uploaded: obj.uploaded,
      httpMetadata: obj.httpMetadata,
      customMetadata: obj.customMetadata ?? {},
    }
  }

  const bucket = {
    get: async (key: string) => {
      check('get', key)
      for (const gate of getGates) {
        if (!gate.released && gate.match(key))
          await new Promise<void>(resolve => gate.waiters.push(resolve))
      }
      const obj = store.get(key)
      if (!obj)
        return null
      const body = obj.body
      let stream: ReadableStream<Uint8Array> | undefined
      return {
        ...meta(key, obj),
        get body() {
          stream ??= bodyStream(body)
          return stream
        },
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        json: async <T>() => JSON.parse(new TextDecoder().decode(body)) as T,
        text: async () => new TextDecoder().decode(body),
      } as unknown as R2ObjectBody
    },
    put: async (key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null, putOptions?: R2PutOptions) => {
      check('put', key)
      const body = typeof ReadableStream !== 'undefined' && value instanceof ReadableStream
        ? new Uint8Array(await new Response(value).arrayBuffer())
        : await toBody(value as string | ArrayBuffer | ArrayBufferView | Blob | null)
      for (const gate of gates) {
        if (!gate.released && gate.match(key))
          await new Promise<void>(resolve => gate.waiters.push(resolve))
      }
      // 条件写：判定与写入之间没有 await，等价于 R2 的原子条件写
      if (!passesConditional(putOptions?.onlyIf, store.get(key)))
        return null
      const obj: StoredObject = {
        body,
        etag: `etag-${++etagSeq}`,
        uploaded: now(),
        httpMetadata: putOptions?.httpMetadata as { contentType?: string } | undefined,
        customMetadata: putOptions?.customMetadata ? { ...putOptions.customMetadata } : undefined,
      }
      store.set(key, obj)
      return meta(key, obj) as unknown as R2Object
    },
    head: async (key: string) => {
      check('head', key)
      const obj = store.get(key)
      if (!obj)
        return null
      return meta(key, obj) as unknown as R2Object
    },
    delete: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        check('delete', key)
        store.delete(key)
      }
    },
    list: async (listOptions?: R2ListOptions) => {
      const prefix = listOptions?.prefix ?? ''
      check('list', prefix)
      const limit = listOptions?.limit ?? 1000
      const delimiter = listOptions?.delimiter
      const all = sortedKeys(prefix)

      // delimiter：把同一「目录」下的 key 折叠为 delimitedPrefixes（与 R2 语义一致）
      const entries: Array<{ kind: 'object', key: string } | { kind: 'prefix', prefix: string }> = []
      const seenPrefixes = new Set<string>()
      for (const key of all) {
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

      const cursorKey = (e: typeof entries[number]) => (e.kind === 'object' ? e.key : e.prefix)
      const start = listOptions?.cursor ? entries.findIndex(e => cursorKey(e) === listOptions.cursor) + 1 : 0
      const slice = entries.slice(start, start + limit)
      const truncated = start + limit < entries.length
      return {
        // 与 R2 一致：list 只有显式 include 才带 customMetadata / httpMetadata
        objects: slice.filter(e => e.kind === 'object').map((e) => {
          const key = (e as { key: string }).key
          const full = meta(key, store.get(key)!)
          return {
            ...full,
            customMetadata: listOptions?.include?.includes('customMetadata') ? full.customMetadata : undefined,
            httpMetadata: listOptions?.include?.includes('httpMetadata') ? full.httpMetadata : undefined,
          }
        }),
        delimitedPrefixes: slice.filter(e => e.kind === 'prefix').map(e => (e as { prefix: string }).prefix),
        truncated,
        cursor: truncated ? cursorKey(slice[slice.length - 1]!) : undefined,
      } as unknown as R2Objects
    },
    setUploaded: (key: string, uploaded: Date) => {
      const obj = store.get(key)
      if (!obj)
        throw new Error(`mock R2: no such key ${key}`)
      obj.uploaded = uploaded
    },
    allKeys: (prefix?: string) => sortedKeys(prefix),
    gatePut: (match: (key: string) => boolean) => makeGate(gates, match),
    gateGet: (match: (key: string) => boolean) => makeGate(getGates, match),
    multipartStats: () => ({ ...multipart }),
    // 分片上传：与 R2 一致，除最后一片外各片必须等长；complete 之前对象不可见
    createMultipartUpload: async (key: string, mpOptions?: R2MultipartOptions) => {
      check('put', key)
      multipart.created++
      const parts = new Map<number, Uint8Array>()
      let done = false
      return {
        key,
        uploadId: `upload-${multipart.created}`,
        uploadPart: async (partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob) => {
          check('put', key)
          if (done)
            throw new Error('mock R2: multipart upload already finished')
          const body = typeof ReadableStream !== 'undefined' && value instanceof ReadableStream
            ? new Uint8Array(await new Response(value).arrayBuffer())
            : await toBody(value as string | ArrayBuffer | ArrayBufferView | Blob)
          // 调用方可能复用缓冲区，这里必须拷贝
          parts.set(partNumber, body.slice())
          multipart.parts++
          return { partNumber, etag: `part-${partNumber}` }
        },
        abort: async () => {
          done = true
          multipart.aborted++
          parts.clear()
        },
        complete: async (uploaded: R2UploadedPart[]) => {
          check('put', key)
          const ordered = uploaded.map((part) => {
            const body = parts.get(part.partNumber)
            if (!body)
              throw new Error(`mock R2: unknown part ${part.partNumber}`)
            return body
          })
          const sizes = ordered.slice(0, -1).map(part => part.byteLength)
          if (new Set(sizes).size > 1 || (sizes.length > 0 && ordered[ordered.length - 1]!.byteLength > sizes[0]!))
            throw new Error('mock R2: all non-trailing parts must have the same length')
          const total = ordered.reduce((n, part) => n + part.byteLength, 0)
          const body = new Uint8Array(total)
          let offset = 0
          for (const part of ordered) {
            body.set(part, offset)
            offset += part.byteLength
          }
          done = true
          multipart.completed++
          const obj: StoredObject = {
            body,
            etag: `etag-${++etagSeq}`,
            uploaded: now(),
            httpMetadata: mpOptions?.httpMetadata as { contentType?: string } | undefined,
            customMetadata: mpOptions?.customMetadata ? { ...mpOptions.customMetadata } : undefined,
          }
          store.set(key, obj)
          return meta(key, obj) as unknown as R2Object
        },
      }
    },
    failOn: (op: FailRule['op'], match: (key: string) => boolean) => {
      const rule = { op, match }
      failRules.push(rule)
      return () => {
        const idx = failRules.indexOf(rule)
        if (idx >= 0)
          failRules.splice(idx, 1)
      }
    },
  }
  return bucket as unknown as MockR2Bucket
}
