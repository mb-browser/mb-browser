import { Hono } from 'hono'
import { LOG_EVENTS, type AdminMessageInput } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { getAdminMessage, validateAdminMessageInput } from '../lib/admin-messages.js'
import { requestLog } from '../lib/request-log.js'
import { consumeD1Bucket } from '../lib/rate-limit.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

const MESSAGE_WINDOW_MS = 60 * 60 * 1000
const MESSAGE_LIMIT_PER_HOUR = 10

export const browserMessagesRouter = new Hono<AppEnv>()

/** ADR-018 §6：对可见 Browser 给 Admin 留言（有 use 权限即可）。 */
browserMessagesRouter.post('/:id/messages', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  let body: AdminMessageInput
  try {
    body = await c.req.json<AdminMessageInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  const validated = validateAdminMessageInput(body)
  if (!validated.ok)
    return apiError(c, 400, 'invalid_body', validated.error)

  const decision = await consumeD1Bucket(
    c.env.DB,
    `admin-message:${actor.sub}`,
    Date.now(),
    MESSAGE_WINDOW_MS,
    MESSAGE_LIMIT_PER_HOUR,
  )
  if (!decision.allowed) {
    c.header('Retry-After', String(decision.retryAfterSeconds))
    return apiError(c, 429, 'rate_limited', 'Too many messages; try again later')
  }

  const browser = await c.env.DB.prepare(
    'SELECT name FROM browsers WHERE id = ?',
  ).bind(browserId).first<{ name: string }>()
  if (!browser)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')

  const id = crypto.randomUUID()
  await c.env.DB.prepare(
    `INSERT INTO admin_messages
       (id, browser_id, browser_name, from_user_id, from_username, kind, body, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  ).bind(
    id,
    browserId,
    browser.name,
    actor.sub,
    actor.username,
    validated.value.kind,
    validated.value.body,
    new Date().toISOString(),
  ).run()

  const message = await getAdminMessage(c.env.DB, id)
  requestLog(c).info(LOG_EVENTS.browserMessageSend, 'browser message sent', {
    browserId,
    messageId: id,
    kind: validated.value.kind,
  })
  return c.json(message, 201)
})
