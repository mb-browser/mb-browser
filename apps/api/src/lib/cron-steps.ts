import { LOG_EVENTS } from '@mb-browser/shared'
import { apiLogger } from './logger.js'

export interface CronStep {
  name: string
  run: () => Promise<unknown>
}

export interface CronStepResult {
  name: string
  ok: boolean
  durationMs: number
  error?: string
}

/**
 * 每日维护的各子任务逐项隔离执行——各自 try/catch、记录耗时与结果，
 * 失败交给 onFailure（发告警）；任何一步（含告警本身）失败都不影响后续步骤。
 */
export async function runCronSteps(
  steps: CronStep[],
  options: {
    onFailure?: (result: CronStepResult) => Promise<void>
    now?: () => number
  } = {},
): Promise<CronStepResult[]> {
  const now = options.now ?? Date.now
  const results: CronStepResult[] = []
  for (const step of steps) {
    const startedAt = now()
    let result: CronStepResult
    try {
      await step.run()
      result = { name: step.name, ok: true, durationMs: now() - startedAt }
      apiLogger.info(LOG_EVENTS.cronStep, 'cron step done', { step: step.name, durationMs: result.durationMs })
    }
    catch (err) {
      result = {
        name: step.name,
        ok: false,
        durationMs: now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      }
      apiLogger.error(LOG_EVENTS.cronStepFail, 'cron step failed', {
        step: step.name,
        durationMs: result.durationMs,
        err,
      })
      if (options.onFailure) {
        try {
          await options.onFailure(result)
        }
        catch (alertErr) {
          apiLogger.warn(LOG_EVENTS.cronStepFail, 'cron step failure alert failed', {
            step: step.name,
            error: alertErr instanceof Error ? alertErr.message : String(alertErr),
          })
        }
      }
    }
    results.push(result)
  }
  return results
}
