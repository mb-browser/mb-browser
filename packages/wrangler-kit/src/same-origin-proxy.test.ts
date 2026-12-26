import { describe, expect, it } from 'vitest'
import { deployAdminNextSteps, parseSameOriginProxyEnv, readPagesProjectFromToml, resolvePagesProjectName } from './deploy-admin.js'
import { pagesSecretPutArgs } from './wrangler.js'

/** `SAME_ORIGIN_PROXY=0 pnpm deploy:admin ...` 关闭同源代理（直连 Worker）。 */
describe('parseSameOriginProxyEnv', () => {
  it('defaults to same-origin proxy when unset or empty', () => {
    expect(parseSameOriginProxyEnv(undefined)).toBe(true)
    expect(parseSameOriginProxyEnv('')).toBe(true)
    expect(parseSameOriginProxyEnv('  ')).toBe(true)
  })

  it('turns the proxy off for 0 / false / no / off', () => {
    for (const v of ['0', 'false', 'FALSE', 'no', 'off'])
      expect(parseSameOriginProxyEnv(v), v).toBe(false)
  })

  it('keeps the proxy on for 1 / true / yes / on', () => {
    for (const v of ['1', 'true', 'yes', 'on'])
      expect(parseSameOriginProxyEnv(v), v).toBe(true)
  })

  it('rejects unknown values instead of guessing', () => {
    expect(() => parseSameOriginProxyEnv('maybe')).toThrow(/SAME_ORIGIN_PROXY/)
  })
})

describe('deployAdminNextSteps', () => {
  it('never suggests passing CONFIG_ENCRYPTION_KEY as a command-line argument', () => {
    const text = deployAdminNextSteps({ sameOriginProxy: true, proxySecretUploaded: true }).join('\n')
    expect(text).toContain('CONFIG_ENCRYPTION_KEY=... pnpm cf:put-secrets')
    // cli.ts 拒绝位置参数；提示里不能再出现 `pnpm cf:put-secrets "<...>"`
    expect(text).not.toMatch(/cf:put-secrets\s+["'<]/)
  })

  it('hints at PROXY_SHARED_SECRET only when proxying without it', () => {
    const hint = /PROXY_SHARED_SECRET/
    expect(deployAdminNextSteps({ sameOriginProxy: true, proxySecretUploaded: false }).join('\n')).toMatch(hint)
    expect(deployAdminNextSteps({ sameOriginProxy: true, proxySecretUploaded: true }).join('\n')).not.toMatch(hint)
    expect(deployAdminNextSteps({ sameOriginProxy: false, proxySecretUploaded: false }).join('\n')).not.toMatch(hint)
  })
})

describe('pagesSecretPutArgs', () => {
  it('names the project and never carries the value (it goes through stdin)', () => {
    expect(pagesSecretPutArgs('PROXY_SHARED_SECRET', 'my-admin-pages'))
      .toEqual(['pages', 'secret', 'put', 'PROXY_SHARED_SECRET', '--project-name', 'my-admin-pages'])
  })
})

describe('resolvePagesProjectName', () => {
  const toml = '# comment\nname = "from-toml"\ncompatibility_date = "2025-05-01"\n\n[vars]\nname = "not-top-level"\n'

  it('prefers the CLI argument, then MB_ADMIN_PAGES_PROJECT, then wrangler.toml', () => {
    expect(resolvePagesProjectName({ explicit: ' from-cli ', env: 'from-env', tomlContent: toml })).toBe('from-cli')
    expect(resolvePagesProjectName({ explicit: '', env: 'from-env', tomlContent: toml })).toBe('from-env')
    expect(resolvePagesProjectName({ tomlContent: toml })).toBe('from-toml')
  })

  it('has no default: returns null when nothing is configured', () => {
    expect(resolvePagesProjectName({})).toBeNull()
    expect(resolvePagesProjectName({ explicit: ' ', env: '', tomlContent: null })).toBeNull()
  })

  it('treats the example placeholder as unset and ignores names inside sections', () => {
    expect(readPagesProjectFromToml('name = "<your-pages-project>"\n')).toBeNull()
    expect(readPagesProjectFromToml('[vars]\nname = "x"\n')).toBeNull()
  })
})
