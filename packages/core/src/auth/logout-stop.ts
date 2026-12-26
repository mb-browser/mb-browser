import type { RunningInstance, StopAllInstancesOptions, StopInstanceOptions } from '../browser/controller.js'

/**
 * 登出前停止全部实例。
 * `BrowserController.stopAllInstances()` 是为应用退出设计的：上传失败后会以「跳过同步」重试，实例被放弃。
 * 登出不同——用户还在场，同步失败应中止登出并让用户选择重试或放弃，而不是悄悄丢掉这次会话的改动。
 */
export interface LogoutStopController {
  getRunningInstances: () => Array<Pick<RunningInstance, 'instanceId' | 'browserId' | 'lockLost'>>
  stopInstance: (instanceId: string, options?: StopInstanceOptions) => Promise<unknown>
  stopAllInstances: (options?: StopAllInstancesOptions) => Promise<unknown>
}

export interface LogoutStopFailure {
  instanceId: string
  browserId: string
  /**
   * - sync_failed：停止 / 上传抛错，实例保留在 error 状态可重试；
   * - lock_lost：锁已被接管，停止只会放弃本机改动（未执行停止）；
   * - still_running：停止调用返回后实例仍在。
   */
  reason: 'sync_failed' | 'lock_lost' | 'still_running'
  message?: string
}

export interface LogoutStopOutcome {
  failed: LogoutStopFailure[]
}

export async function stopInstancesForLogout(
  controller: LogoutStopController,
  options: { skipSync?: boolean } = {},
): Promise<LogoutStopOutcome> {
  const failed: LogoutStopFailure[] = []

  if (options.skipSync) {
    // 用户已确认放弃未同步的改动
    await controller.stopAllInstances({ skipSync: true })
  }
  else {
    for (const instance of controller.getRunningInstances()) {
      if (instance.lockLost) {
        failed.push({ instanceId: instance.instanceId, browserId: instance.browserId, reason: 'lock_lost' })
        continue
      }
      try {
        await controller.stopInstance(instance.instanceId, { source: 'logout' })
      }
      catch (err) {
        // 等待期间用户对该实例明确选择了「跳过同步」（core 以 stop_abandoned 结束等待中的 Stop）：不是同步失败
        if ((err as { code?: unknown } | null)?.code === 'stop_abandoned')
          continue
        failed.push({
          instanceId: instance.instanceId,
          browserId: instance.browserId,
          reason: 'sync_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  for (const instance of controller.getRunningInstances()) {
    if (!failed.some(item => item.instanceId === instance.instanceId))
      failed.push({ instanceId: instance.instanceId, browserId: instance.browserId, reason: 'still_running' })
  }
  return { failed }
}
