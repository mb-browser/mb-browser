import { Hono } from 'hono'
import { LOG_EVENTS, type Browser, type CreateBrowserInput, type UpdateBrowserInput } from '@mb-browser/shared'
import {
  capabilitiesForAccessRole,
  findActiveUserById,
  hasActiveBrowserLock,
  recordBrowserAccessAudit,
  requireBrowserAccess,
} from '../lib/browser-access.js'
import { accessToView, rowToBrowser } from '../lib/browser-row.js'
import { listBrowsersFiltered, parseBrowserListFilters } from '../lib/browser-list.js'
import { getTagsForBrowsers } from '../lib/browser-tags.js'
import { requestLog } from '../lib/request-log.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { purgeBrowserObjectsLogged } from '../lib/browser-purge.js'
import { assertTrialBrowserQuota, TrialLimitError } from '../lib/trial.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const browsersRouter = new Hono<AppEnv>()

// 注意：不要在此 router 上 use('*', adminMetadataWrite)。
// Hono 同前缀多 mount 时，宽中间件会先拦掉 sibling 的 sync credentials / data POST。

async function loadBrowserRow(db: D1Database, id: string): Promise<Record<string, unknown> | null> {
  const row = await db.prepare(
    `SELECT b.*, g.name AS group_name, u.username AS owner_username
     FROM browsers b
     LEFT JOIN browser_groups g ON g.id = b.group_id
     LEFT JOIN users u ON u.id = b.owner_user_id
     WHERE b.id = ?`,
  ).bind(id).first()
  return row as Record<string, unknown> | null
}

/** Browser 基本字段的长度上限。 */
const MAX_BROWSER_NAME_LENGTH = 200
const MAX_USER_AGENT_LENGTH = 1024
const MAX_FINGERPRINT_SEED_LENGTH = 200

type FieldResult<T> = { ok: true, value: T } | { ok: false, error: string }

function parseName(value: unknown): FieldResult<string> {
  if (typeof value !== 'string')
    return { ok: false, error: 'name must be a string' }
  const name = value.trim()
  if (!name || name.length > MAX_BROWSER_NAME_LENGTH)
    return { ok: false, error: `name must be 1-${MAX_BROWSER_NAME_LENGTH} characters` }
  return { ok: true, value: name }
}

/** 可选文本字段：undefined = 未提供；null 仅在 allowNull（更新时表示清空）下合法。 */
function parseOptionalText(
  value: unknown,
  field: string,
  max: number,
  allowNull: boolean,
): FieldResult<string | null | undefined> {
  if (value === undefined)
    return { ok: true, value: undefined }
  if (value === null)
    return allowNull ? { ok: true, value: null } : { ok: false, error: `${field} must be a string` }
  if (typeof value !== 'string' || value.length > max)
    return { ok: false, error: `${field} must be a string of at most ${max} characters` }
  return { ok: true, value }
}

browsersRouter.get('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const scope = c.req.query('scope')?.trim()
  if (scope === 'all' && actor.role !== 'admin')
    return apiError(c, 403, 'forbidden', 'Forbidden')

  const filters = parseBrowserListFilters({
    groupId: c.req.query('groupId'),
    tagId: c.req.query('tagId'),
    ungrouped: c.req.query('ungrouped'),
    scope,
  })
  const browsers = await listBrowsersFiltered(c.env.DB, filters, actor)
  return c.json(browsers)
})

browsersRouter.post('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  // 畸形 JSON / 非对象 / 字段类型不对原先都落成 500，数字与超长 name 则被原样写库
  const raw = await parseJsonObject<Partial<Record<keyof CreateBrowserInput, unknown>>>(c)
  if (!raw)
    return apiError(c, 400, 'invalid_body', 'Request body must be a JSON object')
  const name = parseName(raw.name)
  if (!name.ok)
    return apiError(c, 400, 'invalid_body', name.error)
  const userAgent = parseOptionalText(raw.userAgent, 'userAgent', MAX_USER_AGENT_LENGTH, false)
  if (!userAgent.ok)
    return apiError(c, 400, 'invalid_body', userAgent.error)
  const fingerprintSeed = parseOptionalText(raw.fingerprintSeed, 'fingerprintSeed', MAX_FINGERPRINT_SEED_LENGTH, false)
  if (!fingerprintSeed.ok)
    return apiError(c, 400, 'invalid_body', fingerprintSeed.error)
  const body = {
    name: name.value,
    userAgent: userAgent.value ?? undefined,
    fingerprintSeed: fingerprintSeed.value ?? undefined,
    ownerUserId: raw.ownerUserId,
  }
  const id = crypto.randomUUID()
  const storagePrefix = `browsers/${id}/`
  const now = new Date().toISOString()

  // ADR-018：普通用户创建即归自己；Admin 默认入共享池，可显式指定 owner。
  let ownerUserId: string | null = actor.role === 'admin' ? null : actor.sub
  let ownerUsername: string | null = actor.role === 'admin' ? null : actor.username
  if (actor.role === 'admin' && body.ownerUserId != null) {
    if (typeof body.ownerUserId !== 'string' || !body.ownerUserId.trim())
      return apiError(c, 400, 'invalid_body', 'ownerUserId must be a user id or null')
    const target = await findActiveUserById(c.env.DB, body.ownerUserId)
    if (!target)
      return apiError(c, 400, 'user_not_found', 'User not found or inactive')
    ownerUserId = target.id
    ownerUsername = target.username
  }

  // ADR-023：试用账号拥有的 Browser 数量上限（按 owner 计，Admin 分配给试用账号同样受限）
  try {
    await assertTrialBrowserQuota(c.env.DB, ownerUserId)
  }
  catch (err) {
    if (err instanceof TrialLimitError)
      return apiError(c, 403, err.code, err.message, err.details)
    throw err
  }

  await c.env.DB.prepare(
    `INSERT INTO browsers
       (id, name, user_agent, fingerprint_seed, storage_prefix, notes, owner_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    body.name,
    body.userAgent ?? null,
    body.fingerprintSeed ?? null,
    storagePrefix,
    null,
    ownerUserId,
    now,
    now,
  ).run()

  const accessRole = actor.role === 'admin' ? 'admin' : 'owner'
  await recordBrowserAccessAudit(c.env.DB, {
    browserId: id,
    browserName: body.name,
    action: 'create',
    actorUserId: actor.sub,
    actorUsername: actor.username,
    fromUserId: null,
    fromUsername: null,
    toUserId: ownerUserId,
    toUsername: ownerUsername,
    details: {
      createdAsPool: ownerUserId === null,
      assignedByAdmin: actor.role === 'admin' && ownerUserId !== null,
    },
  })

  const browser: Browser = {
    id,
    name: body.name,
    userAgent: body.userAgent ?? null,
    fingerprintSeed: body.fingerprintSeed ?? null,
    storagePrefix,
    notes: null,
    groupId: null,
    groupName: null,
    tags: [],
    createdAt: now,
    updatedAt: now,
    ownerUserId,
    ownerUsername,
    isPool: ownerUserId === null,
    accessRole,
    capabilities: capabilitiesForAccessRole(accessRole),
  }
  requestLog(c).info(LOG_EVENTS.browserCreate, 'browser created', {
    browserId: id,
    ownerUserId,
    pool: ownerUserId === null,
  })
  return c.json(browser, 201)
})

browsersRouter.get('/:id', async (c) => {
  const id = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), id, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const row = await loadBrowserRow(c.env.DB, id)
  if (!row)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')

  const tagMap = await getTagsForBrowsers(c.env.DB, [id])
  return c.json(rowToBrowser(row, tagMap.get(id) ?? [], null, accessToView(guard.access)))
})

browsersRouter.put('/:id', async (c) => {
  const id = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), id, 'manage')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const raw = await parseJsonObject<Partial<Record<keyof UpdateBrowserInput, unknown>>>(c)
  if (!raw)
    return apiError(c, 400, 'invalid_body', 'Request body must be a JSON object')
  const now = new Date().toISOString()
  const sets: string[] = []
  const binds: unknown[] = []

  // name 列是 NOT NULL，null / 对象原先直接让 UPDATE 抛错成 500
  if (raw.name !== undefined) {
    const name = parseName(raw.name)
    if (!name.ok)
      return apiError(c, 400, 'invalid_body', name.error)
    sets.push('name = ?')
    binds.push(name.value)
  }
  const userAgent = parseOptionalText(raw.userAgent, 'userAgent', MAX_USER_AGENT_LENGTH, true)
  if (!userAgent.ok)
    return apiError(c, 400, 'invalid_body', userAgent.error)
  if (userAgent.value !== undefined) {
    sets.push('user_agent = ?')
    binds.push(userAgent.value)
  }
  const fingerprintSeed = parseOptionalText(raw.fingerprintSeed, 'fingerprintSeed', MAX_FINGERPRINT_SEED_LENGTH, true)
  if (!fingerprintSeed.ok)
    return apiError(c, 400, 'invalid_body', fingerprintSeed.error)
  if (fingerprintSeed.value !== undefined) {
    sets.push('fingerprint_seed = ?')
    binds.push(fingerprintSeed.value)
  }

  sets.push('updated_at = ?')
  binds.push(now)
  binds.push(id)

  await c.env.DB.prepare(
    `UPDATE browsers SET ${sets.join(', ')} WHERE id = ?`,
  ).bind(...binds).run()

  const row = await loadBrowserRow(c.env.DB, id)
  if (!row)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')

  requestLog(c).info(LOG_EVENTS.browserUpdate, 'browser updated', { browserId: id })
  const tagMap = await getTagsForBrowsers(c.env.DB, [id])
  return c.json(rowToBrowser(row, tagMap.get(id) ?? [], null, accessToView(guard.access)))
})

browsersRouter.delete('/:id', async (c) => {
  const id = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, id, 'delete')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  // ADR-018 §5：活跃锁期间禁止删除，避免运行中的实例停止上传时 404 丢数据。
  if (await hasActiveBrowserLock(c.env.DB, id))
    return apiError(c, 409, 'browser_in_use', 'Browser is running; stop it first')

  const existing = await c.env.DB.prepare(
    'SELECT name FROM browsers WHERE id = ?',
  ).bind(id).first<{ name: string }>()
  if (!existing)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')

  // 先写日志再删；0005 起 browser_access_audit 对 browser_id 使用 ON DELETE SET NULL，日志保留。
  await recordBrowserAccessAudit(c.env.DB, {
    browserId: id,
    browserName: existing.name,
    action: 'delete',
    actorUserId: actor.sub,
    actorUsername: actor.username,
    fromUserId: guard.access.ownerUserId,
    fromUsername: guard.access.ownerUsername,
    toUserId: null,
    toUsername: null,
    details: { accessRole: guard.access.role },
  })

  const result = await c.env.DB.prepare('DELETE FROM browsers WHERE id = ?').bind(id).run()
  if (result.meta.changes === 0)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  requestLog(c).info(LOG_EVENTS.browserDelete, 'browser deleted', { browserId: id })
  // D1 删除成功后异步清理 R2；失败只记日志，每日 Cron 兜底
  c.executionCtx.waitUntil(purgeBrowserObjectsLogged(c.env.STORAGE, id, requestLog(c)))
  return c.json({ ok: true })
})
