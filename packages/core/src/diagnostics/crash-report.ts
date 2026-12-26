import type { DesktopCrashReport } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'

export const CRASH_MESSAGE_MAX_CHARS = 1_000
export const CRASH_STACK_MAX_CHARS = 8_000
/** 同一指纹（kind + message + processType）在该窗口内只报一次。 */
export const CRASH_DEDUP_WINDOW_MS = 10 * 60 * 1000
/** 防止崩溃循环刷爆 D1：每窗口最多上报条数。 */
export const CRASH_MAX_PER_WINDOW = 10
export const CRASH_WINDOW_MS = 60 * 60 * 1000

export interface CrashEnvironment {
  appVersion: string
  electronVersion?: string
  platform: string
  arch: string
  machineId?: string
  /** 仅用于脱敏，不会写入上报内容。 */
  homeDir?: string
}

export interface CrashInput {
  kind: DesktopCrashReport['kind']
  message: string
  stack?: string
  processType?: string
  reason?: string
  exitCode?: number
  crashId?: string
  occurredAt?: string
}

/**
 * 上报前脱敏：用户目录替换为 ~，去掉 Bearer/令牌查询参数，再按上限截断。
 * 不做过度正则清洗，避免把正常堆栈改得不可读。
 */
export function sanitizeCrashText(
  text: string,
  options?: { homeDir?: string, maxChars?: number },
): string {
  let out = text
  if (options?.homeDir)
    out = out.split(options.homeDir).join('~')
  out = out.replace(/(Bearer\s+)[\w.-]+/gi, '$1[redacted]')
  out = out.replace(/\b(access_token|refresh_token|token)=([^\s&]+)/gi, '$1=[redacted]')
  return out.slice(0, options?.maxChars ?? CRASH_MESSAGE_MAX_CHARS)
}

export function buildCrashReport(
  input: CrashInput,
  environment: CrashEnvironment,
  now: Date = new Date(),
): DesktopCrashReport {
  const message = sanitizeCrashText(input.message.trim() || 'unknown', {
    homeDir: environment.homeDir,
    maxChars: CRASH_MESSAGE_MAX_CHARS,
  })
  const stack = input.stack
    ? sanitizeCrashText(input.stack, {
        homeDir: environment.homeDir,
        maxChars: CRASH_STACK_MAX_CHARS,
      })
    : undefined

  return {
    kind: input.kind,
    message,
    stack,
    processType: input.processType,
    reason: input.reason,
    exitCode: input.exitCode,
    crashId: input.crashId,
    appVersion: environment.appVersion,
    electronVersion: environment.electronVersion,
    platform: environment.platform,
    arch: environment.arch,
    machineId: environment.machineId,
    occurredAt: input.occurredAt ?? now.toISOString(),
  }
}

export interface CrashReporterOptions {
  api: Pick<ApiClient, 'reportCrash'>
  environment: CrashEnvironment
  /** 未登录时不上报（本地文件日志仍会记录）。 */
  isEnabled?: () => boolean
  now?: () => number
  onError?: (err: unknown) => void
}

/** 返回同步的 report 函数：绝不抛错，也绝不阻塞调用方。 */
export function createCrashReporter(options: CrashReporterOptions): (input: CrashInput) => void {
  const now = options.now ?? Date.now
  const seen = new Map<string, number>()
  let windowStartedAt = 0
  let sentInWindow = 0

  return (input: CrashInput) => {
    if (options.isEnabled && !options.isEnabled())
      return

    const at = now()
    const fingerprint = `${input.kind}|${input.processType ?? ''}|${input.message.slice(0, 200)}`
    const lastSentAt = seen.get(fingerprint)
    if (lastSentAt != null && at - lastSentAt < CRASH_DEDUP_WINDOW_MS)
      return

    if (at - windowStartedAt >= CRASH_WINDOW_MS) {
      windowStartedAt = at
      sentInWindow = 0
    }
    if (sentInWindow >= CRASH_MAX_PER_WINDOW)
      return

    seen.set(fingerprint, at)
    sentInWindow += 1

    const report = buildCrashReport(input, options.environment, new Date(at))
    void options.api.reportCrash(report).catch((err) => {
      options.onError?.(err)
    })
  }
}
