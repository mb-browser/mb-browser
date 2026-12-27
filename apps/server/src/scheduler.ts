import type { ScheduledTask } from '@mb-browser/api/app'

/**
 * ADR-025：进程内计划任务，与 wrangler.jsonc 的 crons 等价（均按 UTC）：
 * - error_rate：每 15 分钟（:00 / :15 / :30 / :45）
 * - daily：每天 03:00
 * 同一任务上一轮没跑完时跳过本轮，不叠加。
 */
export function nextRunAt(task: ScheduledTask, after: Date): Date {
  const next = new Date(after.getTime())
  next.setUTCSeconds(0, 0)
  if (task === 'error_rate') {
    next.setUTCMinutes(Math.floor(next.getUTCMinutes() / 15) * 15 + 15)
    return next
  }
  next.setUTCHours(3, 0, 0, 0)
  if (next.getTime() <= after.getTime())
    next.setUTCDate(next.getUTCDate() + 1)
  return next
}

export interface Scheduler {
  /** 不再排新任务（已在跑的继续）。 */
  stop: () => void
  /** 等正在跑的任务结束（关停时在关数据库之前调用）。 */
  idle: () => Promise<void>
}

export function startScheduler(
  run: (task: ScheduledTask) => Promise<void>,
  onError: (task: ScheduledTask, err: unknown) => void,
  now: () => Date = () => new Date(),
): Scheduler {
  const timers = new Map<ScheduledTask, NodeJS.Timeout>()
  const running = new Map<ScheduledTask, Promise<void>>()
  let stopped = false

  function arm(task: ScheduledTask) {
    if (stopped)
      return
    const delay = Math.max(0, nextRunAt(task, now()).getTime() - now().getTime())
    // setTimeout 上限约 24.8 天；这里最长 24 小时，不会溢出
    const timer = setTimeout(() => {
      arm(task)
      if (running.has(task))
        return
      running.set(task, run(task)
        .catch(err => onError(task, err))
        .finally(() => running.delete(task)))
    }, delay + 50)
    timer.unref()
    timers.set(task, timer)
  }

  arm('error_rate')
  arm('daily')
  return {
    stop() {
      stopped = true
      for (const timer of timers.values())
        clearTimeout(timer)
      timers.clear()
    },
    async idle() {
      await Promise.all(running.values())
    },
  }
}
