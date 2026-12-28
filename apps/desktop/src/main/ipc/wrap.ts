import { randomUUID } from 'node:crypto'
import {
  ApiHttpError,
  SessionExpiredError,
  ServerProbeError,
  SessionLoginError,
  SyncConflictError,
  SyncIntegrityError,
  SyncPullFailedError,
  SyncLockLostError,
  StartCancelledError,
  getOrphanedPackageLicenseId,
  runWithTrace,
  type TraceContext,
} from '@mb-browser/core'
import { isLaunchErrorCode, LOG_EVENTS, type LogContext, type SyncConflictInfo } from '@mb-browser/shared'
import type { IpcErrorInfo, IpcResult } from '../../preload/index.js'
import { desktopLogger } from '../logger.js'
import { resetBrowserRuntime } from '../browser-manager.js'
import { LocalizedIpcError } from '../localized-error.js'
import { noteClientUpgradeRequired, reportClientUpgradeRequired } from '../update-check.js'

export function isSessionExpired(err: unknown): boolean {
  if (err instanceof SessionExpiredError)
    return true
  const message = err instanceof Error ? err.message : String(err)
  return /session expired/i.test(message)
}

/**
 * 把 core 错误转成可跨 Electron IPC 的结构化结果。
 * 直接 throw 会丢 status/code/conflict，renderer 只能靠字符串匹配。
 */
export function toIpcError(err: unknown, traceId?: string): IpcErrorInfo {
  if (err instanceof LocalizedIpcError) {
    return { code: err.code, message: err.message, traceId }
  }
  if (err instanceof SyncConflictError) {
    return {
      code: 'sync_conflict',
      message: err.message,
      conflict: err.info,
      traceId,
    }
  }
  // 自建服务器地址校验失败：server_<原因>，renderer 映射为可行动的提示
  if (err instanceof ServerProbeError)
    return { code: `server_${err.code}`, message: err.message, traceId }
  if (err instanceof SyncPullFailedError || err instanceof SyncLockLostError || err instanceof StartCancelledError)
    return { code: err.code, message: err.message, traceId }
  // 拉取未完成、本机为空时拒绝上传——带 code 才透传，其余完整性错误仍按 unknown 上报
  if (err instanceof SyncIntegrityError && err.code)
    return { code: err.code, message: err.message, traceId }
  // 带上传的 Stop 被随后的「跳过同步」放弃（core 的 StopAbandonedError）。按 code 识别，renderer 不把它当失败提示
  if (err instanceof Error && (err as { code?: unknown }).code === 'stop_abandoned')
    return { code: 'stop_abandoned', message: err.message, traceId }
  // 启动链错误（代理内核、geo、二进制校验）带稳定 code，透传给 renderer 映射文案
  if (err instanceof Error && isLaunchErrorCode((err as { code?: unknown }).code))
    return { code: (err as unknown as { code: string }).code, message: err.message, traceId }
  // Session 预检失败由 controller 以普通 Error 抛出（formatSessionPrecheckFailure），按固定前缀识别
  if (err instanceof Error && err.message.startsWith('Session precheck failed'))
    return { code: 'session_precheck_failed', message: err.message, traceId }
  if (err instanceof SessionLoginError) {
    return {
      code: err.code ?? 'unknown',
      message: err.message,
      ...(err.status > 0 ? { status: err.status } : {}),
      traceId,
    }
  }
  if (err instanceof ApiHttpError) {
    const body = err.body as { headVersion?: string, traceId?: string, quota?: unknown } | null
    return {
      code: err.code ?? `http_${err.status}`,
      message: err.message,
      status: err.status,
      traceId: err.traceId ?? body?.traceId ?? traceId,
      ...(body?.quota === 'browsers' || body?.quota === 'storage' ? { quota: body.quota } : {}),
      ...(body?.headVersion ? { conflict: { headVersion: body.headVersion } as SyncConflictInfo } : {}),
    }
  }
  if (isSessionExpired(err)) {
    resetBrowserRuntime()
    return { code: 'session_expired', message: 'Session expired', traceId }
  }
  const message = err instanceof Error ? err.message : String(err)
  if (/fetch failed|ECONNREFUSED/i.test(message))
    return { code: 'api_unavailable', message, traceId }
  if (/is running\. Stop it before/i.test(message))
    return { code: 'browser_running', message, traceId }
  return { code: 'unknown', message, traceId }
}

function traceContext(traceId: string, channel: string, ctx?: LogContext): TraceContext {
  return { ...ctx, traceId, channel }
}

function logIpcFailure(channel: string, traceId: string, err: unknown, ctx?: LogContext): void {
  desktopLogger.child(traceContext(traceId, channel, ctx)).error(
    LOG_EVENTS.ipcCallFail,
    'IPC handler failed',
    { err },
  )
}

/** 统一包装：成功 resolve data，失败 resolve 结构化错误（不再 reject）。 */
export async function wrapIpc<T>(
  channel: string,
  fn: () => Promise<T> | T,
  ctx?: LogContext,
): Promise<IpcResult<T>> {
  const traceId = randomUUID()
  return runWithTrace(traceContext(traceId, channel, ctx), async () => {
    try {
      return { ok: true, data: await fn(), traceId }
    }
    catch (err) {
      const error = toIpcError(err, traceId)
      // 服务端要求升级客户端：除了这次调用的报错，再全局提示一次（带下载入口）
      if (error.code === 'client_upgrade_required')
        reportClientUpgradeRequired()
      // 导出失败且许可未能撤销——让界面提示用户去 Admin 吊销
      const orphanedLicenseId = getOrphanedPackageLicenseId(err)
      if (orphanedLicenseId)
        error.orphanedLicenseId = orphanedLicenseId
      logIpcFailure(channel, traceId, err, ctx)
      return { ok: false, error, traceId }
    }
  })
}

/** 保持原始返回契约的 handler：失败记录后继续 reject。 */
export async function withIpcLog<T>(
  channel: string,
  fn: () => Promise<T> | T,
  ctx?: LogContext,
): Promise<T> {
  const traceId = randomUUID()
  return runWithTrace(traceContext(traceId, channel, ctx), async () => {
    try {
      return await fn()
    }
    catch (err) {
      noteClientUpgradeRequired(err)
      logIpcFailure(channel, traceId, err, ctx)
      throw err
    }
  })
}
