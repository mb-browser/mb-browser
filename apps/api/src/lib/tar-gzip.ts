/** Worker bundle 物化用的最小 ustar tar + gzip。 */

const BLOCK = 512

function padOctal(value: number, size: number): string {
  const text = value.toString(8)
  if (text.length > size - 1)
    throw new Error(`octal overflow: ${value}`)
  return text.padStart(size - 1, '0') + '\0'
}

const encoder = new TextEncoder()

/**
 * 按 UTF-8 **字节**切分 ustar `prefix`（155）/ `name`（100）；放不下返回 null，由调用方写 PAX 头。
 */
function splitPath(pathBytes: Uint8Array): { prefix: Uint8Array, name: Uint8Array } | null {
  if (pathBytes.byteLength <= 100)
    return { prefix: new Uint8Array(0), name: pathBytes }
  // 从后往前找 '/'（0x2F 不会出现在 UTF-8 多字节序列内部）
  for (let i = Math.min(pathBytes.byteLength - 1, 155); i > 0; i--) {
    if (pathBytes[i] !== 0x2F)
      continue
    const name = pathBytes.subarray(i + 1)
    if (name.byteLength === 0 || name.byteLength > 100)
      return null
    return { prefix: pathBytes.subarray(0, i), name }
  }
  return null
}

function buildHeader(
  name: Uint8Array,
  prefix: Uint8Array,
  size: number,
  typeflag: '0' | 'x',
  mtime: number,
): Uint8Array {
  const header = new Uint8Array(BLOCK)
  const write = (offset: number, text: string, len: number) => {
    header.set(encoder.encode(text).subarray(0, len), offset)
  }
  header.set(name.subarray(0, 100), 0)
  write(100, padOctal(0o644, 8), 8)
  write(108, padOctal(0, 8), 8)
  write(116, padOctal(0, 8), 8)
  write(124, padOctal(size, 12), 12)
  write(136, padOctal(mtime, 12), 12)
  write(148, '        ', 8)
  write(156, typeflag, 1)
  if (prefix.byteLength > 0)
    header.set(prefix.subarray(0, 155), 345)
  write(257, 'ustar\0', 6)
  write(263, '00', 2)

  let checksum = 0
  for (let i = 0; i < BLOCK; i++)
    checksum += header[i]!
  write(148, padOctal(checksum, 8), 8)
  return header
}

/** PAX 记录 `"<len> path=<value>\n"`，len 为整条记录（含自身数字）的字节数。 */
function paxRecord(key: string, value: string): Uint8Array {
  const body = encoder.encode(` ${key}=${value}\n`)
  let len = body.byteLength + 1
  while (String(len).length + body.byteLength !== len)
    len = String(len).length + body.byteLength
  return encoder.encode(`${len} ${key}=${value}\n`)
}

function withData(header: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(BLOCK + Math.ceil(data.byteLength / BLOCK) * BLOCK)
  out.set(header, 0)
  out.set(data, BLOCK)
  return out
}

/** 条目的头部块：放得下用单个 ustar 头，否则前置一个携带完整路径的 PAX 扩展条目。 */
function entryHeaderBlocks(path: string, size: number): Uint8Array {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  const pathBytes = encoder.encode(normalized)
  const mtime = Math.floor(Date.now() / 1000)
  const split = splitPath(pathBytes)
  if (split)
    return buildHeader(split.name, split.prefix, size, '0', mtime)

  // 超出 ustar 容量：先写 PAX 扩展头携带完整路径（node-tar / GNU tar 均支持），ustar 字段放截断名兜底
  const pax = paxRecord('path', normalized)
  const fallback = encoder.encode(normalized.split('/').pop() || 'entry').subarray(0, 100)
  const paxName = encoder.encode('PaxHeader/').byteLength + fallback.byteLength <= 100
    ? new Uint8Array([...encoder.encode('PaxHeader/'), ...fallback])
    : fallback
  const paxEntry = withData(buildHeader(paxName, new Uint8Array(0), pax.byteLength, 'x', mtime), pax)
  const fileHeader = buildHeader(fallback, new Uint8Array(0), size, '0', mtime)
  const out = new Uint8Array(paxEntry.byteLength + BLOCK)
  out.set(paxEntry, 0)
  out.set(fileHeader, paxEntry.byteLength)
  return out
}

export function createTarEntry(path: string, data: Uint8Array): Uint8Array {
  const headers = entryHeaderBlocks(path, data.byteLength)
  const out = new Uint8Array(headers.byteLength + Math.ceil(data.byteLength / BLOCK) * BLOCK)
  out.set(headers, 0)
  out.set(data, headers.byteLength)
  return out
}

export function finalizeTar(entries: Uint8Array[]): Uint8Array {
  const end = new Uint8Array(BLOCK * 2)
  const parts = [...entries, end]
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export async function gzipBytes(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export async function buildTarGzip(
  files: Array<{ path: string, data: Uint8Array }>,
): Promise<Uint8Array> {
  const entries = files.map(f => createTarEntry(f.path, f.data))
  const tar = finalizeTar(entries)
  return gzipBytes(tar)
}

/** 流式打包的一个条目：`size` 必须等于 `body` 实际产出的字节数（tar 头先于数据写出）。 */
export interface TarStreamEntry {
  path: string
  size: number
  body: ReadableStream<Uint8Array>
}

/**
 * 逐条目产出 tar 字节（头 → 数据块 → 填充），任何时刻只持有当前这一个 chunk，
 * 不把文件或整个归档放进内存。
 */
export async function* tarChunks(entries: AsyncIterable<TarStreamEntry>): AsyncGenerator<Uint8Array> {
  for await (const entry of entries) {
    yield entryHeaderBlocks(entry.path, entry.size)
    let written = 0
    let drained = false
    const reader = entry.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done)
          break
        written += value.byteLength
        yield value
      }
      drained = true
    }
    finally {
      // 消费方中途放弃（上传失败等）时释放底层对象流
      if (!drained)
        await reader.cancel().catch(() => {})
    }
    // 头里的 size 与数据对不上时归档已损坏，必须中止而不是产出一个解不开的 bundle
    if (written !== entry.size)
      throw new Error(`tar entry size mismatch for ${entry.path}: header ${entry.size}, body ${written}`)
    const pad = (BLOCK - (written % BLOCK)) % BLOCK
    if (pad > 0)
      yield new Uint8Array(pad)
  }
  yield new Uint8Array(BLOCK * 2)
}

/** 把条目流打成 tar.gz 字节流；生成器抛出的错误会传给读取方。 */
export function tarGzipStream(entries: AsyncIterable<TarStreamEntry>): ReadableStream<Uint8Array> {
  const chunks = tarChunks(entries)
  const tar = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next()
      if (done)
        controller.close()
      else
        controller.enqueue(value)
    },
    async cancel(reason) {
      await chunks.return(reason)
    },
  })
  return tar.pipeThrough(new CompressionStream('gzip')) as ReadableStream<Uint8Array>
}
