import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Chromium `Last Version` / CloakBrowser 版本串的主版本号。 */
export function chromiumMajorVersion(version: string): number {
  const match = /^(\d+)/.exec(version.trim())
  return match ? Number.parseInt(match[1]!, 10) : 0
}

/**
 * profile 主版本 > 本机二进制主版本时，启动常会 SIGTRAP/崩溃
 *（例如 Linux Cloak 146 写入的 Sessions 被 macOS Cloak 145 打开）。
 */
export function isChromiumProfileNewerThanBinary(
  profileVersion: string,
  binaryVersion: string,
): boolean {
  const profileMajor = chromiumMajorVersion(profileVersion)
  const binaryMajor = chromiumMajorVersion(binaryVersion)
  return profileMajor > 0 && binaryMajor > 0 && profileMajor > binaryMajor
}

export async function readProfileLastVersion(browserDir: string): Promise<string | null> {
  try {
    const raw = (await readFile(join(browserDir, 'Last Version'), 'utf8')).trim()
    return raw || null
  }
  catch {
    return null
  }
}

export function formatChromiumVersionMismatchError(
  profileVersion: string,
  binaryVersion: string,
): string {
  return [
    `Chromium profile Last Version ${profileVersion} is newer than local CloakBrowser ${binaryVersion}.`,
    'Opening it can crash (e.g. Linux 146 → macOS 145).',
    'Prefer Admin/Desktop Clone with a platform-specific browser, or align CloakBrowser majors across machines.',
    'Do not use the same Browser id for session sync across mismatched Chromium majors.',
  ].join(' ')
}
