/**
 * ADR-025：Worker `ctx.waitUntil` 的 Node 实现。请求返回后继续执行的任务（审计、日志落库等）
 * 登记在这里；退出前等它们跑完（有上限），避免重启丢写入。
 */
export interface BackgroundTracker {
  waitUntil: (promise: Promise<unknown>) => void
  passThroughOnException: () => void
  /** 等待已登记任务全部结束；超时返回 false。 */
  drain: (timeoutMs: number) => Promise<boolean>
  readonly pending: number
}

export function createBackgroundTracker(onError: (err: unknown) => void): BackgroundTracker {
  const inflight = new Set<Promise<unknown>>()
  return {
    waitUntil(promise) {
      const tracked = promise.catch(onError).finally(() => inflight.delete(tracked))
      inflight.add(tracked)
    },
    passThroughOnException() {},
    async drain(timeoutMs) {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(resolve, timeoutMs, false)
      })
      try {
        // 任务里可能再登记新任务，循环到真正清空为止
        while (inflight.size > 0) {
          const settled = await Promise.race([Promise.allSettled([...inflight]).then(() => true as const), timeout])
          if (!settled)
            return false
        }
        return true
      }
      finally {
        clearTimeout(timer)
      }
    },
    get pending() {
      return inflight.size
    },
  }
}
