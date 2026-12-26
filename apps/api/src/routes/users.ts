import { Hono, type Context } from 'hono'
import type { AdminUserApproveInput, AdminUserInput, AdminUserTrialInput, AdminUserUpdateInput, UserStatus } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { getTrialSettings } from '../lib/trial.js'
import {
  approvePendingUser,
  ASSIGNABLE_USER_STATUSES,
  deleteUser,
  listUserIdentitySummaries,
  rejectPendingUser,
  setUserTrial,
  UserLifecycleError,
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
  if (body.status !== undefined && !(ASSIGNABLE_USER_STATUSES as readonly unknown[]).includes(body.status))
    return 'status'
  return null
}

export const usersRouter = new Hono<AppEnv>()

usersRouter.use('*', adminOnlyMiddleware)

/** `?status=pending` 即 Admin「待审批」筛选。 */
usersRouter.get('/', async (c) => {
  const status = c.req.query('status')
  if (status !== undefined && !(USER_STATUSES as readonly string[]).includes(status))
    return apiError(c, 400, 'invalid_body', 'Invalid status filter')
  const users = await listUsers(c.env.DB, { status: status as UserStatus | undefined })
  return c.json(users)
})

usersRouter.get('/:id', async (c) => {
  const id = c.req.param('id')
  const row = await getUserById(c.env.DB, id)
  if (!row)
    return apiError(c, 404, 'user_not_found', 'User not found')
  const identities = await listUserIdentitySummaries(c.env.DB, id)
  return c.json(rowToPublic(row, identities.get(id) ?? []))
})

function lifecycleError(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof UserLifecycleError) {
    const status = err.code === 'user_not_found' ? 404 : err.code === 'user_not_pending' ? 409 : 400
    return apiError(c, status, err.code, err.message)
  }
  throw err
}

/** ADR-023：放行 pending 账号（默认开始试用期）。 */
usersRouter.post('/:id/approve', async (c) => {
  const body = (await parseJsonObject<AdminUserApproveInput>(c)) ?? {}
  if (body.trial !== undefined && typeof body.trial !== 'boolean')
    return apiError(c, 400, 'invalid_body', 'trial must be a boolean')
  try {
    const { durationDays } = await getTrialSettings(c.env.DB)
    return c.json(await approvePendingUser(c.env.DB, c.req.param('id'), { trial: body.trial ?? true, durationDays }))
  }
  catch (err) {
    return lifecycleError(c, err)
  }
})

usersRouter.post('/:id/reject', async (c) => {
  try {
    return c.json(await rejectPendingUser(c.env.DB, c.req.param('id')))
  }
  catch (err) {
    return lifecycleError(c, err)
  }
})

/** 设置 / 延长 / 清空试用到期时间（二选一：trialExpiresAt 或 extendDays）。 */
usersRouter.put('/:id/trial', async (c) => {
  const body = await parseJsonObject<AdminUserTrialInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  const hasExpires = 'trialExpiresAt' in body
  const hasExtend = body.extendDays !== undefined
  if (hasExpires === hasExtend)
    return apiError(c, 400, 'invalid_body', 'Provide exactly one of trialExpiresAt or extendDays')
  if (hasExtend && typeof body.extendDays !== 'number')
    return apiError(c, 400, 'invalid_body', 'extendDays must be a number')
  try {
    return c.json(await setUserTrial(c.env.DB, c.req.param('id'), body))
  }
  catch (err) {
    return lifecycleError(c, err)
  }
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
