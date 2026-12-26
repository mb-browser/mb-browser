import { openAsBlob } from 'node:fs'
import { readFile } from 'node:fs/promises'

/**
 * 以文件为后端的 Blob，fetch 上传时按需流式读取，不把整个 bundle 读进内存再拷一份。
 * Blob 可重复读取，重定向 / 重试仍然安全（不像一次性 ReadableStream 需要 `duplex: 'half'`）。
 * 运行时缺 `openAsBlob`（Node < 19.8）时回退整体读取。
 */
export async function openFileBlob(path: string, type: string): Promise<Blob> {
  if (typeof openAsBlob === 'function')
    return openAsBlob(path, { type })
  const buf = await readFile(path)
  const copy = new Uint8Array(buf.byteLength)
  copy.set(buf)
  return new Blob([copy], { type })
}
