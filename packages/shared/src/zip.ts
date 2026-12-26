/**
 * 最小 ZIP 编解码（ADR-020 扩展包规范化），Web 标准实现，Worker / Node 通用。
 * - parseZip：读中央目录，支持 STORE(0) 与 DEFLATE(8)（DecompressionStream）。
 * - buildZip：STORE 方式确定性打包（Chromium 接受未压缩 entry）。
 * 不引入外部依赖，风格对齐 apps/desktop/src/main/zip-store.ts。
 */

export interface ZipEntry {
  name: string
  data: Uint8Array
}

const EOCD_SIGNATURE = 0x0605_4b50
const CD_SIGNATURE = 0x0201_4b50
const LOCAL_SIGNATURE = 0x0403_4b50

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++)
      c = c & 1 ? 0xEDB8_8320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buf: Uint8Array): number {
  let c = 0xFFFF_FFFF
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]!) & 0xFF]! ^ (c >>> 8)
  return (c ^ 0xFFFF_FFFF) >>> 0
}

function u16(view: DataView, off: number): number {
  return view.getUint16(off, true)
}
function u32(view: DataView, off: number): number {
  return view.getUint32(off, true)
}

/** 拒绝绝对路径 / 盘符 / 任意 .. 分段（zip-slip）。 */
export function isSafeZipEntryName(name: string): boolean {
  if (!name || name.startsWith('/') || name.startsWith('\\'))
    return false
  if (/^[A-Za-z]:[\\/]/.test(name))
    return false
  if (name.includes('\\'))
    return false
  return !name.split('/').some(seg => seg === '..')
}

/**
 * 流式 inflate，输出超过 `maxBytes` 立即中止——不信任头部声明的大小，
 * 解压炸弹不会先完整展开到内存再被拒绝。
 */
async function inflateRaw(bytes: Uint8Array, maxBytes: number, name: string): Promise<Uint8Array> {
  // 注意：不能直接包 bytes.buffer（subarray 会带上底层多余字节）；
  // 用 slice().buffer 保证 DOM / workers-types 两套 lib 都可编译。
  const buf = bytes.slice().buffer
  const reader = new Blob([buf])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done)
      break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error(`zip: "${name}" exceeds declared size`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.byteLength
  }
  return out
}

/**
 * 判重用的规范名——落盘后会指向同一个文件的写法归为同一个键：
 * NFC 归一（macOS 文件名）、大小写折叠（Windows / macOS 默认卷）、去掉 `.` 与空分段。
 */
function zipEntryIdentity(name: string): string {
  return name
    .normalize('NFC')
    .toLowerCase()
    .split('/')
    .filter(segment => segment !== '' && segment !== '.')
    .join('/')
}

export interface ParseZipOptions {
  /** 解压后总字节上限，超限抛错（防解压炸弹）。 */
  maxTotalBytes?: number
  /** 中央目录 entry 数上限。 */
  maxEntries?: number
}

export async function parseZip(
  bytes: Uint8Array,
  options: ParseZipOptions = {},
): Promise<ZipEntry[]> {
  const maxTotal = options.maxTotalBytes ?? 64 * 1024 * 1024
  const maxEntries = options.maxEntries ?? 5000
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 22)
    throw new Error('zip: too small')

  // EOCD 固定 22 字节 + 注释最长 64KB
  let eocd = -1
  const scanStart = Math.max(0, bytes.byteLength - 22 - 65_535)
  for (let i = bytes.byteLength - 22; i >= scanStart; i--) {
    if (u32(view, i) === EOCD_SIGNATURE) {
      eocd = i
      break
    }
  }
  if (eocd < 0)
    throw new Error('zip: EOCD not found')

  const entryCount = u16(view, eocd + 10)
  const cdOffset = u32(view, eocd + 16)
  if (entryCount > maxEntries)
    throw new Error(`zip: too many entries (${entryCount})`)

  // 解压前先按中央目录声明的 uncompSize 累加预检，超过上限直接拒绝
  // 同一趟里拒绝重名条目。不同使用方对重名的取舍不一致
  // （审查方取第一个 manifest.json，落盘方后写覆盖先写），放行即等于审查的不是最终生效的那份
  const decoder = new TextDecoder()
  const seenNames = new Set<string>()
  let declaredTotal = 0
  let scan = cdOffset
  for (let n = 0; n < entryCount; n++) {
    if (scan + 46 > bytes.byteLength || u32(view, scan) !== CD_SIGNATURE)
      throw new Error(`zip: bad central directory at ${scan}`)
    declaredTotal += u32(view, scan + 24)
    if (declaredTotal > maxTotal)
      throw new Error('zip: uncompressed size limit exceeded')
    const scanNameLen = u16(view, scan + 28)
    const scanName = decoder.decode(bytes.subarray(scan + 46, scan + 46 + scanNameLen))
    if (!scanName.endsWith('/')) {
      const identity = zipEntryIdentity(scanName)
      if (seenNames.has(identity))
        throw new Error(`zip: duplicate entry "${scanName}"`)
      seenNames.add(identity)
    }
    scan += 46 + scanNameLen + u16(view, scan + 30) + u16(view, scan + 32)
  }

  const entries: ZipEntry[] = []
  let total = 0
  let off = cdOffset
  for (let n = 0; n < entryCount; n++) {
    if (u32(view, off) !== CD_SIGNATURE)
      throw new Error(`zip: bad central directory at ${off}`)
    const method = u16(view, off + 10)
    const crcStored = u32(view, off + 16)
    const compSize = u32(view, off + 20)
    const uncompSize = u32(view, off + 24)
    const nameLen = u16(view, off + 28)
    const extraLen = u16(view, off + 30)
    const commentLen = u16(view, off + 32)
    const localOff = u32(view, off + 42)
    const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen))

    if (name.endsWith('/')) {
      // 目录 entry 跳过
      off += 46 + nameLen + extraLen + commentLen
      continue
    }
    if (!isSafeZipEntryName(name))
      throw new Error(`zip: unsafe entry name "${name}"`)
    if (method !== 0 && method !== 8)
      throw new Error(`zip: unsupported method ${method} for "${name}"`)

    // 本地头名称/扩展长度可能与中央目录不同，须按本地头取数据区
    if (u32(view, localOff) !== LOCAL_SIGNATURE)
      throw new Error(`zip: bad local header at ${localOff}`)
    const localNameLen = u16(view, localOff + 26)
    const localExtraLen = u16(view, localOff + 28)
    const dataStart = localOff + 30 + localNameLen + localExtraLen
    const comp = bytes.subarray(dataStart, dataStart + compSize)

    let data: Uint8Array
    if (method === 8)
      data = await inflateRaw(comp, Math.min(uncompSize, maxTotal - total), name)
    else
      data = comp.slice()

    if (data.byteLength !== uncompSize)
      throw new Error(`zip: size mismatch for "${name}"`)
    if (crc32(data) !== crcStored)
      throw new Error(`zip: crc mismatch for "${name}"`)

    total += data.byteLength
    if (total > maxTotal)
      throw new Error('zip: uncompressed size limit exceeded')

    entries.push({ name, data })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function dosDateTime(ms: number): { date: number, time: number } {
  const d = new Date(ms)
  const year = Math.max(1980, d.getFullYear())
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2))
  return { date, time }
}

/** STORE 打包，输出确定性字节（固定时间戳）。 */
export function buildZip(entries: ZipEntry[], timestampMs = 315_532_800_000): Uint8Array {
  const encoder = new TextEncoder()
  const { date, time } = dosDateTime(timestampMs)
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    if (!isSafeZipEntryName(entry.name))
      throw new Error(`zip: unsafe entry name "${entry.name}"`)
    const nameBytes = encoder.encode(entry.name)
    const crc = crc32(entry.data)

    const local = new Uint8Array(30 + nameBytes.byteLength)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, LOCAL_SIGNATURE, true)
    lv.setUint16(4, 20, true) // version needed
    lv.setUint16(6, 0, true) // flags
    lv.setUint16(8, 0, true) // method STORE
    lv.setUint16(10, time, true)
    lv.setUint16(12, date, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, entry.data.byteLength, true)
    lv.setUint32(22, entry.data.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)

    chunks.push(local, entry.data)

    const cd = new Uint8Array(46 + nameBytes.byteLength)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, CD_SIGNATURE, true)
    cv.setUint16(4, 20, true) // version made by
    cv.setUint16(6, 20, true) // version needed
    cv.setUint16(8, 0, true) // flags
    cv.setUint16(10, 0, true) // method
    cv.setUint16(12, time, true)
    cv.setUint16(14, date, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, entry.data.byteLength, true)
    cv.setUint32(24, entry.data.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint16(30, 0, true) // extra
    cv.setUint16(32, 0, true) // comment
    cv.setUint16(34, 0, true) // disk
    cv.setUint16(36, 0, true) // internal attrs
    cv.setUint32(38, 0, true) // external attrs
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    central.push(cd)

    offset += local.byteLength + entry.data.byteLength
  }

  const cdOffset = offset
  let cdSize = 0
  for (const c of central)
    cdSize += c.byteLength

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, EOCD_SIGNATURE, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)
  ev.setUint16(20, 0, true)

  const out = new Uint8Array(offset + cdSize + 22)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.byteLength
  }
  for (const c of central) {
    out.set(c, pos)
    pos += c.byteLength
  }
  out.set(eocd, pos)
  return out
}
