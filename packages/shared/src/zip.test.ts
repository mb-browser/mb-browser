import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { buildZip, crc32, isSafeZipEntryName, parseZip, type ZipEntry } from './zip.js'

function text(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function u16(n: number): number[] {
  return [n & 0xFF, (n >>> 8) & 0xFF]
}
function u32(n: number): number[] {
  return [n & 0xFF, (n >>> 8) & 0xFF, (n >>> 16) & 0xFF, (n >>> 24) & 0xFF]
}

/** 手工构 zip，便于测 deflate entry 与非法 entry 名（buildZip 本身会拒绝它们）。 */
function makeZip(
  entries: Array<{ name: string, data: Uint8Array, method?: 0 | 8, declaredSize?: number, rawPayload?: Uint8Array }>,
): Uint8Array {
  const chunks: number[] = []
  const central: number[] = []
  let offset = 0
  for (const e of entries) {
    const method = e.method ?? 0
    const payload = e.rawPayload ?? (method === 8 ? deflateRawSync(e.data) : e.data)
    const declared = e.declaredSize ?? e.data.length
    const nameBytes = [...text(e.name)]
    const crc = crc32(e.data)
    const local = [
      ...u32(0x0403_4b50), ...u16(20), ...u16(0), ...u16(method),
      ...u16(0), ...u16(0), ...u32(crc), ...u32(payload.length), ...u32(declared),
      ...u16(nameBytes.length), ...u16(0), ...nameBytes,
    ]
    chunks.push(...local, ...payload)
    central.push(
      ...u32(0x0201_4b50), ...u16(20), ...u16(20), ...u16(0), ...u16(method),
      ...u16(0), ...u16(0), ...u32(crc), ...u32(payload.length), ...u32(declared),
      ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0),
      ...u32(offset), ...nameBytes,
    )
    offset += local.length + payload.length
  }
  const cdSize = central.length
  const eocd = [
    ...u32(0x0605_4b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length),
    ...u32(cdSize), ...u32(offset), ...u16(0),
  ]
  return new Uint8Array([...chunks, ...central, ...eocd])
}

describe('zip codec', () => {
  it('crc32 matches IEEE reference vectors', () => {
    // 对照标准 CRC-32 已知值（曾因表构建 >>>8 笔误退化为近似常数）
    const known: Record<string, number> = {
      '': 0x0000_0000,
      a: 0xE8B7_BE43,
      hello: 0x3610_A686,
      '123456789': 0xCBF4_3926,
    }
    for (const [s, ref] of Object.entries(known))
      expect(crc32(text(s))).toBe(ref)
  })

  it('roundtrips STORE entries through buildZip/parseZip', async () => {
    const entries: ZipEntry[] = [
      { name: 'manifest.json', data: text('{"manifest_version":3}') },
      { name: 'content/index.js', data: text('console.log(1)') },
      { name: 'assets/icon.bin', data: new Uint8Array([0, 1, 2, 255]) },
    ]
    const parsed = await parseZip(buildZip(entries))
    expect(parsed).toEqual(entries)
  })

  it('decompresses DEFLATE entries with crc verification', async () => {
    const big = text('a'.repeat(10_000))
    const zip = makeZip([{ name: 'big.txt', data: big, method: 8 }])
    const parsed = await parseZip(zip)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.data).toEqual(big)
  })

  it('rejects crc-corrupted entries', async () => {
    const zip = makeZip([{ name: 'a.txt', data: text('hello') }])
    // STORE payload 起点：local header 30 + name 长度
    zip[30 + 5] = zip[30 + 5]! ^ 0xFF
    await expect(parseZip(zip)).rejects.toThrow(/crc/)
  })

  it('skips directory entries', async () => {
    const zip = makeZip([
      { name: 'dir/', data: new Uint8Array(0) },
      { name: 'dir/a.txt', data: text('a') },
    ])
    const parsed = await parseZip(zip)
    expect(parsed.map(e => e.name)).toEqual(['dir/a.txt'])
  })

  it('rejects zip-slip entry names', async () => {
    for (const bad of ['../evil', '/etc/passwd', 'C:\\Windows\\evil', 'a/../../b'])
      expect(isSafeZipEntryName(bad)).toBe(false)
    expect(isSafeZipEntryName('a/b.txt')).toBe(true)

    const zip = makeZip([{ name: '../evil.txt', data: text('x') }])
    await expect(parseZip(zip)).rejects.toThrow(/unsafe entry name/)
  })

  it('buildZip refuses unsafe names', () => {
    expect(() => buildZip([{ name: '../evil.txt', data: text('x') }])).toThrow(/unsafe/)
  })

  it('rejects by central-directory sizes before inflating anything', async () => {
    // 第一个 entry 的压缩数据是垃圾：若先解压就会抛 inflate 错误；预检必须先按声明大小拒绝
    const zip = makeZip([
      { name: 'a.bin', data: new Uint8Array(10), method: 8, rawPayload: new Uint8Array([0xFF, 0xFF, 0xFF]), declaredSize: 60 },
      { name: 'b.bin', data: new Uint8Array(10), method: 8, rawPayload: new Uint8Array([0xFF, 0xFF, 0xFF]), declaredSize: 60 },
    ])
    await expect(parseZip(zip, { maxTotalBytes: 100 })).rejects.toThrow(/size limit exceeded/)
  })

  it('aborts streaming inflate when output exceeds the declared size', async () => {
    // 头部谎报 10 字节，实际解压出 10 MB：必须在输出越过声明大小时中止，而不是先全部解压
    const bomb = new Uint8Array(10 * 1024 * 1024)
    const zip = makeZip([{ name: 'bomb.bin', data: bomb, method: 8, declaredSize: 10 }])
    await expect(parseZip(zip, { maxTotalBytes: 1024 })).rejects.toThrow(/exceeds declared size/)
  })

  it('enforces uncompressed size limit', async () => {
    const zip = makeZip([{ name: 'big.txt', data: text('a'.repeat(5000)), method: 8 }])
    await expect(parseZip(zip, { maxTotalBytes: 100 })).rejects.toThrow(/size limit/)
  })
})

describe('parseZip rejects duplicate entry names', () => {
  const dup = (a: string, b: string) => makeZip([
    { name: a, data: text('first') },
    { name: 'other.js', data: text('x') },
    { name: b, data: text('second') },
  ])

  it.each([
    ['exact duplicate', 'manifest.json', 'manifest.json'],
    ['case-insensitive', 'manifest.json', 'MANIFEST.JSON'],
    ['case-insensitive directory', 'Js/app.js', 'js/app.js'],
    ['NFC vs NFD', 'café.js', 'café.js'],
    ['"./" prefix resolves to the same file', 'manifest.json', './manifest.json'],
    ['empty segment resolves to the same file', 'js/app.js', 'js//app.js'],
  ])('%s', async (_label, a, b) => {
    await expect(parseZip(dup(a, b))).rejects.toThrow(/duplicate entry/)
  })

  it('rejects duplicates before inflating anything', async () => {
    const zip = makeZip([
      { name: 'a.js', data: text('x'), method: 8, rawPayload: new Uint8Array([0xFF, 0xFF, 0xFF]) },
      { name: 'A.js', data: text('y') },
    ])
    await expect(parseZip(zip)).rejects.toThrow(/duplicate entry/)
  })

  it('distinct names that merely share a prefix or differ by directory are fine', async () => {
    const entries = await parseZip(makeZip([
      { name: 'a.js', data: text('1') },
      { name: 'a.js.map', data: text('2') },
      { name: 'lib/a.js', data: text('3') },
      { name: 'lib/', data: new Uint8Array(0) },
      { name: 'lib/', data: new Uint8Array(0) },
    ]))
    expect(entries.map(e => e.name)).toEqual(['a.js', 'a.js.map', 'lib/a.js'])
  })
})
