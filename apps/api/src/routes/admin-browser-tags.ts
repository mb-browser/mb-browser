import { Hono } from 'hono'
import type { BrowserTagDefinitionInput, BrowserTagDefinitionUpdateInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import {
  createTagDefinition,
  getTagDefinitionById,
  listAllTagDefinitions,
  softDeleteTagDefinition,
  updateTagDefinition,
} from '../lib/browser-tags.js'
import { ensureDefaultPlatformTags } from '../lib/seed.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const adminBrowserTagsRouter = new Hono<AppEnv>()

adminBrowserTagsRouter.use('*', adminOnlyMiddleware)

adminBrowserTagsRouter.get('/', async (c) => {
  await ensureDefaultPlatformTags(c.env.DB)
  const tags = await listAllTagDefinitions(c.env.DB)
  return c.json(tags)
})

adminBrowserTagsRouter.get('/:id', async (c) => {
  const tag = await getTagDefinitionById(c.env.DB, c.req.param('id'))
  if (!tag)
    return apiError(c, 404, 'tag_not_found', 'Tag not found')
  return c.json(tag)
})

adminBrowserTagsRouter.post('/', async (c) => {
  let body: BrowserTagDefinitionInput
  try {
    body = await c.req.json<BrowserTagDefinitionInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  try {
    const tag = await createTagDefinition(c.env.DB, body)
    return c.json(tag, 201)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('slug') || message.includes('label'))
      return apiError(c, 400, 'tag_invalid', message)
    throw err
  }
})

adminBrowserTagsRouter.put('/:id', async (c) => {
  let body: BrowserTagDefinitionUpdateInput
  try {
    body = await c.req.json<BrowserTagDefinitionUpdateInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  const tag = await updateTagDefinition(c.env.DB, c.req.param('id'), body)
  if (!tag)
    return apiError(c, 404, 'tag_not_found', 'Tag not found')
  return c.json(tag)
})

adminBrowserTagsRouter.delete('/:id', async (c) => {
  const ok = await softDeleteTagDefinition(c.env.DB, c.req.param('id'))
  if (!ok)
    return apiError(c, 404, 'tag_not_found', 'Tag not found')
  return c.json({ ok: true })
})
