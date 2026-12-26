import { hashPassword } from './password.js'
import { ensureTagDefinitionBySlug } from './browser-tags.js'
import { isLocalDev } from './env.js'
import { checkPasswordPolicy, DEFAULT_PLATFORM_TAG_DEFINITIONS, PASSWORD_MIN_LENGTH } from '@mb-browser/shared'

const DEFAULT_ADMIN_USERNAME = 'admin'
/** 仅本地开发（ENVIRONMENT=local）且未配置 INITIAL_ADMIN_PASSWORD 时使用。 */
export const DEFAULT_DEV_ADMIN_PASSWORD = 'IgNDM84KjGxrcWyT'

/** 首个管理员口令与其他设置口令的入口共用 shared 的下限。 */
export const INITIAL_ADMIN_PASSWORD_MIN_LENGTH = PASSWORD_MIN_LENGTH

export type InitialAdminPasswordState = 'missing' | 'too_short' | 'ok'

function initialAdminPassword(env: Env): string {
  const value = (env as unknown as { INITIAL_ADMIN_PASSWORD?: string }).INITIAL_ADMIN_PASSWORD
  // 这里的 trim 是对 secret 传输形态的归一（粘贴带进来的换行；put-secrets 上传前也 trim），
  // 得到的值再按 shared 的口令规则校验。表单提交的口令不 trim。
  return typeof value === 'string' ? value.trim() : ''
}

export function initialAdminPasswordState(env: Env): InitialAdminPasswordState {
  const password = initialAdminPassword(env)
  if (!password)
    return 'missing'
  return checkPasswordPolicy(password) === null ? 'ok' : 'too_short'
}

export function hasInitialAdminPassword(env: Env): boolean {
  return initialAdminPasswordState(env) === 'ok'
}

function isUniqueViolation(err: unknown): boolean {
  return /UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))
}

/**
 * 首个管理员种子：只在 users 表为空时创建，删除或改名 admin 后不会复活。
 * 口令来自 INITIAL_ADMIN_PASSWORD；生产未配置则不创建（Setup 检查报未就绪）。
 * 配置了但过短时在任何环境都不创建：管理员用户名固定，弱口令等于公开入口。
 */
export async function ensureDefaultAdmin(db: D1Database, env: Env): Promise<void> {
  const anyUser = await db.prepare('SELECT 1 FROM users LIMIT 1').first()
  if (anyUser)
    return

  const state = initialAdminPasswordState(env)
  if (state === 'too_short')
    return
  const password = state === 'ok'
    ? initialAdminPassword(env)
    : (isLocalDev(env) ? DEFAULT_DEV_ADMIN_PASSWORD : undefined)
  if (!password)
    return

  const id = crypto.randomUUID()
  const passwordHash = await hashPassword(password)
  const permissions = JSON.stringify(['*:*:*'])

  try {
    await db
      .prepare(
        `INSERT INTO users (id, username, password_hash, nickname, avatar, role, permissions, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        DEFAULT_ADMIN_USERNAME,
        passwordHash,
        'Administrator',
        '', // 无默认头像；Admin 为空时显示内置占位图
        'admin',
        permissions,
        'active',
      )
      .run()
  }
  catch (err) {
    // 空库上并发的两次首登都会走到这里；输掉的一方撞用户名唯一约束，管理员其实已建好
    if (!isUniqueViolation(err))
      throw err
  }
}

/** 写入 platform:mac / platform:win / platform:linux 标签定义（幂等）。 */
export async function ensureDefaultPlatformTags(db: D1Database): Promise<void> {
  for (const tag of DEFAULT_PLATFORM_TAG_DEFINITIONS) {
    await ensureTagDefinitionBySlug(db, tag.slug, tag.label, {
      id: tag.id,
      color: tag.color,
      sortOrder: tag.sortOrder,
    })
  }
}
