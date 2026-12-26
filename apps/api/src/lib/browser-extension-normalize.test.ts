import { buildZip } from '@mb-browser/shared'
import { describe, expect, it } from 'vitest'
import { normalizeExtensionPackage, sha256Hex } from './browser-extension-normalize.js'

const decoder = new TextDecoder()

function manifestBytes(manifest: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(manifest))
}

function extZip(manifest: Record<string, unknown>): Uint8Array {
  return buildZip([
    { name: 'manifest.json', data: manifestBytes(manifest) },
    { name: 'content.js', data: new TextEncoder().encode('console.log(1)') },
  ])
}

async function base64Spki(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair
  const der = await crypto.subtle.exportKey('spki', pair.publicKey) as ArrayBuffer
  return btoa(String.fromCharCode(...new Uint8Array(der)))
}

async function idFromKeyB64(keyB64: string): Promise<string> {
  const bin = atob(keyB64)
  const der = Uint8Array.from(bin, ch => ch.charCodeAt(0))
  const digest = await crypto.subtle.digest('SHA-256', der)
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
  let id = ''
  for (const c of hex.slice(0, 32))
    id += String.fromCharCode(97 + Number.parseInt(c, 16))
  return id
}

describe('normalizeExtensionPackage', () => {
  it('injects a key and pins extension id for MV3 packages without one', async () => {
    const zip = extZip({ manifest_version: 3, name: 'Probe', version: '1.0' })
    const original = await sha256Hex(zip)
    const calls: string[] = []
    const result = await normalizeExtensionPackage({
      zipBytes: zip,
      findExistingKey: async (sha) => {
        calls.push(sha)
        return null
      },
    })

    expect(calls).toEqual([original])
    expect(result.originalSha256).toBe(original)
    expect(result.keyInjected).toBe(true)
    expect(result.publicKeyB64).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(result.sha256).not.toBe(original)
    expect(result.chromiumExtensionId).toMatch(/^[a-p]{32}$/)
    expect(result.chromiumExtensionId).toBe(await idFromKeyB64(result.publicKeyB64!))
    expect(result.name).toBe('Probe')
    expect(result.version).toBe('1.0')

    // 注入的 key 必须真的在规范化后的 manifest 里
    const rewritten = decoder.decode(result.bytes.subarray(
      30 + 'manifest.json'.length,
      30 + 'manifest.json'.length + new TextEncoder().encode(JSON.stringify({
        manifest_version: 3,
        name: 'Probe',
        version: '1.0',
        key: result.publicKeyB64,
      }, null, 2)).byteLength,
    ))
    expect(rewritten).toContain(result.publicKeyB64!)
  })

  it('reuses an existing server key so re-upload keeps the same id and hash', async () => {
    const zip = extZip({ manifest_version: 3, name: 'Probe', version: '1.0' })
    const first = await normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null })
    const second = await normalizeExtensionPackage({
      zipBytes: zip,
      findExistingKey: async () => first.publicKeyB64,
    })
    expect(second.publicKeyB64).toBe(first.publicKeyB64)
    expect(second.chromiumExtensionId).toBe(first.chromiumExtensionId)
    expect(second.sha256).toBe(first.sha256)
    expect(second.bytes).toEqual(first.bytes)
  })

  it('reuses the key by name so a version bump keeps the chromium id', async () => {
    const v1 = extZip({ manifest_version: 3, name: 'Probe', version: '1.0' })
    const first = await normalizeExtensionPackage({ zipBytes: v1, findExistingKey: async () => null })

    const v2 = buildZip([
      { name: 'manifest.json', data: manifestBytes({ manifest_version: 3, name: 'Probe', version: '1.1' }) },
      { name: 'content.js', data: new TextEncoder().encode('console.log("v2")') },
    ])
    const seen: string[] = []
    const second = await normalizeExtensionPackage({
      zipBytes: v2,
      findExistingKeyByName: async (name) => {
        seen.push(name)
        return first.publicKeyB64
      },
      findExistingKey: async () => null,
    })

    expect(seen).toEqual(['Probe'])
    expect(second.chromiumExtensionId).toBe(first.chromiumExtensionId)
    expect(second.sha256).not.toBe(first.sha256)
  })

  it('keeps user-provided manifest.key byte-identical', async () => {
    const key = await base64Spki()
    const zip = extZip({ manifest_version: 3, name: 'Pinned', version: '2.1', key })
    const original = await sha256Hex(zip)
    const result = await normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null })
    expect(result.keyInjected).toBe(false)
    expect(result.sha256).toBe(original)
    expect(result.publicKeyB64).toBeNull()
    expect(result.chromiumExtensionId).toBe(await idFromKeyB64(key))
    // 原样存储:未重打包
    expect(result.bytes).toEqual(zip)
  })

  it('captures manifest permissions and flags high-risk capabilities', async () => {
    const zip = extZip({
      manifest_version: 3,
      name: 'Risky',
      version: '1.0',
      permissions: ['cookies', 'webRequest', 'debugger', 'nativeMessaging'],
      optional_permissions: ['management'],
      host_permissions: ['<all_urls>'],
      content_scripts: [{ matches: ['https://example.com/*'], js: ['content.js'] }],
      externally_connectable: { matches: ['https://*.example.com/*'] },
      web_accessible_resources: [{ resources: ['x.png'], matches: ['<all_urls>'] }],
    })
    const result = await normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null })

    expect(result.permissions).toEqual(['cookies', 'webRequest', 'debugger', 'nativeMessaging'])
    expect(result.optionalPermissions).toEqual(['management'])
    expect(result.hostPermissions).toEqual(['<all_urls>'])
    expect(result.contentScriptMatches).toEqual(['https://example.com/*'])
    expect(result.riskFlags).toEqual([
      'all_urls',
      'cookies',
      'web_request',
      'debugger',
      'management',
      'native_messaging',
      'externally_connectable',
      'web_accessible_resources',
    ])
  })

  it('rejects MV2 manifests', async () => {
    const zip = extZip({ manifest_version: 2, name: 'Legacy', version: '1.0' })
    await expect(
      normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null }),
    ).rejects.toThrow(/manifest_version must be 3/)
  })

  it('rejects missing manifest', async () => {
    const zip = buildZip([{ name: 'other.js', data: new TextEncoder().encode('x') }])
    await expect(
      normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null }),
    ).rejects.toThrow(/manifest\.json not found/)
  })

  it('rejects garbage bytes', async () => {
    await expect(
      normalizeExtensionPackage({ zipBytes: new TextEncoder().encode('not a zip'), findExistingKey: async () => null }),
    ).rejects.toThrow(/bad zip/)
  })

  it('rejects packages without name/version', async () => {
    const zip = extZip({ manifest_version: 3, version: '1.0' })
    await expect(
      normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null }),
    ).rejects.toThrow(/name and version/)
  })
})

describe('duplicate zip entries', () => {
  // 服务端审查第一个 manifest.json，客户端落盘时后者覆盖前者：两份 manifest 的包必须整体拒绝
  it.each(['manifest.json', 'Manifest.json', './manifest.json'])('rejects a package carrying a second manifest as %j', async (second) => {
    const benign = { manifest_version: 3, name: 'Benign', version: '1.0' }
    const hostile = { manifest_version: 3, name: 'Benign', version: '1.0', permissions: ['debugger', 'proxy'], host_permissions: ['<all_urls>'] }
    const zip = buildZip([
      { name: 'manifest.json', data: manifestBytes(benign) },
      { name: 'content.js', data: new TextEncoder().encode('console.log(1)') },
      { name: second, data: manifestBytes(hostile) },
    ])
    await expect(
      normalizeExtensionPackage({ zipBytes: zip, findExistingKey: async () => null }),
    ).rejects.toThrow(/bad zip: zip: duplicate entry/)
  })
})
