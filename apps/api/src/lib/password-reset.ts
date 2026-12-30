import { checkPasswordPolicy, passwordPolicyMessage } from '@mb-browser/shared'
import { hashPassword } from './password.js'
import { accountLockoutKey, changePasswordLockoutKey } from './lockout-keys.js'

/**
 * 运维侧「忘记口令」恢复：服务端之外（mb-server 子命令 / wrangler-kit）直接改库。
 * 副作用与 Admin 重置口令（users.ts updateUser）一致：换哈希、吊销该用户全部会话、清登录与改密的失败计数。
 * 语句清单是唯一真源：自建经 D1 接口执行，Cloudflare 渲染成 SQL 文件交给 `wrangler d1 execute`。
 * 本文件不引用 Worker 全局类型（D1Database / Env），wrangler-kit 才能直接导入。
 */

/** D1Database 的最小结构子集；真实 D1Database 与自建的 SQLite / PG 适配器都满足。 */
export interface D1LikeStatement {
  bind(...values: unknown[]): D1LikeStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
}
export interface D1Like {
  prepare(query: string): D1LikeStatement
  batch(statements: D1LikeStatement[]): Promise<unknown>
}

export interface SqlStatement {
  sql: string
  params: string[]
}

export interface PasswordResetTarget {
  id: string
  username: string
}

export type PasswordResetErrorCode = 'user_not_found' | 'password_policy'

export class PasswordResetError extends Error {
  constructor(readonly code: PasswordResetErrorCode, message: string) {
    super(message)
    this.name = 'PasswordResetError'
  }
}

/** 与 users.ts 的 likeEscape 同义；这里不引 users.ts，免得把整套业务模块拖进运维脚本。 */
function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, m => `\\${m}`)
}

export function assertResettablePassword(password: string): void {
  const violation = checkPasswordPolicy(password)
  if (violation)
    throw new PasswordResetError('password_policy', passwordPolicyMessage(violation))
}

export function passwordResetStatements(user: PasswordResetTarget, passwordHash: string, now: string): SqlStatement[] {
  const name = user.username.toLowerCase()
  return [
    { sql: 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', params: [passwordHash, now, user.id] },
    { sql: 'DELETE FROM refresh_tokens WHERE user_id = ?', params: [user.id] },
    { sql: 'DELETE FROM sessions WHERE user_id = ?', params: [user.id] },
    {
      sql: `DELETE FROM login_lockouts WHERE username = ? OR username = ? OR username LIKE ? ESCAPE '\\'`,
      params: [accountLockoutKey(name), changePasswordLockoutKey(user.id), `${likeEscape(name)}|%`],
    },
  ]
}

export function sqlLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

/** 把占位符替换成字面量，供 `wrangler d1 execute --file`。语句文本本身不含 `?` 以外的占位。 */
export function renderSqlScript(statements: SqlStatement[]): string {
  return statements.map(({ sql, params }) => {
    const parts = sql.split('?')
    if (parts.length - 1 !== params.length)
      throw new Error(`placeholder count mismatch: ${sql}`)
    return `${parts.reduce((out, part, i) => out + sqlLiteral(params[i - 1]!) + part)};`
  }).join('\n')
}

export function findUserByUsernameSql(username: string): string {
  return `SELECT id, username, status FROM users WHERE username = ${sqlLiteral(username)}`
}

export interface PasswordResetResult {
  id: string
  username: string
  status: string
}

/** 自建（SQLite / PostgreSQL）路径：直接经 D1 接口执行。 */
export async function resetUserPassword(db: D1Like, username: string, password: string, now = new Date()): Promise<PasswordResetResult> {
  assertResettablePassword(password)
  const user = await db.prepare('SELECT id, username, status FROM users WHERE username = ?')
    .bind(username)
    .first<PasswordResetResult>()
  if (!user)
    throw new PasswordResetError('user_not_found', `user not found: ${username}`)
  const statements = passwordResetStatements(user, await hashPassword(password), now.toISOString())
  await db.batch(statements.map(({ sql, params }) => db.prepare(sql).bind(...params)))
  return user
}
