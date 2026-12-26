import { Hono } from 'hono'
import { listBrowserGroups } from '../lib/browser-groups.js'

type AppEnv = { Bindings: Env }

export const browserGroupsRouter = new Hono<AppEnv>()

browserGroupsRouter.get('/', async (c) => {
  const groups = await listBrowserGroups(c.env.DB)
  return c.json(groups)
})
