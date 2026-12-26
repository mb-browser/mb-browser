import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { coreChild } from '../diagnostics/logger.js'
import { hasLocalBrowserData, hasSavedSessionData } from './browser-restore.js'
import { MB_PROFILE_FORMAT, MB_PROFILE_FORMAT_FILE } from './profile-format.js'

export type SessionPrecheckId
  = | 'profile_dir'
    | 'format_stamp'
    | 'exit_type'
    | 'session_files'
    | 'session_nonempty'

export interface SessionPrecheckItem {
  id: SessionPrecheckId
  ok: boolean
  /**
   * error → 阻断 Start；warn → 仅提示（如 format stamp 缺失，Start 仍会走 ensureModern 重置）。
   */
  severity: 'error' | 'warn' | 'info'
  /** 稳定可翻译的消息码；客户端按 id + messageCode 映射本地化文案。 */
  messageCode?: string
  params?: Record<string, string | number>
  /** 英文 fallback / 技术详情。 */
  message: string
}

export interface SessionPrecheckResult {
  /** 无 error 级失败即可启动；warn 不阻断。 */
  ok: boolean
  /** 稳定可翻译的提示码；客户端映射本地化文案。 */
  advisoryCode?: string
  /** 英文 fallback：仅表示磁盘健康，不保证 Chromium SessionRestore 一定成功。 */
  advisory: string
  checks: SessionPrecheckItem[]
}

async function readProfileFormat(browserDir: string): Promise<number | null> {
  try {
    const raw = (await readFile(join(browserDir, MB_PROFILE_FORMAT_FILE), 'utf8')).trim()
    const n = Number.parseInt(raw, 10)
    return Number.isFinite(n) ? n : null
  }
  catch {
    return null
  }
}

async function readExitType(browserDir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(browserDir, 'Default', 'Preferences'), 'utf8')
    const prefs = JSON.parse(raw) as { profile?: { exit_type?: string } }
    return typeof prefs.profile?.exit_type === 'string' ? prefs.profile.exit_type : null
  }
  catch {
    return null
  }
}

async function sessionPayloadBytes(browserDir: string): Promise<number> {
  const defaultDir = join(browserDir, 'Default')
  const files = [
    join(defaultDir, 'Last Session'),
    join(defaultDir, 'Current Session'),
    join(defaultDir, 'Last Tabs'),
    join(defaultDir, 'Current Tabs'),
  ]
  let total = 0
  for (const path of files) {
    try {
      const info = await stat(path)
      if (info.isFile())
        total += info.size
    }
    catch {
      // missing
    }
  }
  try {
    const names = await readdir(join(defaultDir, 'Sessions'))
    for (const name of names) {
      if (name.startsWith('.'))
        continue
      try {
        const info = await stat(join(defaultDir, 'Sessions', name))
        if (info.isFile())
          total += info.size
      }
      catch {
        // skip
      }
    }
  }
  catch {
    // 没有 Sessions/ 目录
  }
  return total
}

/**
 * 启动前 / 手动：磁盘侧 Session 健康预检（不启动 Chromium）。
 * 通过 ≠ 保证下次 SessionRestore 一定成功。
 */
export async function precheckBrowserSession(
  browserDir: string,
): Promise<SessionPrecheckResult> {
  const startedAt = Date.now()
  const finish = (result: SessionPrecheckResult): SessionPrecheckResult => {
    const failed = result.checks.filter(c => !c.ok && c.severity === 'error').length
    const warned = result.checks.filter(c => !c.ok && c.severity === 'warn').length
    coreChild({ phase: 'SessionPrecheck' }).info('session.precheck.done', 'session precheck finished', {
      ok: result.ok,
      checks: result.checks.length,
      failed,
      warned,
      elapsedMs: Date.now() - startedAt,
    })
    return result
  }

  const checks: SessionPrecheckItem[] = []
  const advisory = 'Disk health check only — does not guarantee session restore will succeed.'

  const hasLocal = await hasLocalBrowserData(browserDir)
  if (!hasLocal) {
    checks.push({
      id: 'profile_dir',
      ok: true,
      severity: 'info',
      messageCode: 'profile_missing',
      message: 'No local profile yet (first launch).',
    })
    return finish({ ok: true, advisoryCode: 'disk_only', advisory, checks })
  }

  checks.push({
    id: 'profile_dir',
    ok: true,
    severity: 'info',
    messageCode: 'profile_present',
    message: 'Local profile directory is present.',
  })

  const format = await readProfileFormat(browserDir)
  if (format == null) {
    checks.push({
      id: 'format_stamp',
      ok: false,
      severity: 'warn',
      messageCode: 'format_missing',
      message: 'Profile format stamp is missing. Next start may reset local profile data.',
    })
  }
  else if (format < MB_PROFILE_FORMAT) {
    checks.push({
      id: 'format_stamp',
      ok: false,
      severity: 'warn',
      messageCode: 'format_outdated',
      params: { format, required: MB_PROFILE_FORMAT },
      message: `Profile format is outdated (${format} < ${MB_PROFILE_FORMAT}). Next start may reset local profile data.`,
    })
  }
  else {
    checks.push({
      id: 'format_stamp',
      ok: true,
      severity: 'info',
      messageCode: 'format_current',
      params: { format },
      message: `Profile format stamp is current (v${format}).`,
    })
  }

  const exitType = await readExitType(browserDir)
  if (exitType == null) {
    checks.push({
      id: 'exit_type',
      ok: true,
      severity: 'info',
      messageCode: 'exit_type_unset',
      message: 'Preferences exit_type not set yet (acceptable for new profiles).',
    })
  }
  else if (exitType !== 'Normal') {
    checks.push({
      id: 'exit_type',
      ok: false,
      severity: 'error',
      messageCode: 'exit_type_unclean',
      params: { exitType },
      message: `Last browser exit was unclean (exit_type=${exitType}). Session restore may fail.`,
    })
  }
  else {
    checks.push({
      id: 'exit_type',
      ok: true,
      severity: 'info',
      messageCode: 'exit_type_normal',
      message: 'Last exit_type is Normal.',
    })
  }

  const hasSession = await hasSavedSessionData(browserDir)
  if (!hasSession) {
    checks.push({
      id: 'session_files',
      ok: true,
      severity: 'info',
      messageCode: 'session_files_missing',
      message: 'No saved session files (first launch or empty session).',
    })
    checks.push({
      id: 'session_nonempty',
      ok: true,
      severity: 'info',
      messageCode: 'session_nonempty_skipped',
      message: 'Skipped non-empty check (no session markers).',
    })
  }
  else {
    checks.push({
      id: 'session_files',
      ok: true,
      severity: 'info',
      messageCode: 'session_files_present',
      message: 'Session marker files are present.',
    })
    const bytes = await sessionPayloadBytes(browserDir)
    if (bytes <= 0) {
      checks.push({
        id: 'session_nonempty',
        ok: false,
        severity: 'error',
        messageCode: 'session_empty',
        message: 'Session files are present but empty.',
      })
    }
    else {
      checks.push({
        id: 'session_nonempty',
        ok: true,
        severity: 'info',
        messageCode: 'session_nonempty',
        params: { bytes },
        message: `Session payload looks non-empty (${bytes} bytes).`,
      })
    }
  }

  return finish({
    ok: !checks.some(c => !c.ok && c.severity === 'error'),
    advisoryCode: 'disk_only',
    advisory,
    checks,
  })
}

/** 供 Start 拦截：拼接 error 级失败原因。 */
export function formatSessionPrecheckFailure(result: SessionPrecheckResult): string {
  const failed = result.checks
    .filter(c => !c.ok && c.severity === 'error')
    .map(c => c.message)
  if (failed.length === 0)
    return 'Session precheck failed.'
  return `Session precheck failed:\n- ${failed.join('\n- ')}`
}
