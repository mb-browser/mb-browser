/**
 * 带上传的 Stop 进行中时，用户改选「跳过同步」——实例已被放弃、上传已中止且未 push。
 * 抛给最初等待上传的那次 Stop，让它不以「同步成功」返回。code 经 IPC 透传。
 */
export class StopAbandonedError extends Error {
  readonly code = 'stop_abandoned'

  constructor(browserId: string) {
    super(`Stop of ${browserId} was abandoned without syncing`)
    this.name = 'StopAbandonedError'
  }
}
