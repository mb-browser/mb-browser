import { Hono } from 'hono'
import { listActiveTagDefinitions } from '../lib/browser-tags.js'
import { ensureDefaultPlatformTags } from '../lib/seed.js'

type AppEnv = { Bindings: Env }

export const browserTagsRouter = new Hono<AppEnv>()

browserTagsRouter.get('/', async (c) => {
  await ensureDefaultPlatformTags(c.env.DB)
  const tags = await listActiveTagDefinitions(c.env.DB)
  return c.json(tags)
})
