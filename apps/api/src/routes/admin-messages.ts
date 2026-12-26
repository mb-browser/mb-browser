import { Hono } from 'hono'
import {
  LOG_EVENTS,
  type AdminMessageReplyInput,
  type AdminMessageStatus,
  type AdminMessageUpdateInput,
} from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { requestLog } from '../lib/request-log.js'
import {
  ADMIN_MESSAGE_MAX_BODY,
  ADMIN_MESSAGE_STATUSES,
  listAdminMessages,
  replyToAdminMessage,
  updateAdminMessageStatus,
} from '../lib/admin-messages.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const adminMessagesRouter = new Hono<AppEnv>()

adminMessagesRouter.use('*', adminOnlyMiddleware)

/** Admin 收件箱（ADR-018 §6）：列表加载 + 轮询/刷新，不做实时推送。 */
adminMessagesRouter.get('/', async (c) => {
  const statusParam = c.req.query('status')?.trim() as AdminMessageStatus | undefined
  if (statusParam && !ADMIN_MESSAGE_STATUSES.has(statusParam))
    return apiError(c, 400, 'invalid_status', 'Invalid status')

  const limit = Number.parseInt(c.req.query('limit') ?? '50', 10)
  const messages = await listAdminMessages(c.env.DB, {
    status: statusParam,
    limit: Number.isFinite(limit) ? limit : 50,
  })
  return c.json(messages)
})

adminMessagesRouter.put('/:id', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  let body: AdminMessageUpdateInput
  try {
    body = await c.req.json<AdminMessageUpdateInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  if (body.status !== 'read' && body.status !== 'resolved')
    return apiError(c, 400, 'invalid_status', 'Invalid status')

  const message = await updateAdminMessageStatus(c.env.DB, c.req.param('id'), body.status, actor.sub)
  if (!message)
    return apiError(c, 404, 'message_not_found', 'Message not found')
  return c.json(message)
})

adminMessagesRouter.post('/:id/reply', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  let body: AdminMessageReplyInput
  try {
    body = await c.req.json<AdminMessageReplyInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  const text = typeof body.body === 'string' ? body.body.trim() : ''
  if (!text)
    return apiError(c, 400, 'invalid_body', 'Reply body is required')
  if (text.length > ADMIN_MESSAGE_MAX_BODY)
    return apiError(c, 400, 'invalid_body', `Reply must be at most ${ADMIN_MESSAGE_MAX_BODY} characters`)

  const message = await replyToAdminMessage(c.env.DB, c.req.param('id'), text, actor.sub)
  if (!message)
    return apiError(c, 404, 'message_not_found', 'Message not found')
  requestLog(c).info(LOG_EVENTS.adminMessageReply, 'admin reply sent', {
    messageId: message.id,
    browserId: message.browserId ?? undefined,
  })
  return c.json(message)
})
