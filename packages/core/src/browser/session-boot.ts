import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import type { ResolvedLaunchProxy } from '@mb-browser/shared'
import { settleRestoredSession } from './browser-context-utils.js'
import { hasSavedSessionData, promoteLatestSessionFiles } from './browser-restore.js'
import {
  clearLocalTestSearchPolicies,
  ensureWebDataDefaultSearch,
  managedSearchEngineForRegion,
  prefsHasManagedSearch,
  untrackSecureSearchPreferences,
  type SearchRegion,
} from './chromium-search.js'
import { fetchThroughProxy } from '../geo/proxy-fetch.js'
import { coreChild } from '../diagnostics/logger.js'
import { ensureModernBrowserProfile } from './profile-format.js'

export type { SearchRegion } from './chromium-search.js'
export type BrowserSessionBootResult = 'native' | 'recovered' | 'start' | 'restore-failed'

const DEFAULT_START_URL = 'https://www.google.com'

const MAINLAND_TIMEZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Kashgar',
  'Asia/Urumqi',
  'PRC',
])

const MANAGED_SEARCH_KEYWORDS = new Set(['mb-google', 'mb-baidu'])

export interface PrepareChromiumSessionPrefsOptions {
  countryCode?: string | null
  timezone?: string | null
  locale?: string | null
  /** 浏览器出口代理；探测 IP 国家时走同一出口。 */
  proxy?: ResolvedLaunchProxy | string | null
  /** 默认 true：经代理（或直连）探测出口国家。 */
  detectEgressCountry?: boolean
}

/**
 * 启动前对齐 Chromium Preferences：
 * - 会话恢复（SessionRestore：exit_type / restore_on_startup）
 * - 默认搜索：Web Data 为主（修正 No Search 的 http://{searchTerms}）；Preferences 为辅
 * - 仅在需要时解开 Secure Preferences 中搜索/会话相关 HMAC（不整文件删除）
 */
export async function prepareChromiumSessionPrefs(
  browserDir: string,
  options: PrepareChromiumSessionPrefsOptions = {},
): Promise<void> {
  await ensureModernBrowserProfile(browserDir)

  const defaultDir = join(browserDir, 'Default')
  await mkdir(defaultDir, { recursive: true })
  const prefsPath = join(defaultDir, 'Preferences')

  let prefs: Record<string, unknown> = {}
  try {
    prefs = JSON.parse(await readFile(prefsPath, 'utf8')) as Record<string, unknown>
  }
  catch {
    // 首次启动
  }

  let countryCode = options.countryCode?.trim().toUpperCase() || null
  if (!countryCode && options.detectEgressCountry !== false) {
    countryCode = await detectEgressCountryCode(options.proxy ?? null)
  }

  const region = resolveSearchRegion({
    countryCode,
    timezone: options.timezone,
    locale: options.locale,
  })

  const tracked = prefs.prefs && typeof prefs.prefs === 'object'
    ? (prefs.prefs as Record<string, unknown>).tracked_preferences_reset
    : undefined
  const restoreOnStartup = prefs.session && typeof prefs.session === 'object'
    ? (prefs.session as Record<string, unknown>).restore_on_startup
    : undefined
  // session 缺失 / restore 被 reset / 搜索 prefs 不对 / 曾 tracked reset → 解开相关 HMAC
  const needsSecureUntrack = Array.isArray(tracked)
    || !prefsHasManagedSearch(prefs, region)
    || restoreOnStartup !== 1

  if (needsSecureUntrack) {
    const secure = await untrackSecureSearchPreferences(defaultDir)
    coreChild({ phase: 'SessionBoot' }).info('session.boot.secure_untrack', 'secure prefs untracked', { secure })
  }

  if (prefs.prefs && typeof prefs.prefs === 'object') {
    const nested = { ...(prefs.prefs as Record<string, unknown>) }
    delete nested.tracked_preferences_reset
    prefs.prefs = nested
  }

  const profile = (prefs.profile && typeof prefs.profile === 'object'
    ? { ...(prefs.profile as Record<string, unknown>) }
    : {})
  profile.exit_type = 'Normal'
  profile.exited_cleanly = true
  prefs.profile = profile

  const session = (prefs.session && typeof prefs.session === 'object'
    ? { ...(prefs.session as Record<string, unknown>) }
    : {})
  session.restore_on_startup = 1
  prefs.session = session

  ensureDefaultSearchProvider(prefs, region)
  coreChild({ phase: 'SessionBoot' }).info('session.boot.search_region', 'default search region', {
    region,
    countryCode: countryCode ?? null,
    timezone: options.timezone ?? null,
  })

  await writeFile(prefsPath, JSON.stringify(prefs), 'utf8')

  // CloakBrowser 对 local_test_policies_for_next_startup 会 SIGTRAP，禁止写入
  await clearLocalTestSearchPolicies(browserDir)

  if (!hasUserCustomSearchProvider(prefs)) {
    try {
      const webData = await ensureWebDataDefaultSearch(defaultDir, region)
      coreChild({ phase: 'SessionBoot' }).info('session.boot.web_data', 'web data search patched', { webData })
    }
    catch (err) {
      coreChild({ phase: 'SessionBoot' }).warn('session.boot.web_data.fail', 'web data search patch failed', { err })
    }
  }
}

/** 大陆 CN → baidu；港澳台与其它 → google。 */
export function resolveSearchRegion(input: {
  countryCode?: string | null
  timezone?: string | null
  locale?: string | null
}): SearchRegion {
  const cc = input.countryCode?.trim().toUpperCase()
  if (cc === 'CN')
    return 'cn'
  if (cc === 'HK' || cc === 'TW' || cc === 'MO')
    return 'global'

  const tz = input.timezone?.trim() ?? ''
  if (MAINLAND_TIMEZONES.has(tz))
    return 'cn'
  if (tz === 'Asia/Hong_Kong' || tz === 'Asia/Taipei' || tz === 'Asia/Macau')
    return 'global'

  const locale = (input.locale ?? '').trim().toLowerCase()
  if (locale === 'zh-cn' || locale.startsWith('zh-cn-'))
    return 'cn'

  return 'global'
}

/** 经同一出口探测国家码（Cloudflare trace loc=XX）。失败返回 null。 */
export async function detectEgressCountryCode(
  proxy: ResolvedLaunchProxy | string | null,
): Promise<string | null> {
  try {
    const resolved = typeof proxy === 'string'
      ? { server: proxy }
      : proxy

    const response = await fetchThroughProxy(
      'https://cloudflare.com/cdn-cgi/trace',
      resolved,
      { method: 'GET', timeoutMs: 4_000 },
    )
    if (!response.ok)
      return null
    const text = await response.text()
    const match = text.match(/(?:^|\n)loc=([A-Z]{2})(?:\n|$)/)
    return match?.[1] ?? null
  }
  catch {
    return null
  }
}

function readManagedSearchKeyword(prefs: Record<string, unknown>): string | null {
  const data = prefs.default_search_provider_data
  if (!data || typeof data !== 'object')
    return null
  const template = (data as Record<string, unknown>).template_url_data
  if (!template || typeof template !== 'object')
    return null
  const keyword = (template as Record<string, unknown>).keyword
  return typeof keyword === 'string' ? keyword : null
}

function hasUserCustomSearchProvider(prefs: Record<string, unknown>): boolean {
  const keyword = readManagedSearchKeyword(prefs)
  if (!keyword)
    return false
  return !MANAGED_SEARCH_KEYWORDS.has(keyword)
}

function buildSearchTemplate(region: SearchRegion): Record<string, unknown> {
  const engine = managedSearchEngineForRegion(region)
  return {
    short_name: engine.shortName,
    keyword: engine.keyword,
    favicon_url: engine.faviconUrl,
    url: engine.url,
    suggestions_url: engine.suggestUrl,
    new_tab_url: engine.newTabUrl,
    ...(engine.imageUrl ? { image_url: engine.imageUrl } : {}),
    safe_for_autoreplace: false,
    date_created: '0',
    last_modified: '0',
  }
}

/** 写入托管默认搜索；用户自设引擎不覆盖；托管引擎可随区域切换。 */
export function ensureDefaultSearchProvider(
  prefs: Record<string, unknown>,
  region: SearchRegion,
): void {
  if (hasUserCustomSearchProvider(prefs))
    return

  // 必须连 url 一起比：曾出现 keyword=mb-google 但 url 仍是 http://{searchTerms}
  if (prefsHasManagedSearch(prefs, region))
    return

  prefs.default_search_provider = {
    ...(prefs.default_search_provider && typeof prefs.default_search_provider === 'object'
      ? prefs.default_search_provider as Record<string, unknown>
      : {}),
    enabled: true,
  }

  prefs.default_search_provider_data = {
    template_url_data: buildSearchTemplate(region),
  }
}

/**
 * 原生恢复失败时的降级：从 Session 文件提取 URL 重新打开标签。
 * 不保证完整会话（滚动位置/表单/窗口层级），但比“无标签启动失败”更接近用户预期。
 */
async function restoreTabsFromSessionFile(
  context: BrowserContext,
  browserDir: string,
): Promise<number> {
  const defaultDir = join(browserDir, 'Default')
  const candidates: Array<{ path: string, mtimeMs: number }> = []
  const addCandidate = async (path: string): Promise<void> => {
    try {
      const info = await stat(path)
      if (info.isFile())
        candidates.push({ path, mtimeMs: info.mtimeMs })
    }
    catch {
      // 文件不存在
    }
  }

  await addCandidate(join(defaultDir, 'Last Session'))
  try {
    const sessionsDir = join(defaultDir, 'Sessions')
    for (const name of await readdir(sessionsDir)) {
      if (name.startsWith('Session_'))
        await addCandidate(join(sessionsDir, name))
    }
  }
  catch {
    // 无 Sessions 目录
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const urls: string[] = []
  for (const candidate of candidates.slice(0, 2)) {
    try {
      const buffer = await readFile(candidate.path)
      const text = buffer.toString('utf8')
      for (const match of text.matchAll(/https?:\/\/[^\s"'<>\x00-\x1f]{3,}/g)) {
        const url = match[0].replace(/[),.;]+$/, '')
        if (url === 'https://www.google.com/' || url === 'https://www.google.com')
          continue
        if (!urls.includes(url))
          urls.push(url)
      }
    }
    catch {
      // 读取失败则尝试下一个
    }
    if (urls.length > 0)
      break
  }
  if (urls.length === 0)
    return 0

  const live = context.pages().filter(page => !page.isClosed())
  let opened = 0
  for (const url of urls.slice(0, 8)) {
    const page = live[opened] ?? await context.newPage()
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
    opened += 1
  }
  coreChild({ phase: 'SessionBoot' }).warn('session.boot.recovered', 'recovered tab URLs from Session file', { opened, degraded: true })
  return opened
}

/**
 * 唯一真源：Chromium 原生 SessionRestore（标签列表 + 前台选中）。
 * - 有 Session 数据且恢复出 tab → native
 * - 有 Session 数据但恢复失败 → restore-failed（不打开起始页、不装成功）
 * - 无 Session 数据（首次）→ 起始页 start
 * about:blank 由启动参数 ignoreDefaultArgs 滤掉。
 */
export async function bootBrowserSession(
  context: BrowserContext,
  browserDir: string,
): Promise<BrowserSessionBootResult> {
  // 强制 terminate 可能来不及把 Sessions/* 提升为 Last Session；启动前补一次。
  if (await promoteLatestSessionFiles(browserDir).catch(() => false))
    coreChild({ phase: 'SessionBoot' }).info('session.boot.promote', 'promoted newest Sessions files before restore')
  if (await hasSavedSessionData(browserDir)) {
    let nativeCount = await settleRestoredSession(context, 8_000)
    if (nativeCount === 0) {
      // 偶尔 Session 文件/恢复任务比窗口慢一拍：短暂等待后再读一次。
      coreChild({ phase: 'SessionBoot' }).warn('session.boot.native.empty', 'native restore empty; retrying once')
      await new Promise(resolve => setTimeout(resolve, 1_200))
      nativeCount = await settleRestoredSession(context, 4_000)
    }
    if (nativeCount > 0) {
      coreChild({ phase: 'SessionBoot' }).info('session.boot.native.ok', 'native restore ok', { tabs: nativeCount })
      return 'native'
    }
    const recovered = await restoreTabsFromSessionFile(context, browserDir)
    if (recovered > 0)
      return 'recovered'
    coreChild({ phase: 'SessionBoot' }).warn('session.boot.native.missed', 'native restore failed; no start-page fallback')
    return 'restore-failed'
  }

  await openDefaultStartPage(context)
  return 'start'
}

/** 首次启动（无 Session 文件）时打开起始页。 */
export async function openDefaultStartPage(context: BrowserContext): Promise<void> {
  const live = context.pages().filter(page => !page.isClosed())
  const page = live[0] ?? await context.newPage()
  for (const extra of live.slice(1))
    await extra.close().catch(() => {})

  coreChild({ phase: 'SessionBoot' }).info('session.boot.start_page', 'opening start page')
  await page.goto(DEFAULT_START_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {})
}

/** 强杀后 Chromium 会记 Crashed；同步前改回 Normal，便于下次原生 SessionRestore。 */
export async function markChromiumExitNormal(browserDir: string): Promise<void> {
  const prefsPath = join(browserDir, 'Default', 'Preferences')
  try {
    const raw = await readFile(prefsPath, 'utf8')
    const prefs = JSON.parse(raw) as Record<string, unknown>
    const profile = (prefs.profile && typeof prefs.profile === 'object'
      ? prefs.profile as Record<string, unknown>
      : {})
    profile.exit_type = 'Normal'
    profile.exited_cleanly = true
    prefs.profile = profile
    await writeFile(prefsPath, JSON.stringify(prefs), 'utf8')
  }
  catch {
    // Preferences 可能还不存在
  }
}
