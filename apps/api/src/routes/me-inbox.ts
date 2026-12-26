import { Hono } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import {
  countUserUnreadReplies,
  listUserInbox,
  markUserInboxRead,
} from '../lib/admin-messages.js'
import { requestLog } from '../lib/request-log.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const meInboxRouter = new Hono<AppEnv>()

/** 当前用户收件箱：自己提交的留言线程 + Admin 回复 + 未读标记。 */
meInboxRouter.get('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const limit = Number.parseInt(c.req.query('limit') ?? '50', 10)
  const messages = await listUserInbox(c.env.DB, actor.sub, Number.isFinite(limit) ? limit : 50)
  return c.json(messages)
})

meInboxRouter.get('/unread-count', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const count = await countUserUnreadReplies(c.env.DB, actor.sub)
  return c.json({ count })
})

/** 打开收件箱后把所有未读回复标记为已读。 */
meInboxRouter.post('/read-all', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const updated = await markUserInboxRead(c.env.DB, actor.sub)
  requestLog(c).info(LOG_EVENTS.inboxReadAll, 'inbox marked read', { updated })
  return c.json({ ok: true, updated })
})
