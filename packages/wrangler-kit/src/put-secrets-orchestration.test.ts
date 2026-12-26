import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { putLicenseSecrets } from './put-license-secrets.js'
import { putSecrets } from './put-secrets.js'
import type { SecretCommandDeps } from './secret-io.js'

// 保险：即使编排层漏用了注入的依赖，也不会真的启动 wrangler（`pnpm test` 的 PATH 里有它）
vi.mock('./wrangler.js', () => {
  const forbidden = (name: string) => () => {
    throw new Error(`real wrangler call in a unit test: ${name}`)
  }
  return {
    whoami: forbidden('whoami'),
    listWranglerSecrets: forbidden('listWranglerSecrets'),
    putWranglerSecret: forbidden('putWranglerSecret'),
    runWrangler: forbidden('runWrangler'),
  }
})

/**
 * 编排层测试。所有对 wrangler 的调用都换成记录调用顺序的假实现，不会启动 wrangler。
 * apiCwd 指向空临时目录：没有 wrangler.jsonc，也没有本地 wrangler 二进制。
 */
const emptyCwd = () => mkdtempSync(join(tmpdir(), 'mb-wrangler-kit-'))

function fakeDeps(overrides: Partial<SecretCommandDeps> & { existing?: string[] } = {}) {
  const calls: string[] = []
  const uploaded: Record<string, string> = {}
  const written: Array<Record<string, string>> = []
  const { existing = [], ...rest } = overrides
  const deps: SecretCommandDeps = {
    whoami: async () => {
      calls.push('whoami')
      return { stdout: 'someone', stderr: '' }
    },
    listSecrets: async () => {
      calls.push('list')
      return existing
    },
    putSecret: async (name, value) => {
      calls.push(`put:${name}`)
      uploaded[name] = value
    },
    confirmRotation: async (names, yes) => {
      calls.push(`confirm:${names.join(',')}`)
      return { ok: yes || names.length === 0, messages: yes || names.length === 0 ? [] : ['Refusing to rotate in a non-interactive shell without --yes.'] }
    },
    writeGeneratedSecretsFile: async ({ values }) => {
      calls.push('write-file')
      written.push(values)
      return '/fake/home/.mb-browser/secrets/worker.env'
    },
    readWorkerName: () => 'worker',
    ...rest,
  }
  return { deps, calls, uploaded, written }
}

const LICENSE_NAMES = ['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY']

describe('putLicenseSecrets orchestration', () => {
  it('refuses when the existing secrets cannot be listed: nothing is confirmed, written or uploaded', async () => {
    const f = fakeDeps({ listSecrets: async () => { throw new Error('wrangler exploded') } })
    const result = await putLicenseSecrets(emptyCwd(), {}, {}, f.deps)
    expect(result.ok).toBe(false)
    expect(result.messages.join('\n')).toMatch(/Cannot list existing Worker secrets: wrangler exploded/)
    expect(f.calls).toEqual(['whoami'])
  })

  it('refuses when not authenticated, before listing', async () => {
    const f = fakeDeps({ whoami: async () => { throw new Error('not logged in') } })
    const result = await putLicenseSecrets(emptyCwd(), {}, {}, f.deps)
    expect(result.ok).toBe(false)
    expect(f.calls).toEqual([])
  })

  it('fresh Worker: generated values are written to disk before the first upload', async () => {
    const f = fakeDeps()
    const result = await putLicenseSecrets(emptyCwd(), {}, {}, f.deps)
    expect(result.ok).toBe(true)
    expect(f.calls).toEqual(['whoami', 'list', 'confirm:', 'write-file', ...LICENSE_NAMES.map(n => `put:${n}`)])
    expect(Object.keys(f.written[0]!).sort()).toEqual([...LICENSE_NAMES, 'MB_PACKAGE_LICENSE_PUBLIC_KEY'].sort())
    // 落盘的值就是上传的值
    for (const name of LICENSE_NAMES)
      expect(f.uploaded[name]).toBe(f.written[0]![name])
    // 生成的密钥不进输出
    for (const name of LICENSE_NAMES)
      expect(result.messages.join('\n')).not.toContain(f.uploaded[name]!)
  })

  it('if the secrets file cannot be written, nothing is uploaded', async () => {
    const f = fakeDeps({ writeGeneratedSecretsFile: async () => { throw new Error('EACCES') } })
    const result = await putLicenseSecrets(emptyCwd(), {}, {}, f.deps)
    expect(result.ok).toBe(false)
    expect(result.messages.join('\n')).toMatch(/Nothing was uploaded/)
    expect(f.calls.filter(c => c.startsWith('put:'))).toEqual([])
  })

  it('re-run on a configured Worker uploads nothing', async () => {
    const f = fakeDeps({ existing: LICENSE_NAMES })
    const result = await putLicenseSecrets(emptyCwd(), {}, {}, f.deps)
    expect(result.ok).toBe(true)
    expect(f.calls).toEqual(['whoami', 'list'])
  })

  it.each(LICENSE_NAMES)('--rotate %s without confirmation stops before writing or uploading', async (name) => {
    const f = fakeDeps({ existing: LICENSE_NAMES })
    const result = await putLicenseSecrets(emptyCwd(), {}, { rotate: [name] }, f.deps)
    expect(result.ok).toBe(false)
    expect(f.calls).toEqual(['whoami', 'list', `confirm:${name}`])
  })

  it('--rotate with --yes: confirm → write → upload only the rotated secret', async () => {
    const f = fakeDeps({ existing: LICENSE_NAMES })
    const result = await putLicenseSecrets(emptyCwd(), {}, { rotate: ['LICENSE_KEK'], yes: true }, f.deps)
    expect(result.ok).toBe(true)
    expect(f.calls).toEqual(['whoami', 'list', 'confirm:LICENSE_KEK', 'write-file', 'put:LICENSE_KEK'])
  })

  it('an upload failure midway reports the failing secret; earlier values are already on disk', async () => {
    const f = fakeDeps()
    const put = f.deps.putSecret
    f.deps.putSecret = async (name, value, cwd) => {
      if (name === 'LICENSE_KEY_PEPPER')
        throw new Error('network')
      return put(name, value, cwd)
    }
    const result = await putLicenseSecrets(emptyCwd(), {}, {}, f.deps)
    expect(result.ok).toBe(false)
    expect(result.messages.join('\n')).toMatch(/LICENSE_KEY_PEPPER upload failed: network/)
    expect(f.calls).toEqual(['whoami', 'list', 'confirm:', 'write-file', 'put:LICENSE_KEK'])
  })
})

describe('putSecrets orchestration', () => {
  const options = (extra: Partial<Parameters<typeof putSecrets>[1]> = {}) => {
    let cekReads = 0
    return {
      opts: { readConfigEncryptionKey: async () => { cekReads++; return 'the-cek' }, ...extra },
      cekReads: () => cekReads,
    }
  }

  it('refuses when the existing secrets cannot be listed, without reading the key or uploading', async () => {
    const f = fakeDeps({ listSecrets: async () => { throw new Error('wrangler exploded') } })
    const o = options()
    const result = await putSecrets(emptyCwd(), o.opts, f.deps)
    expect(result.ok).toBe(false)
    expect(result.messages.join('\n')).toMatch(/Cannot list existing Worker secrets/)
    expect(f.calls).toEqual(['whoami'])
    expect(o.cekReads()).toBe(0)
  })

  it('fresh Worker: uploads a generated JWT_SECRET and the provided key, never printing either', async () => {
    const f = fakeDeps()
    const result = await putSecrets(emptyCwd(), options({ initialAdminPassword: 'Init-Pass-123' }).opts, f.deps)
    expect(result.ok).toBe(true)
    expect(f.calls).toEqual(['whoami', 'list', 'confirm:', 'put:JWT_SECRET', 'put:CONFIG_ENCRYPTION_KEY', 'put:INITIAL_ADMIN_PASSWORD'])
    expect(f.uploaded.CONFIG_ENCRYPTION_KEY).toBe('the-cek')
    const text = result.messages.join('\n')
    for (const value of Object.values(f.uploaded))
      expect(text).not.toContain(value)
  })

  it('re-run: existing secrets are skipped and the key is not even read', async () => {
    const f = fakeDeps({ existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'] })
    const o = options()
    const result = await putSecrets(emptyCwd(), o.opts, f.deps)
    expect(result.ok).toBe(true)
    expect(f.calls.filter(c => c.startsWith('put:'))).toEqual([])
    expect(o.cekReads()).toBe(0)
  })

  it('--rotate CONFIG_ENCRYPTION_KEY without confirmation uploads nothing (not even the rotated JWT_SECRET)', async () => {
    const f = fakeDeps({ existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'] })
    const result = await putSecrets(emptyCwd(), options({ rotate: ['CONFIG_ENCRYPTION_KEY', 'JWT_SECRET'] }).opts, f.deps)
    expect(result.ok).toBe(false)
    expect(f.calls).toEqual(['whoami', 'list', 'confirm:CONFIG_ENCRYPTION_KEY'])
  })

  it('--rotate CONFIG_ENCRYPTION_KEY --yes confirms first, then uploads', async () => {
    const f = fakeDeps({ existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'] })
    const result = await putSecrets(emptyCwd(), options({ rotate: ['CONFIG_ENCRYPTION_KEY'], yes: true }).opts, f.deps)
    expect(result.ok).toBe(true)
    expect(f.calls).toEqual(['whoami', 'list', 'confirm:CONFIG_ENCRYPTION_KEY', 'put:CONFIG_ENCRYPTION_KEY'])
  })

  it('a plan error (missing key) uploads nothing', async () => {
    const f = fakeDeps()
    const result = await putSecrets(emptyCwd(), { readConfigEncryptionKey: async () => '' }, f.deps)
    expect(result.ok).toBe(false)
    expect(f.calls).toEqual(['whoami', 'list'])
  })

  it('PROXY_SHARED_SECRET from the environment is uploaded with the rest', async () => {
    const f = fakeDeps({ existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'] })
    const secret = 's'.repeat(40)
    const result = await putSecrets(emptyCwd(), options({ proxySharedSecret: secret }).opts, f.deps)
    expect(result.ok).toBe(true)
    expect(f.uploaded).toEqual({ PROXY_SHARED_SECRET: secret })
    expect(result.messages.join('\n')).not.toContain(secret)
  })

  it('without PROXY_SHARED_SECRET the result says how to set it', async () => {
    const f = fakeDeps({ existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'] })
    const result = await putSecrets(emptyCwd(), options().opts, f.deps)
    expect(result.messages.join('\n')).toMatch(/PROXY_SHARED_SECRET: skipped/)
  })
})
