import { Hono } from 'hono'
import {
  getDefaultGeoLookupTemplate,
  getGeoLookupTemplateById,
} from '../lib/geo-lookup-templates.js'

type AppEnv = { Bindings: Env }

export const geoLookupTemplatesRouter = new Hono<AppEnv>()

geoLookupTemplatesRouter.get('/default', async (c) => {
  const template = await getDefaultGeoLookupTemplate(c.env.DB)
  if (!template)
    return c.json({ error: 'Default geo lookup template not found' }, 404)
  return c.json(template)
})

geoLookupTemplatesRouter.get('/:id', async (c) => {
  const template = await getGeoLookupTemplateById(c.env.DB, c.req.param('id'))
  if (!template)
    return c.json({ error: 'Geo lookup template not found' }, 404)
  return c.json(template)
})
