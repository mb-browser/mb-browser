import { Hono } from 'hono'
import type { BrowserGroupInput, BrowserGroupUpdateInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import {
  createBrowserGroup,
  deleteBrowserGroup,
  getBrowserGroupById,
  listAllBrowserGroups,
  updateBrowserGroup,
} from '../lib/browser-groups.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const adminBrowserGroupsRouter = new Hono<AppEnv>()

adminBrowserGroupsRouter.use('*', adminOnlyMiddleware)

adminBrowserGroupsRouter.get('/', async (c) => {
  const groups = await listAllBrowserGroups(c.env.DB)
  return c.json(groups)
})

adminBrowserGroupsRouter.get('/:id', async (c) => {
  const group = await getBrowserGroupById(c.env.DB, c.req.param('id'))
  if (!group)
    return apiError(c, 404, 'group_not_found', 'Group not found')
  return c.json(group)
})

adminBrowserGroupsRouter.post('/', async (c) => {
  let body: BrowserGroupInput
  try {
    body = await c.req.json<BrowserGroupInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  try {
    const group = await createBrowserGroup(c.env.DB, body)
    return c.json(group, 201)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('name'))
      return apiError(c, 400, 'group_invalid', message)
    throw err
  }
})

adminBrowserGroupsRouter.put('/:id', async (c) => {
  let body: BrowserGroupUpdateInput
  try {
    body = await c.req.json<BrowserGroupUpdateInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  try {
    const group = await updateBrowserGroup(c.env.DB, c.req.param('id'), body)
    if (!group)
      return apiError(c, 404, 'group_not_found', 'Group not found')
    return c.json(group)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('name'))
      return apiError(c, 400, 'group_invalid', message)
    throw err
  }
})

adminBrowserGroupsRouter.delete('/:id', async (c) => {
  const ok = await deleteBrowserGroup(c.env.DB, c.req.param('id'))
  if (!ok)
    return apiError(c, 404, 'group_not_found', 'Group not found')
  return c.json({ ok: true })
})
