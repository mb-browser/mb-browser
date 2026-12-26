/**
 * 列表刷新防乱序。每次请求取一个序号，只有最新序号的响应会被采纳。
 */
export function createLatestRequestGate(): { begin: () => number, isLatest: (ticket: number) => boolean } {
  let latest = 0
  return {
    begin: () => ++latest,
    isLatest: ticket => ticket === latest,
  }
}

/** 尾部防抖：一串密集调用只在最后一次之后 `waitMs` 执行一次。 */
export function trailingDebounce(fn: () => void, waitMs: number): (() => void) & { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  const debounced = (() => {
    if (timer)
      clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn()
    }, waitMs)
  }) as (() => void) & { cancel: () => void }
  debounced.cancel = () => {
    if (timer)
      clearTimeout(timer)
    timer = null
  }
  return debounced
}

/**
 * 按登录会话划界的列表刷新。
 * - 登出完成（`endSession`）后，在途响应一律作废，新的刷新不再发出，直到下一次登录（`beginSession`）；
 *   否则「停止并同步后登出」时最后一次 instances:changed 触发的刷新会把上一用户的列表写回，
 *   或者拿到 401 把主动登出显示成「会话已过期」。
 * - 登出进行中（`beginLogout`）刷新照常——停止与同步可能持续数分钟，列表要继续反映进度——
 *   但期间的 401 不当作会话过期处理。
 */
export function createSessionScopedRefresh(): {
  /** 取序号；会话已结束时返回 null，调用方不应发请求。 */
  begin: () => number | null
  /** 响应是否仍应采纳（最新一次，且期间没有登出）。 */
  shouldApply: (ticket: number) => boolean
  /** 401 是否应静默（用户正在主动登出，或已登出）。 */
  suppressSessionExpiry: () => boolean
  beginLogout: () => void
  cancelLogout: () => void
  endSession: () => void
  beginSession: () => void
} {
  let latest = 0
  let ended = false
  let loggingOut = false
  return {
    begin: () => ended ? null : ++latest,
    shouldApply: ticket => !ended && ticket === latest,
    suppressSessionExpiry: () => loggingOut || ended,
    beginLogout: () => {
      loggingOut = true
    },
    cancelLogout: () => {
      loggingOut = false
    },
    endSession: () => {
      ended = true
      loggingOut = false
      // 推进序号：登出后立刻重新登录时，上一会话的在途响应也不能被当成最新
      latest += 1
    },
    beginSession: () => {
      ended = false
      loggingOut = false
    },
  }
}

/**
 * renderer 是否应把这次 Stop 发给主进程。
 * 普通 Stop 进行中不重复发；但「跳过同步」必须能在带上传的 Stop 卡住时发出去（core 据此放弃实例并中止上传）。
 */
export function shouldSendStopRequest(input: {
  skipSync?: boolean
  /** 该实例已有 Stop 请求未返回。 */
  stopInFlight: boolean
  /** 该实例已有「跳过同步」请求未返回。 */
  skipInFlight: boolean
}): boolean {
  if (input.skipInFlight)
    return false
  if (input.skipSync)
    return true
  return !input.stopInFlight
}

/**
 * renderer 发起启动的结果。
 * `in_progress` 表示同一 Browser 已有启动请求未返回、这次没有发请求——不是成功，等待方应继续等。
 */
export type LaunchOutcome<T> =
  | { status: 'launched', instance: T }
  | { status: 'in_progress' }
  | { status: 'unavailable' }

export function isLaunchSettled<T>(outcome: LaunchOutcome<T>): outcome is { status: 'launched', instance: T } {
  return outcome.status === 'launched'
}
