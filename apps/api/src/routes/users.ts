import { Hono } from 'hono'
import type { AdminUserInput, AdminUserUpdateInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import {
  deleteUser,
  getUserById,
  insertUser,
  listUsers,
  PasswordPolicyError,
  rowToPublic,
  updateUser,
  USER_ROLES,
  USER_STATUSES,
} from '../lib/users.js'
import { apiError, parseJsonObject } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

/**
 * users 表没有 CHECK 约束，role / status 写进去什么就是什么。
 * 未知的 status 会让账号既不是 active 也绕过「最后一个管理员」保护（它只认 'disabled'），所以在入口按枚举拒绝。
 * 返回不合法的字段名；全部合法返回 null。
 */
function invalidUserField(body: Record<string, unknown>): string | null {
  const optionalString = (value: unknown, nullable = false) =>
    value === undefined || typeof value === 'string' || (nullable && value === null)
  if (!optionalString(body.username))
    return 'username'
  if (!optionalString(body.password))
    return 'password'
  if (!optionalString(body.nickname, true))
    return 'nickname'
  if (!optionalString(body.avatar, true))
    return 'avatar'
  if (body.role !== undefined && !(USER_ROLES as readonly unknown[]).includes(body.role))
    return 'role'
  if (body.status !== undefined && !(USER_STATUSES as readonly unknown[]).includes(body.status))
    return 'status'
  return null
}

export const usersRouter = new Hono<AppEnv>()

usersRouter.use('*', adminOnlyMiddleware)

usersRouter.get('/', async (c) => {
  const users = await listUsers(c.env.DB)
  return c.json(users)
})

usersRouter.get('/:id', async (c) => {
  const row = await getUserById(c.env.DB, c.req.param('id'))
  if (!row)
    return apiError(c, 404, 'user_not_found', 'User not found')
  return c.json(rowToPublic(row))
})

usersRouter.post('/', async (c) => {
  const body = await parseJsonObject<AdminUserInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  const invalid = invalidUserField(body as unknown as Record<string, unknown>)
  if (invalid)
    return apiError(c, 400, 'invalid_body', `Invalid ${invalid}`)
  if (!body.username?.trim())
    return apiError(c, 400, 'username_required', 'Username is required')

  try {
    const user = await insertUser(c.env.DB, body)
    return c.json(user, 201)
  }
  catch (err) {
    if (err instanceof PasswordPolicyError)
      return apiError(c, 400, err.code, err.message)
    const message = err instanceof Error ? err.message : 'Failed to create user'
    if (message.includes('UNIQUE'))
      return apiError(c, 409, 'username_exists', 'Username already exists')
    return apiError(c, 400, 'user_create_failed', message)
  }
})

usersRouter.put('/:id', async (c) => {
  const id = c.req.param('id')
  const body = await parseJsonObject<AdminUserUpdateInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  const invalid = invalidUserField(body as unknown as Record<string, unknown>)
  if (invalid)
    return apiError(c, 400, 'invalid_body', `Invalid ${invalid}`)
  if (body.username !== undefined && !body.username.trim())
    return apiError(c, 400, 'username_required', 'Username is required')
  const actor = c.get('authUser')

  if (actor?.sub === id) {
    if (body.status === 'disabled')
      return apiError(c, 400, 'cannot_disable_self', 'Cannot disable your own account')
    if (body.role === 'user')
      return apiError(c, 400, 'cannot_demote_self', 'Cannot demote your own account')
  }

  try {
    const user = await updateUser(c.env.DB, id, body)
    return c.json(user)
  }
  catch (err) {
    if (err instanceof PasswordPolicyError)
      return apiError(c, 400, err.code, err.message)
    const message = err instanceof Error ? err.message : 'Failed to update user'
    if (message === 'User not found')
      return apiError(c, 404, 'user_not_found', message)
    return apiError(c, 400, 'user_update_failed', message)
  }
})

usersRouter.delete('/:id', async (c) => {
  const id = c.req.param('id')
  const actor = c.get('authUser')
  if (actor?.sub === id)
    return apiError(c, 400, 'cannot_delete_self', 'Cannot delete your own account')

  try {
    await deleteUser(c.env.DB, id, actor ? { id: actor.sub, username: actor.username } : undefined)
    return c.json({ ok: true })
  }
  catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to delete user'
    if (message === 'User not found')
      return apiError(c, 404, 'user_not_found', message)
    return apiError(c, 400, 'user_delete_failed', message)
  }
})
