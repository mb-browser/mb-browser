import { Hono } from 'hono'
import type { GeoLookupTemplateInput, GeoLookupTemplateUpdateInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import {
  createGeoLookupTemplate,
  deleteGeoLookupTemplate,
  listGeoLookupTemplates,
  updateGeoLookupTemplate,
} from '../lib/geo-lookup-templates-admin.js'
import { getGeoLookupTemplateById } from '../lib/geo-lookup-templates.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

export const adminGeoLookupTemplatesRouter = new Hono<AppEnv>()

adminGeoLookupTemplatesRouter.use('*', adminOnlyMiddleware)

adminGeoLookupTemplatesRouter.get('/', async (c) => {
  const templates = await listGeoLookupTemplates(c.env.DB)
  return c.json(templates)
})

adminGeoLookupTemplatesRouter.get('/:id', async (c) => {
  const template = await getGeoLookupTemplateById(c.env.DB, c.req.param('id'))
  if (!template)
    return c.json({ error: 'Template not found' }, 404)
  return c.json(template)
})

adminGeoLookupTemplatesRouter.post('/', async (c) => {
  let body: GeoLookupTemplateInput
  try {
    body = await c.req.json<GeoLookupTemplateInput>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  try {
    const template = await createGeoLookupTemplate(c.env.DB, body)
    return c.json(template, 201)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('required') || message.includes('already exists'))
      return c.json({ error: message }, 400)
    throw err
  }
})

adminGeoLookupTemplatesRouter.put('/:id', async (c) => {
  let body: GeoLookupTemplateUpdateInput
  try {
    body = await c.req.json<GeoLookupTemplateUpdateInput>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  try {
    const template = await updateGeoLookupTemplate(c.env.DB, c.req.param('id'), body)
    return c.json(template)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message === 'Template not found')
      return c.json({ error: message }, 404)
    throw err
  }
})

adminGeoLookupTemplatesRouter.delete('/:id', async (c) => {
  try {
    await deleteGeoLookupTemplate(c.env.DB, c.req.param('id'))
    return c.json({ ok: true })
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message === 'Template not found')
      return c.json({ error: message }, 404)
    if (message.includes('Cannot delete') || message.includes('referenced'))
      return c.json({ error: message }, 400)
    throw err
  }
})
