/** 实例遥测用的 OS 平台（ADR-014）。 */
export const BROWSER_PLATFORMS = ['darwin', 'win32', 'linux'] as const

export type BrowserPlatform = typeof BROWSER_PLATFORMS[number]

export const PLATFORM_TAG_SLUGS: Record<BrowserPlatform, string> = {
  darwin: 'platform:mac',
  win32: 'platform:win',
  linux: 'platform:linux',
}

/** 内置平台标签定义（ADR-008 / ADR-014），首次调用 API 时写入种子。 */
export const DEFAULT_PLATFORM_TAG_DEFINITIONS = [
  { id: 'tag-platform-mac', slug: PLATFORM_TAG_SLUGS.darwin, label: 'macOS', color: '#0071e3', sortOrder: 10 },
  { id: 'tag-platform-win', slug: PLATFORM_TAG_SLUGS.win32, label: 'Windows', color: '#0078d4', sortOrder: 20 },
  { id: 'tag-platform-linux', slug: PLATFORM_TAG_SLUGS.linux, label: 'Linux', color: '#fcc624', sortOrder: 30 },
] as const

export function isBrowserPlatform(value: string): value is BrowserPlatform {
  return (BROWSER_PLATFORMS as readonly string[]).includes(value)
}

/** 把 Node/Electron `process.platform` 映射为遥测平台（仅 instances）。 */
export function resolveNodePlatform(nodePlatform: string): BrowserPlatform {
  if (nodePlatform === 'win32')
    return 'win32'
  if (nodePlatform === 'linux')
    return 'linux'
  return 'darwin'
}

/** 标记 Browser 由其他 Browser 克隆而来的标签 slug（ADR-014）。 */
export function cloneFromTagSlug(sourceBrowserId: string): string {
  return `clone:from-${sourceBrowserId.slice(0, 8)}`
}

/** 克隆流程设置的标签（平台 + 克隆来源）。 */
export function isCloneManagedTagSlug(slug: string): boolean {
  return slug.startsWith('platform:') || slug.startsWith('clone:')
}

/** 合并继承的用户标签与克隆流程管理的平台/来源标签。 */
export function collectCloneTagIds(
  sourceTags: readonly { id: string, slug: string }[],
  platformTagId: string,
  cloneTagId: string,
): string[] {
  const inherited = sourceTags
    .filter(tag => !isCloneManagedTagSlug(tag.slug))
    .map(tag => tag.id)
  return [...new Set([...inherited, platformTagId, cloneTagId])]
}
