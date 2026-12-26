import { createExportRegistry, sweepStaleExportTempDirs } from '@mb-browser/core'
import { LOG_EVENTS } from '@mb-browser/shared'
import { desktopLogger } from './logger.js'

/**
 * 进行中的导出登记。
 * 退出流程不等导出；不登记的话 `finishQuit` 的强制退出会跳过导出的 finally，把明文 profile 留在临时目录。
 */
export const packageExports = createExportRegistry()

/** 中止后等待清理的上限：复制 / 加密循环逐文件检查中止信号，正常在一两个文件内停下。 */
const EXPORT_ABORT_TIMEOUT_MS = 15_000

export async function abortPackageExportsForQuit(): Promise<void> {
  const result = await packageExports.abortAll(EXPORT_ABORT_TIMEOUT_MS)
  if (result.timedOut) {
    desktopLogger.error(
      LOG_EVENTS.desktopPackageExportAbortTimeout,
      'package export did not finish cleaning up before quit; plaintext may remain in the temp dir until the next start',
      { aborted: result.aborted, timeoutMs: EXPORT_ABORT_TIMEOUT_MS },
    )
  }
  else if (result.aborted > 0) {
    desktopLogger.info(LOG_EVENTS.desktopPackageExportAborted, 'aborted package exports before quit', { aborted: result.aborted })
  }
}

/** 启动清扫：上次崩溃 / 被杀 / 强制退出留下的导出明文。单实例锁之后调用，此时本应用没有进行中的导出。 */
export async function sweepLeftoverPackageExports(): Promise<void> {
  try {
    const removed = await sweepStaleExportTempDirs()
    if (removed.length > 0)
      desktopLogger.warn(LOG_EVENTS.desktopPackageExportSweep, 'removed leftover package export temp dirs', { count: removed.length })
  }
  catch (err) {
    desktopLogger.warn(LOG_EVENTS.desktopPackageExportSweepFail, 'failed to sweep leftover package export temp dirs', { err })
  }
}
