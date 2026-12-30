import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadServerConfig, type ServerConfig } from './config.js'
import { ResetPasswordError, runResetPasswordCommand } from './reset-password-command.js'
import { createServerRuntime, type ServerRuntime } from './runtime.js'

const CLIENT_PROTOCOL = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) }
const OLD_PASSWORD = 'Reset-Test-Old-Pass-2026'
const NEW_PASSWORD = 'Reset-Test-New-Pass-2026'
const MIGRATION_DIRS = {
  sqlite: fileURLToPath(new URL('../../api/migrations', import.meta.url)),
  postgres: fileURLToPath(new URL('../../api/migrations-pg', import.meta.url)),
}

let dataDir: string
let config: ServerConfig
let runtime: ServerRuntime | null

function configFor(dir: string): ServerConfig {
  return loadServerConfig({
    JWT_SECRET: 'reset-test-jwt-secret-0123456789',
    CONFIG_ENCRYPTION_KEY: 'reset-test-config-key-0123456789',
    INITIAL_ADMIN_PASSWORD: OLD_PASSWORD,
    MB_DATA_DIR: dir,
  })
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'mb-reset-'))
  config = configFor(dataDir)
  runtime = null
})

afterEach(async () => {
  await runtime?.close(1000)
  rmSync(dataDir, { recursive: true, force: true })
})

async function login(rt: ServerRuntime, password: string): Promise<Response> {
  return rt.fetch(new Request('http://mb.test/api/auth/login', {
    method: 'POST',
    headers: { ...CLIENT_PROTOCOL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password, audience: 'client', clientType: 'desktop', machineId: 'm1' }),
  }), '198.51.100.30')
}

describe('reset-password command', () => {
  it('resets the password on SQLite while the server is running and signs out old sessions', async () => {
    const rt = runtime = await createServerRuntime(config, MIGRATION_DIRS, () => {})
    const before = await login(rt, OLD_PASSWORD)
    expect(before.status).toBe(200)
    const { data: { accessToken } } = await before.json() as { data: { accessToken: string } }

    const lines: string[] = []
    await runResetPasswordCommand(config, ['admin'], line => lines.push(line), async () => NEW_PASSWORD)
    expect(lines[0]).toContain('password reset for admin')

    expect((await login(rt, OLD_PASSWORD)).status).toBe(401)
    expect((await login(rt, NEW_PASSWORD)).status).toBe(200)
    const stale = await rt.fetch(new Request('http://mb.test/api/browsers', {
      headers: { ...CLIENT_PROTOCOL, Authorization: `Bearer ${accessToken}` },
    }))
    expect(stale.status).toBe(401)
  })

  it('reports a missing user, a weak password and a missing database as command errors', async () => {
    await expect(runResetPasswordCommand(config, ['admin'], () => {}, async () => NEW_PASSWORD))
      .rejects.toThrow(/database not found/)

    runtime = await createServerRuntime(config, MIGRATION_DIRS, () => {})
    await expect(runResetPasswordCommand(config, ['ghost'], () => {}, async () => NEW_PASSWORD))
      .rejects.toThrow(ResetPasswordError)
    await expect(runResetPasswordCommand(config, ['admin'], () => {}, async () => 'short'))
      .rejects.toThrow(ResetPasswordError)
    await expect(runResetPasswordCommand(config, [], () => {}, async () => NEW_PASSWORD))
      .rejects.toThrow(/usage/)
  })
})
