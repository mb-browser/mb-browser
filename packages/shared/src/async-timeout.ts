/**
 * 等待一个 Promise，超时后返回默认值（不再等待它）。
 * 用于主进程对话框：用户长时间不响应时按默认选项继续，不阻塞后续流程。
 * Promise 被拒绝时也返回默认值。
 */
export async function resolveWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
  onTimeout?: () => void,
): Promise<{ value: T, timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ value: T, timedOut: boolean }>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.()
      resolve({ value: fallback, timedOut: true })
    }, timeoutMs)
  })
  const settled = promise.then(
    value => ({ value, timedOut: false }),
    () => ({ value: fallback, timedOut: false }),
  )
  try {
    return await Promise.race([settled, timeout])
  }
  finally {
    clearTimeout(timer)
  }
}
