import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { coreChild } from '../diagnostics/logger.js'

/**
 * 本地 Browser profile 格式版本。
 * 低于此版本 → 清空重建；产品未正式上线，不做旧数据迁移。
 */
export const MB_PROFILE_FORMAT = 1

export const MB_PROFILE_FORMAT_FILE = '.mb-profile-format'

export type ProfileFormatEnsureResult = 'ok' | 'adopted' | 'reset'

/** 现行 Chromium SessionRestore 文件（跨 OS sync 后戳记偶发缺失时用于识别）。 */
async function hasChromiumSessionFiles(browserDir: string): Promise<boolean> {
  try {
    const names = await readdir(join(browserDir, 'Default', 'Sessions'))
    return names.some(name =>
      !name.startsWith('.')
      && (name.startsWith('Tabs_') || name.startsWith('Session_')),
    )
  }
  catch {
    return false
  }
}

/**
 * 确保 browserDir 为现行格式。
 * - 戳记齐全 → ok
 * - 戳记缺失但已有 Chromium Sessions → 补戳 adopted（**不**清会话；修跨机 sync）
 * - 否则 → 清空 Default / Local State，再写戳记
 */
export async function ensureModernBrowserProfile(
  browserDir: string,
): Promise<ProfileFormatEnsureResult> {
  await mkdir(browserDir, { recursive: true })
  const stampPath = join(browserDir, MB_PROFILE_FORMAT_FILE)

  let current = 0
  try {
    const raw = (await readFile(stampPath, 'utf8')).trim()
    current = Number.parseInt(raw, 10) || 0
  }
  catch {
    current = 0
  }

  if (current >= MB_PROFILE_FORMAT)
    return 'ok'

  // 跨机 pull 后戳记丢失：保留已同步的 Sessions
  if (await hasChromiumSessionFiles(browserDir)) {
    coreChild({ phase: 'ProfileFormat' }).warn('browser.profile.adopt', 'adopting profile without stamp; chromium sessions present')
    await writeFile(stampPath, `${MB_PROFILE_FORMAT}\n`, 'utf8')
    return 'adopted'
  }

  coreChild({ phase: 'ProfileFormat' }).warn('browser.profile.reset', 'discarding legacy browser profile data', {
    current: current || 'none',
    target: MB_PROFILE_FORMAT,
  })

  await rm(join(browserDir, 'Default'), { recursive: true, force: true }).catch(() => {})
  await rm(join(browserDir, 'Local State'), { force: true }).catch(() => {})

  await writeFile(stampPath, `${MB_PROFILE_FORMAT}\n`, 'utf8')
  return 'reset'
}
