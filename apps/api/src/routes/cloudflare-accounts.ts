import { Hono } from 'hono'
import type { CloudflareAccountInput } from '@mb-browser/shared'
import {
  deleteCloudflareAccount,
  getCloudflareAccountById,
  insertCloudflareAccount,
  isValidR2Prefix,
  listCloudflareAccounts,
  rowToPublic,
  updateCloudflareAccount,
} from '../lib/cloudflare-accounts.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { configEncryptionKey } from '../lib/env.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

const R2_PREFIX_INVALID_MESSAGE = 'r2Prefix may only contain letters, digits, ".", "_", "-" and "/", without empty, "." or ".." segments'

export const cloudflareAccountsRouter = new Hono<AppEnv>()

cloudflareAccountsRouter.use('*', adminOnlyMiddleware)

cloudflareAccountsRouter.get('/', async (c) => {
  const accounts = await listCloudflareAccounts(c.env.DB)
  return c.json(accounts)
})

cloudflareAccountsRouter.post('/', async (c) => {
  const body = await parseJsonObject<CloudflareAccountInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  if (!body.name || !body.accountId || !body.r2Bucket)
    return apiError(c, 400, 'cloudflare_account_required', 'name, accountId, and r2Bucket are required')
  if (body.r2Prefix !== undefined && body.r2Prefix !== null && !isValidR2Prefix(body.r2Prefix))
    return apiError(c, 400, 'cloudflare_r2_prefix_invalid', R2_PREFIX_INVALID_MESSAGE)

  const account = await insertCloudflareAccount(c.env.DB, body, configEncryptionKey(c.env))
  return c.json(account, 201)
})

cloudflareAccountsRouter.get('/:id', async (c) => {
  const row = await getCloudflareAccountById(c.env.DB, c.req.param('id'))
  if (!row)
    return apiError(c, 404, 'cloudflare_account_not_found', 'Cloudflare account not found')
  return c.json(rowToPublic(row))
})

cloudflareAccountsRouter.put('/:id', async (c) => {
  const body = await parseJsonObject<Partial<CloudflareAccountInput>>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  if (body.r2Prefix !== undefined && body.r2Prefix !== null && !isValidR2Prefix(body.r2Prefix)) {
    // 表单每次保存都会带上 r2Prefix：未改动的旧值放行，否则含旧前缀的账号连名称都改不了
    const existing = await getCloudflareAccountById(c.env.DB, c.req.param('id'))
    if (!existing)
      return apiError(c, 404, 'cloudflare_account_not_found', 'Cloudflare account not found')
    if (existing.r2_prefix !== body.r2Prefix)
      return apiError(c, 400, 'cloudflare_r2_prefix_invalid', R2_PREFIX_INVALID_MESSAGE)
  }
  const account = await updateCloudflareAccount(c.env.DB, c.req.param('id'), body, configEncryptionKey(c.env))
  if (!account)
    return apiError(c, 404, 'cloudflare_account_not_found', 'Cloudflare account not found')
  return c.json(account)
})

cloudflareAccountsRouter.delete('/:id', async (c) => {
  const ok = await deleteCloudflareAccount(c.env.DB, c.req.param('id'))
  if (!ok)
    return apiError(c, 404, 'cloudflare_account_not_found', 'Cloudflare account not found')
  return c.json({ ok: true })
})
