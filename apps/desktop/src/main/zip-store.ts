/**
 * 最小 ZIP（STORE / 无压缩），仅用于导出少量文本诊断文件。
 * 避免引入 archiver/jszip 依赖。
 */
import { writeFile } from 'node:fs/promises'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++)
      c = c & 1 ? (0xEDB8_8320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xFFFF_FFFF
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]!) & 0xFF]! ^ (c >>> 8)
  return (c ^ 0xFFFF_FFFF) >>> 0
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n, 0)
  return b
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n, 0)
  return b
}

export interface ZipStoreEntry {
  name: string
  data: Buffer
}

/** 生成无压缩 ZIP 字节；name 使用正斜杠路径。 */
export function buildStoreZip(entries: ZipStoreEntry[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const data = entry.data
    const crc = crc32(data)
    const local = Buffer.concat([
      u32(0x0403_4B50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(nameBuf.length),
      u16(0),
      nameBuf,
      data,
    ])
    parts.push(local)

    central.push(Buffer.concat([
      u32(0x0201_4B50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(nameBuf.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      nameBuf,
    ]))
    offset += local.length
  }

  const centralDir = Buffer.concat(central)
  const end = Buffer.concat([
    u32(0x0605_4B50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ])

  return Buffer.concat([...parts, centralDir, end])
}

/** 写入无压缩 ZIP。name 使用正斜杠路径。 */
export async function writeStoreZip(destPath: string, entries: ZipStoreEntry[]): Promise<void> {
  await writeFile(destPath, buildStoreZip(entries))
}
