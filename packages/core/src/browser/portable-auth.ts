import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserPlatform } from '@mb-browser/shared'
import { isBrowserPlatform, resolveNodePlatform } from '@mb-browser/shared'
import type { BrowserContext } from 'playwright-core'
import { coreChild } from '../diagnostics/logger.js'

/** 记录「本机 Cookie 库对应的 OS」；跨 OS sync 后据此决定是否注入 portable storageState。 */
export const MB_COOKIE_PLATFORM_FILE = '.mb-cookie-platform'

/** 隔离无法在本机 OSCrypt 解密的 Cookie 文件（不进 sync）。 */
export const MB_COOKIE_QUARANTINE_DIR = '.mb-cookie-quarantine'

/** Chromium Cookie 相关路径（相对 userDataDir）。 */
export const CHROMIUM_COOKIE_REL_PATHS = [
  'Default/Cookies',
  'Default/Cookies-journal',
  'Default/Network/Cookies',
  'Default/Network/Cookies-journal',
] as const

export type PortableAuthMode = 'none' | 'inject'

export interface PortableAuthPlan {
  mode: PortableAuthMode
  /** 是否因平台戳记不一致而需要隔离密文 Cookie。 */
  quarantineCookies: boolean
  recordedPlatform: BrowserPlatform | null
  currentPlatform: BrowserPlatform
}

export function resolveCurrentCookiePlatform(nodePlatform = process.platform): BrowserPlatform {
  return resolveNodePlatform(nodePlatform)
}

/** 戳记平台 ≠ 当前 OS → 需要 portable auth 注入。 */
export function planPortableAuth(
  recordedPlatform: BrowserPlatform | null,
  currentPlatform: BrowserPlatform,
): PortableAuthPlan {
  if (recordedPlatform && recordedPlatform !== currentPlatform) {
    return {
      mode: 'inject',
      quarantineCookies: true,
      recordedPlatform,
      currentPlatform,
    }
  }
  return {
    mode: 'none',
    quarantineCookies: false,
    recordedPlatform,
    currentPlatform,
  }
}

export async function readCookiePlatform(browserDir: string): Promise<BrowserPlatform | null> {
  try {
    const raw = (await readFile(join(browserDir, MB_COOKIE_PLATFORM_FILE), 'utf8')).trim()
    return isBrowserPlatform(raw) ? raw : null
  }
  catch {
    return null
  }
}

export async function writeCookiePlatform(
  browserDir: string,
  platform: BrowserPlatform,
): Promise<void> {
  await writeFile(join(browserDir, MB_COOKIE_PLATFORM_FILE), `${platform}\n`, 'utf8')
}

/**
 * 将密文 Cookie 库移出 Default，避免 Chromium 抱着解不开的条目、挡住注入的明文 Cookie。
 * @returns 实际移走的相对路径
 */
export async function quarantineForeignCookieStore(browserDir: string): Promise<string[]> {
  const quarantineRoot = join(browserDir, MB_COOKIE_QUARANTINE_DIR, String(Date.now()))
  const moved: string[] = []

  for (const rel of CHROMIUM_COOKIE_REL_PATHS) {
    const src = join(browserDir, ...rel.split('/'))
    try {
      await access(src)
    }
    catch {
      continue
    }
    await mkdir(quarantineRoot, { recursive: true })
    const dest = join(quarantineRoot, rel.replace(/\//g, '__'))
    await rename(src, dest)
    moved.push(rel)
  }

  if (moved.length > 0) {
    coreChild({ phase: 'PortableAuth' }).warn('auth.portable.quarantine', 'quarantined foreign cookie store', {
      files: moved.length,
    })
  }
  return moved
}

export interface PlaywrightStorageStateLike {
  cookies?: Array<{
    name: string
    value: string
    domain: string
    path?: string
    expires?: number
    httpOnly?: boolean
    secure?: boolean
    sameSite?: 'Strict' | 'Lax' | 'None'
  }>
  origins?: unknown
}

/** 启动后再次写入 Cookie（launch 时 storageState 偶发未生效时的兜底）。 */
export async function applyPortableAuthToContext(
  context: BrowserContext,
  storageState: unknown,
): Promise<number> {
  if (!storageState || typeof storageState !== 'object')
    return 0
  const state = storageState as PlaywrightStorageStateLike
  const cookies = Array.isArray(state.cookies) ? state.cookies : []
  if (cookies.length === 0)
    return 0

  const normalized = cookies
    .filter(c => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string')
    .map(c => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      expires: typeof c.expires === 'number' ? c.expires : undefined,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite: c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
        ? c.sameSite
        : 'Lax' as const,
    }))

  if (normalized.length === 0)
    return 0

  await context.addCookies(normalized)
  coreChild({ phase: 'PortableAuth' }).info('auth.portable.inject.success', 'injected cookies', { count: normalized.length })
  return normalized.length
}
