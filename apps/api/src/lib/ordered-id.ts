/**
 * 按生成顺序排序的 UUIDv7（RFC 9562）。
 * 用于需要「同一毫秒内也按插入顺序排」的日志类表：SQL 不依赖 SQLite 的 rowid（PostgreSQL 没有），
 * 改用 `ORDER BY created_at, id`。同一进程内同一毫秒的多次调用由 12 位计数器保证严格递增；
 * 计数器用尽时借用下一毫秒，时间戳只增不减（时钟回拨时沿用上一次的时间戳）。
 */
let lastMs = 0
let counter = 0

export function orderedId(nowMs: number = Date.now()): string {
  if (nowMs > lastMs) {
    lastMs = nowMs
    counter = 0
  }
  else {
    counter++
    if (counter > 0xFFF) {
      lastMs++
      counter = 0
    }
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes.subarray(8))
  let ms = lastMs
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256
    ms = Math.floor(ms / 256)
  }
  bytes[6] = 0x70 | (counter >> 8)
  bytes[7] = counter & 0xFF
  bytes[8] = 0x80 | (bytes[8]! & 0x3F)
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
