import { Hono } from 'hono'
import type { BrowserSnapshot } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { apiError } from '../lib/http.js'
import {
  assertNoActiveBrowserInstances,
  BrowserBusyError,
  BundleStaleError,
  createManualSnapshotFromBundle,
  deleteBrowserSnapshot,
  listBrowserSnapshots,
  restoreBrowserSnapshotToCloud,
  SnapshotRestoreConflictError,
  withBrowserQuiesced,
} from '../lib/browser-snapshots.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const adminBrowserSnapshotsRouter = new Hono<AppEnv>()

adminBrowserSnapshotsRouter.use('*', adminOnlyMiddleware)

adminBrowserSnapshotsRouter.get('/:id/snapshots', async (c) => {
  const browserId = c.req.param('id')
  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  const snapshots = await listBrowserSnapshots(c.env.DB, browserId)
  return c.json(snapshots)
})

adminBrowserSnapshotsRouter.post('/:id/snapshots', async (c) => {
  const browserId = c.req.param('id')
  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  try {
    const snapshot = await withBrowserQuiesced(c.env.DB, browserId, 'snapshot', () => createManualSnapshotFromBundle(
      c.env.BROWSERS_BUCKET,
      c.env.DB,
      browserId,
      c.env,
    ))
    if (!snapshot)
      return c.json({ error: 'No materialized bundle available for snapshot' }, 409)
    return c.json(snapshot, 201)
  }
  catch (err) {
    if (err instanceof BrowserBusyError)
      return apiError(c, 409, err.code, err.message)
    if (err instanceof BundleStaleError)
      return apiError(c, 409, 'bundle_stale', err.message, { headVersion: err.headVersion, bundleVersion: err.bundleVersion })
    throw err
  }
})

adminBrowserSnapshotsRouter.post('/:id/snapshots/:snapshotId/restore', async (c) => {
  const browserId = c.req.param('id')
  const snapshotId = c.req.param('snapshotId')

  try {
    await withBrowserQuiesced(c.env.DB, browserId, 'restore', () => restoreBrowserSnapshotToCloud(
      c.env.BROWSERS_BUCKET,
      c.env.DB,
      browserId,
      snapshotId,
    ))
    return c.json({ ok: true })
  }
  catch (err) {
    if (err instanceof BrowserBusyError)
      return apiError(c, 409, err.code, err.message)
    if (err instanceof SnapshotRestoreConflictError)
      return apiError(c, 409, 'sync_conflict', err.message)
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('not found'))
      return c.json({ error: message }, 404)
    throw err
  }
})

adminBrowserSnapshotsRouter.delete('/:id/snapshots/:snapshotId', async (c) => {
  const browserId = c.req.param('id')
  const snapshotId = c.req.param('snapshotId')

  try {
    await assertNoActiveBrowserInstances(c.env.DB, browserId)
    const deleted = await deleteBrowserSnapshot(
      c.env.BROWSERS_BUCKET,
      c.env.DB,
      browserId,
      snapshotId,
    )
    if (!deleted)
      return c.json({ error: 'Snapshot not found' }, 404)
    return c.json({ ok: true })
  }
  catch (err) {
    if (err instanceof BrowserBusyError)
      return apiError(c, 409, err.code, err.message)
    throw err
  }
})

adminBrowserSnapshotsRouter.get('/:id/snapshots/:snapshotId/bundle', async (c) => {
  const browserId = c.req.param('id')
  const snapshotId = c.req.param('snapshotId')

  const row = await c.env.DB.prepare(
    `SELECT r2_key FROM browser_snapshots WHERE id = ? AND browser_id = ?`,
  ).bind(snapshotId, browserId).first<{ r2_key: string }>()

  if (!row)
    return c.json({ error: 'Snapshot not found' }, 404)

  const obj = await c.env.BROWSERS_BUCKET.get(row.r2_key)
  if (!obj)
    return c.json({ error: 'Snapshot bundle missing in storage' }, 404)

  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/gzip',
      'Cache-Control': 'private, no-store',
    },
  })
})
