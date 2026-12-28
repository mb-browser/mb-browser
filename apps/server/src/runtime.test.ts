import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadServerConfig } from './config.js'
import { createServerRuntime, type ServerRuntime } from './runtime.js'

// Desktop / CLI 发出的请求都带协议版本（client audience 必需）
const CLIENT_PROTOCOL = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) }

const ADMIN_PASSWORD = 'Runtime-Test-Pass-2026'
let dataDir: string
let runtime: ServerRuntime
const MIGRATION_DIRS = {
  sqlite: fileURLToPath(new URL('../../api/migrations', import.meta.url)),
  postgres: fileURLToPath(new URL('../../api/migrations-pg', import.meta.url)),
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'mb-runtime-'))
  const config = loadServerConfig({
    JWT_SECRET: 'runtime-test-jwt-secret-0123456789',
    CONFIG_ENCRYPTION_KEY: 'runtime-test-config-key-0123456789',
    INITIAL_ADMIN_PASSWORD: ADMIN_PASSWORD,
    MB_DATA_DIR: dataDir,
  })
  runtime = await createServerRuntime(config, MIGRATION_DIRS, () => {})
})

afterEach(async () => {
  await runtime.close(1000)
  rmSync(dataDir, { recursive: true, force: true })
})

async function login(socketAddress = '198.51.100.20'): Promise<Response> {
  return runtime.fetch(new Request('http://mb.test/api/auth/login', {
    method: 'POST',
    headers: { ...CLIENT_PROTOCOL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD, audience: 'client', clientType: 'desktop', machineId: 'm1' }),
  }), socketAddress)
}

describe('server runtime', () => {
  it('serves the API on SQLite + local storage', async () => {
    const health = await runtime.fetch(new Request('http://mb.test/health'))
    expect(health.status).toBe(200)
    expect((await health.json() as { checks: Record<string, boolean> }).checks).toMatchObject({ database: true, storage: true, migrations: true })
    const res = await login()
    expect(res.status).toBe(200)
    const { data: { accessToken } } = await res.json() as { data: { accessToken: string } }
    const created = await runtime.fetch(new Request('http://mb.test/api/browsers', {
      method: 'POST',
      headers: { ...CLIENT_PROTOCOL, 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'rt' }),
    }))
    expect(created.status).toBe(201)
  })

  it('rejects oversized request bodies with 413', async () => {
    // 非上传接口：16 MiB 上限；分块传输（无 Content-Length）边读边计数
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 17 * 1024 * 1024)
          return controller.close()
        sent += 1024 * 1024
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32))
      },
    })
    const res = await runtime.fetch(new Request('http://mb.test/api/auth/login', {
      method: 'POST',
      headers: { ...CLIENT_PROTOCOL, 'Content-Type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit), '198.51.100.21')
    expect(res.status).toBe(413)
    expect((await res.json() as { code: string }).code).toBe('payload_too_large')
  })

  it('reports healthy with the default proxy storage target (proxy is the normal self-host path)', async () => {
    // 管理员在首次登录时创建；之后所有 Setup 检查都应通过，不因经服务端中转而降级
    expect((await login()).status).toBe(200)
    const health = await (await runtime.fetch(new Request('http://mb.test/health'))).json() as { status: string }
    expect(health.status).toBe('healthy')
  })

  it('rate-limits by the socket address, not by spoofable headers', async () => {
    // 同一 socket 地址反复用错口令：伪造 X-Forwarded-For / CF-Connecting-IP 不能换出新的限流桶
    const attempt = (i: number) => runtime.fetch(new Request('http://mb.test/api/auth/login', {
      method: 'POST',
      headers: { ...CLIENT_PROTOCOL, 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i}`, 'CF-Connecting-IP': `203.0.113.${i}` },
      body: JSON.stringify({ username: `nobody${i}`, password: 'wrong-password-123', audience: 'client', clientType: 'desktop', machineId: 'm1' }),
    }), '198.51.100.30')
    const statuses: number[] = []
    for (let i = 0; i < 8; i++)
      statuses.push((await attempt(i)).status)
    expect(statuses).toContain(429)
  })

  it('runs scheduled tasks and writes the daily backup to local storage', async () => {
    await runtime.runTask('error_rate')
    await runtime.runTask('daily')
    await runtime.background.drain(1000)
    const listed = await runtime.env.STORAGE.list({ prefix: '' })
    expect(listed.objects.some(o => /backup/i.test(o.key))).toBe(true)
  })
})
