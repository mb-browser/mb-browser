import type { SyncPhase } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { coreChild } from '../diagnostics/logger.js'

/**
 * best-effort 上报同步失败：网络/鉴权异常只记日志。
 * 调用方通常在 catch 里正要抛出原始错误，这里不能再抛，否则会盖掉真正的失败原因。
 */
export function reportSyncFailure(
  api: Pick<ApiClient, 'reportSyncFailure'>,
  input: {
    browserId: string
    instanceId: string
    phase?: SyncPhase
    message: string
  },
): void {
  void api.reportSyncFailure(
    input.browserId,
    { phase: input.phase ?? 'unknown', message: input.message },
    input.instanceId,
  ).catch((err) => {
    coreChild({ phase: 'SyncFailure', browserId: input.browserId, instanceId: input.instanceId })
      .warn('sync.failure.report.fail', 'sync failure report failed', { err })
  })
}
