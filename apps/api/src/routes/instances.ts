import { Hono } from 'hono'
import type { HeartbeatInput, Instance, InstanceStatus } from '@mb-browser/shared'
import { INSTANCE_LIST_DEFAULT_LIMIT, INSTANCE_LIST_MAX_LIMIT, isBrowserPlatform } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { ensureBrowserPlatformTagOnLaunch } from '../lib/browser-tags.js'
import { apiError, parseJsonObject } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

function rowToInstance(row: Record<string, unknown>): Instance {
  return {
    id: row.id as string,
    browserId: row.browser_id as string,
    machineId: row.machine_id as string,
    platform: row.platform as Instance['platform'],
    status: row.status as Instance['status'],
    pid: (row.pid as number | null) ?? null,
    lastHeartbeatAt: row.last_heartbeat_at as string,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  }
}

const INSTANCE_STATUSES: ReadonlySet<string> = new Set<InstanceStatus>(['starting', 'running', 'stopping', 'syncing', 'stopped', 'error'])
/** 与 sync-lock-holder 的 MAX_INSTANCE_ID_LENGTH 一致；machineId 是客户端生成的标识，同样有界。 */
const MAX_ID_LENGTH = 200

type HeartbeatParse =
  | { ok: true, input: HeartbeatInput }
  | { ok: false, code: 'invalid_body' | 'invalid_status', error: string }

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
}

/**
 * 心跳体的运行时校验。status 原样进 instances 表，
 * 而「是否仍在运行」的判定（快照 / 恢复守卫、stale 判定）按枚举值比较，任意字符串会被当成运行中。
 */
function parseHeartbeat(body: Record<string, unknown> | null): HeartbeatParse {
  if (!body)
    return { ok: false, code: 'invalid_body', error: 'Request body must be a JSON object' }
  if (!isBoundedId(body.instanceId) || !isBoundedId(body.browserId) || !isBoundedId(body.machineId))
    return { ok: false, code: 'invalid_body', error: 'instanceId, browserId and machineId are required strings' }
  if (typeof body.status !== 'string' || !INSTANCE_STATUSES.has(body.status))
    return { ok: false, code: 'invalid_status', error: 'Invalid instance status' }
  if (body.platform !== undefined && (typeof body.platform !== 'string' || !isBrowserPlatform(body.platform)))
    return { ok: false, code: 'invalid_body', error: 'Invalid platform' }
  if (body.pid !== undefined && body.pid !== null && !(Number.isSafeInteger(body.pid) && (body.pid as number) >= 0))
    return { ok: false, code: 'invalid_body', error: 'pid must be a non-negative integer or null' }
  return {
    ok: true,
    input: {
      instanceId: body.instanceId,
      browserId: body.browserId,
      machineId: body.machineId,
      status: body.status as InstanceStatus,
      platform: body.platform as HeartbeatInput['platform'],
      pid: (body.pid as number | null | undefined) ?? null,
    },
  }
}

export const instancesRouter = new Hono<AppEnv>()

instancesRouter.get('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const platformFilter = c.req.query('platform')?.trim()
  const where: string[] = []
  const binds: unknown[] = []

  // ADR-018：非 Admin 只看到自己可见 Browser 的实例，避免泄露他人私有设备信息。
  if (actor.role !== 'admin') {
    where.push(`i.browser_id IN (
      SELECT b.id FROM browsers b
      WHERE b.owner_user_id = ?
         OR b.owner_user_id IS NULL
         OR EXISTS (SELECT 1 FROM browser_shares s WHERE s.browser_id = b.id AND s.user_id = ?)
    )`)
    binds.push(actor.sub, actor.sub)
  }
  if (platformFilter) {
    where.push('i.platform = ?')
    binds.push(platformFilter)
  }

  const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  // 分页上限，避免实例表增长后一次返回全部行
  const limitRaw = Number(c.req.query('limit'))
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(INSTANCE_LIST_MAX_LIMIT, Math.floor(limitRaw))
    : INSTANCE_LIST_DEFAULT_LIMIT
  const offsetRaw = Number(c.req.query('offset'))
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0
  const { results } = await c.env.DB.prepare(
    `SELECT i.* FROM instances i${whereClause} ORDER BY i.last_heartbeat_at DESC, i.id DESC LIMIT ? OFFSET ?`,
  ).bind(...binds, limit, offset).all()
  return c.json((results ?? []).map(row => rowToInstance(row as Record<string, unknown>)))
})

instancesRouter.post('/heartbeat', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const parsed = parseHeartbeat(await parseJsonObject<Record<string, unknown>>(c))
  if (!parsed.ok)
    return apiError(c, 400, parsed.code, parsed.error)
  const body = parsed.input
  const guard = await requireBrowserAccess(c.env.DB, actor, body.browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const now = new Date().toISOString()
  const platform = body.platform ?? 'darwin'

  // 这个 instanceId 正持有该 Browser 的未过期锁时，实例行只属于锁上绑定的用户。
  // 持锁者拿回时按 id 匹配并改写 browser_id：抢注者可能把同一个 id 建在自己的另一个 Browser 下。
  // 有 use 权限的人能从锁状态读到 holderInstanceId，抢在持锁者首个心跳之前用它建行，
  // 持锁者之后的心跳就全部 403；反过来，已被占的行由持锁者拿回。
  const lock = await c.env.DB.prepare(
    `SELECT holder_user_id FROM sync_locks
     WHERE browser_id = ? AND holder_instance_id = ? AND expires_at > ?`,
  ).bind(body.browserId, body.instanceId, now).first<{ holder_user_id: string | null }>()
  const lockUser = lock?.holder_user_id ?? null
  if (lockUser && lockUser !== actor.sub)
    return apiError(c, 403, 'forbidden', 'Instance belongs to another user or browser')
  const ownsLock = lockUser === actor.sub ? 1 : 0

  // 实例行绑定用户与 Browser。已存在的行只有「同一 Browser 且用户为空或一致」才能更新，
  // 否则拿到别人 instanceId 就能改写其心跳 / 状态（进而影响 stale 判定与接管）。
  // 新建用 INSERT ... ON CONFLICT DO NOTHING，并发首个心跳也不会互相覆盖。
  const update = await c.env.DB.prepare(
    `UPDATE instances SET
      machine_id = ?1,
      platform = ?2,
      status = ?3,
      pid = ?4,
      last_heartbeat_at = ?5,
      updated_at = ?5,
      user_id = CASE WHEN ?9 = 1 THEN ?6 ELSE COALESCE(user_id, ?6) END,
      browser_id = CASE WHEN ?9 = 1 THEN ?8 ELSE browser_id END
     WHERE id = ?7 AND (?9 = 1 OR (browser_id = ?8 AND (user_id IS NULL OR user_id = ?6)))`,
  ).bind(
    body.machineId,
    platform,
    body.status,
    body.pid ?? null,
    now,
    actor.sub,
    body.instanceId,
    body.browserId,
    ownsLock,
  ).run()

  if ((update.meta.changes ?? 0) === 0) {
    const insert = await c.env.DB.prepare(
      `INSERT INTO instances (id, browser_id, machine_id, platform, status, pid, last_heartbeat_at, created_at, updated_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(
      body.instanceId,
      body.browserId,
      body.machineId,
      platform,
      body.status,
      body.pid ?? null,
      now,
      now,
      now,
      actor.sub,
    ).run()
    if ((insert.meta.changes ?? 0) === 0)
      return apiError(c, 403, 'forbidden', 'Instance belongs to another user or browser')
  }

  await ensureBrowserPlatformTagOnLaunch(c.env.DB, body.browserId, platform)

  const row = await c.env.DB.prepare('SELECT * FROM instances WHERE id = ?')
    .bind(body.instanceId)
    .first()
  return c.json(rowToInstance(row as Record<string, unknown>))
})

instancesRouter.get('/:id', async (c) => {
  const id = c.req.param('id')
  const row = await c.env.DB.prepare('SELECT * FROM instances WHERE id = ?').bind(id).first()
  if (!row)
    return c.json({ error: 'Instance not found' }, 404)

  const guard = await requireBrowserAccess(
    c.env.DB,
    c.get('authUser'),
    row.browser_id as string,
    'use',
  )
  if (!guard.ok)
    return apiError(c, 404, 'instance_not_found', 'Instance not found')

  return c.json(rowToInstance(row as Record<string, unknown>))
})
