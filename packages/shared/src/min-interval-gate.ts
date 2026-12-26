/**
 * 限制一类动作的频率——距上一次放行不足 `intervalMs` 时拒绝。
 * 用于崩溃诊断包上传：一个循环里反复出现的 unhandledRejection 不应每次都打包上传。
 */
export function createMinIntervalGate(intervalMs: number, now: () => number = Date.now): { tryEnter: () => boolean } {
  let last: number | null = null
  return {
    tryEnter() {
      const current = now()
      // 时钟回拨时 current < last：按已过期处理，不能因此永久拒绝
      if (last !== null && current >= last && current - last < intervalMs)
        return false
      last = current
      return true
    },
  }
}
