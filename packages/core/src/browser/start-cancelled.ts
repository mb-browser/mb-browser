/** 启动中收到 Stop，启动被取消并已回滚（子进程、定时器、锁）。code 经 IPC 透传。 */
export class StartCancelledError extends Error {
  readonly code = 'start_cancelled'

  constructor(browserId: string) {
    super(`Start of ${browserId} was cancelled`)
    this.name = 'StartCancelledError'
  }
}
