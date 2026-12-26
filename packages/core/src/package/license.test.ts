import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { configureNetworkRetry } from '../net/retry.js'
import {
  PACKAGE_DEK_HKDF_INFO,
  type PackageActivateInput,
  type PackageLaunchTokenClaims,
} from '@mb-browser/shared'
import {
  __canonicalJsonForTests,
  activatePackageLicense,
  PackageLicenseClientError,
} from './license.js'

const licenseKey = 'mbl_test_license_key'
const packageId = 'pkg-1'
const licenseId = 'lic-1'
const machineHash = 'machine-a'

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

async function generateKeyPair(): Promise<{ privateKey: CryptoKey, publicKey: string }> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair
  const spki = await crypto.subtle.exportKey('spki', pair.publicKey) as ArrayBuffer
  return {
    privateKey: pair.privateKey,
    publicKey: Buffer.from(spki).toString('base64'),
  }
}

async function wrapDek(dek: Buffer, key: string, machine: string): Promise<string> {
  const ikm = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(utf8(key)),
    'HKDF',
    false,
    ['deriveKey'],
  )
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(utf8(machine)),
      info: toArrayBuffer(utf8(PACKAGE_DEK_HKDF_INFO)),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    aesKey,
    toArrayBuffer(new Uint8Array(dek)),
  )
  return Buffer.concat([Buffer.from(nonce), Buffer.from(ciphertext)]).toString('base64')
}

async function signClaims(privateKey: CryptoKey, claims: PackageLaunchTokenClaims): Promise<string> {
  const data = toArrayBuffer(utf8(__canonicalJsonForTests(claims)))
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data)
  return Buffer.from(signature).toString('base64')
}

function claimsFor(
  body: PackageActivateInput,
  overrides: Partial<PackageLaunchTokenClaims> = {},
): PackageLaunchTokenClaims {
  const now = Date.now()
  return {
    v: 1,
    jti: `jti-${now}`,
    licenseId,
    packageId,
    nonce: body.nonce,
    activationId: 'act-1',
    machineHash,
    launchesGranted: 1,
    launchCountAfter: 1,
    maxLaunches: 10,
    licenseExpiresAt: '2099-01-01T00:00:00.000Z',
    leaseExpiresAt: new Date(now + 5 * 60_000).toISOString(),
    serverTime: new Date(now).toISOString(),
    ...overrides,
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function mockFetch(
  handler: (body: PackageActivateInput) => Promise<Response>,
): typeof globalThis.fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as PackageActivateInput
    return handler(body)
  }) as typeof globalThis.fetch
}

async function invoke(
  input: {
    publicKey: string
    fetchImpl: typeof globalThis.fetch
    key?: string
    machine?: string
    purpose?: 'recover'
    totalTimeoutMs?: number
  },
) {
  return activatePackageLicense({
    serverUrl: 'https://api.example.test',
    licenseKey: input.key ?? licenseKey,
    packageId,
    licenseId,
    machineHash: input.machine ?? machineHash,
    publicKey: input.publicKey,
    purpose: input.purpose,
    fetchImpl: input.fetchImpl,
    totalTimeoutMs: input.totalTimeoutMs,
  })
}

describe('package license client', () => {
  it('verifies the launch token and unwraps the DEK', async () => {
    const { privateKey, publicKey } = await generateKeyPair()
    const dek = randomBytes(32)
    const wrappedDek = await wrapDek(dek, licenseKey, machineHash)

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body)
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    const activated = await invoke({ publicKey, fetchImpl })
    expect(activated.dek.equals(dek)).toBe(true)
    expect(activated.claims.launchCountAfter).toBe(1)
  })

  it('rejects a token signed by another key', async () => {
    const { publicKey } = await generateKeyPair()
    const attacker = await generateKeyPair()
    const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body)
      return jsonResponse({
        launch: { claims, signature: await signClaims(attacker.privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ code: 'token_invalid' })
  })

  it('rejects a nonce mismatch (replayed response)', async () => {
    const { privateKey, publicKey } = await generateKeyPair()
    const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body, { nonce: 'another-nonce' })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({
      code: 'token_invalid',
    })
  })

  it('rejects an already expired lease', async () => {
    const { privateKey, publicKey } = await generateKeyPair()
    const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body, { leaseExpiresAt: '2000-01-01T00:00:00.000Z' })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({
      code: 'token_invalid',
    })
  })

  it('rejects a token that exceeds maxLaunches', async () => {
    const { privateKey, publicKey } = await generateKeyPair()
    const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body, { launchCountAfter: 11 })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({
      code: 'token_invalid',
    })
  })

  it('rejects a DEK wrapped for another machine', async () => {
    const { privateKey, publicKey } = await generateKeyPair()
    const wrappedDek = await wrapDek(randomBytes(32), licenseKey, 'machine-b')

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body)
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({
      code: 'dek_unwrap_failed',
    })
  })

  it('surfaces server denial codes', async () => {
    const { publicKey } = await generateKeyPair()
    const fetchImpl = mockFetch(async () => jsonResponse({
      code: 'package_license_expired',
      error: 'License has expired',
    }, 403))

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({
      code: 'license_denied',
      serverCode: 'package_license_expired',
      status: 403,
    })
  })

  it('classifies network failures', async () => {
    const { publicKey } = await generateKeyPair()
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof globalThis.fetch

    await expect(invoke({ publicKey, fetchImpl })).rejects.toBeInstanceOf(PackageLicenseClientError)
    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ code: 'network' })
  })

  it('033: retries a lost response with the same nonce (the server deduplicates by nonce)', async () => {
    configureNetworkRetry({ delaysMs: [1, 1], random: () => 0.5 })
    try {
      const { privateKey, publicKey } = await generateKeyPair()
      const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)
      const nonces: string[] = []
      let calls = 0
      const fetchImpl = mockFetch(async (body) => {
        nonces.push(body.nonce)
        calls += 1
        if (calls === 1)
          throw new TypeError('socket hang up') // 服务端可能已经扣过，响应丢了
        if (calls === 2)
          return jsonResponse({ error: 'bad gateway' }, 502)
        const claims = claimsFor(body)
        return jsonResponse({ launch: { claims, signature: await signClaims(privateKey, claims) }, wrappedDek, dekNonce: '', serverTime: claims.serverTime })
      })
      const activated = await invoke({ publicKey, fetchImpl })
      expect(activated.claims.launchesGranted).toBe(1)
      expect(nonces).toHaveLength(3)
      expect(new Set(nonces).size).toBe(1)
    }
    finally {
      configureNetworkRetry({ delaysMs: [] })
    }
  })

  it('033: a response body cut off mid-stream is retried with the same nonce', async () => {
    configureNetworkRetry({ delaysMs: [1], random: () => 0.5 })
    try {
      const { privateKey, publicKey } = await generateKeyPair()
      const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)
      const nonces: string[] = []
      const fetchImpl = mockFetch(async (body) => {
        nonces.push(body.nonce)
        if (nonces.length === 1) {
          // 200 已经发出（服务端已扣次），响应体传到一半连接断开
          const broken = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"launch":'))
              controller.error(new TypeError('terminated'))
            },
          })
          return new Response(broken, { status: 200, headers: { 'content-type': 'application/json' } })
        }
        const claims = claimsFor(body)
        return jsonResponse({ launch: { claims, signature: await signClaims(privateKey, claims) }, wrappedDek, dekNonce: '', serverTime: claims.serverTime })
      })
      const activated = await invoke({ publicKey, fetchImpl })
      expect(activated.claims.launchesGranted).toBe(1)
      expect(nonces).toHaveLength(2)
      expect(nonces[1]).toBe(nonces[0])
    }
    finally {
      configureNetworkRetry({ delaysMs: [] })
    }
  })

  it('033: nonce no longer replayable → one fresh request with a new nonce', async () => {
    const { privateKey, publicKey } = await generateKeyPair()
    const wrappedDek = await wrapDek(randomBytes(32), licenseKey, machineHash)
    const nonces: string[] = []
    const fetchImpl = mockFetch(async (body) => {
      nonces.push(body.nonce)
      if (nonces.length === 1)
        return jsonResponse({ code: 'package_license_nonce_reused', error: 'request a new launch' }, 409)
      const claims = claimsFor(body)
      return jsonResponse({ launch: { claims, signature: await signClaims(privateKey, claims) }, wrappedDek, dekNonce: '', serverTime: claims.serverTime })
    })
    await invoke({ publicKey, fetchImpl })
    expect(nonces).toHaveLength(2)
    expect(nonces[1]).not.toBe(nonces[0])
  })

  it('033: a body that keeps breaking gives up after 3 rounds as a network error', async () => {
    const { publicKey } = await generateKeyPair()
    let calls = 0
    const fetchImpl = mockFetch(async () => {
      calls += 1
      const broken = new ReadableStream({
        start(controller) {
          controller.error(new TypeError('terminated'))
        },
      })
      return new Response(broken, { status: 200 })
    })
    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ code: 'network' })
    expect(calls).toBe(3)
  })

  it('033: a fresh nonce is tried only once after nonce_reused', async () => {
    const { publicKey } = await generateKeyPair()
    const nonces: string[] = []
    const fetchImpl = mockFetch(async (body) => {
      nonces.push(body.nonce)
      return jsonResponse({ code: 'package_license_nonce_reused', error: 'request a new launch' }, 409)
    })
    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ code: 'license_denied', serverCode: 'package_license_nonce_reused' })
    expect(nonces).toHaveLength(2)
  })

  it('033: the total time limit stops retrying and reports the server unreachable', async () => {
    configureNetworkRetry({ delaysMs: [60_000, 60_000], random: () => 0.5 })
    try {
      const { publicKey } = await generateKeyPair()
      const fetchImpl = mockFetch(async () => jsonResponse({}, 503))
      const started = Date.now()
      await expect(invoke({ publicKey, fetchImpl, totalTimeoutMs: 50 })).rejects.toMatchObject({ code: 'network' })
      expect(Date.now() - started).toBeLessThan(5_000)
    }
    finally {
      configureNetworkRetry({ delaysMs: [] })
    }
  })

  it('033: business refusals are not retried', async () => {
    configureNetworkRetry({ delaysMs: [1, 1] })
    try {
      const { publicKey } = await generateKeyPair()
      let calls = 0
      const fetchImpl = mockFetch(async () => {
        calls += 1
        return jsonResponse({ code: 'package_license_exhausted', error: 'No launches left' }, 409)
      })
      await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ serverCode: 'package_license_exhausted' })
      expect(calls).toBe(1)
    }
    finally {
      configureNetworkRetry({ delaysMs: [] })
    }
  })
})

describe('recovery-only activation', () => {
  async function keyPairAndDek() {
    const { privateKey, publicKey } = await generateKeyPair()
    const dek = randomBytes(32)
    const wrappedDek = await wrapDek(dek, licenseKey, machineHash)
    return { privateKey, publicKey, dek, wrappedDek }
  }

  function recoveryClaims(body: PackageActivateInput, overrides: Partial<PackageLaunchTokenClaims> = {}) {
    return claimsFor(body, {
      purpose: 'recover',
      launchesGranted: 0,
      launchCountAfter: 10,
      maxLaunches: 10,
      ...overrides,
    })
  }

  it('sends purpose=recover only when asked, and normal activations do not carry it', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()
    const bodies: PackageActivateInput[] = []
    const fetchImpl = mockFetch(async (body) => {
      bodies.push(body)
      const claims = claimsFor(body)
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await invoke({ publicKey, fetchImpl })
    expect(bodies[0]).not.toHaveProperty('purpose')
    await invoke({ publicKey, fetchImpl, purpose: 'recover' })
    expect(bodies[1]!.purpose).toBe('recover')
  })

  it('accepts a recovery token for an exhausted license: no launches granted, DEK still unwrapped', async () => {
    const { privateKey, publicKey, dek, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = recoveryClaims(body)
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    const activated = await invoke({ publicKey, fetchImpl, purpose: 'recover' })
    expect(activated.recoveryOnly).toBe(true)
    expect(activated.claims.launchesGranted).toBe(0)
    expect(activated.dek.equals(dek)).toBe(true)
  })

  it('accepts a recovery token for a license that is already expired', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = recoveryClaims(body, { licenseExpiresAt: '2020-01-01T00:00:00.000Z' })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl, purpose: 'recover' })).resolves.toMatchObject({ recoveryOnly: true })
  })

  it('a normal launch token for an expired license is still rejected', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body, { licenseExpiresAt: '2020-01-01T00:00:00.000Z' })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ code: 'token_invalid' })
  })

  it('rejects a recovery token that grants launches', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = recoveryClaims(body, { launchesGranted: 1 })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl, purpose: 'recover' })).rejects.toMatchObject({ code: 'token_invalid' })
  })

  it('rejects a non-recovery token that grants no launches (e.g. an old server answering recover with a stub)', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body, { launchesGranted: 0 })
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl })).rejects.toMatchObject({ code: 'token_invalid' })
  })

  it('rejects an unknown purpose value and never marks such a token recovery-only', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = { ...claimsFor(body), purpose: 'admin' } as unknown as PackageLaunchTokenClaims
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    await expect(invoke({ publicKey, fetchImpl, purpose: 'recover' })).rejects.toMatchObject({ code: 'token_invalid' })
  })

  it('a recovery token is not recoveryOnly when it is actually a plain launch token', async () => {
    const { privateKey, publicKey, wrappedDek } = await keyPairAndDek()

    const fetchImpl = mockFetch(async (body) => {
      const claims = claimsFor(body)
      return jsonResponse({
        launch: { claims, signature: await signClaims(privateKey, claims) },
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    })

    const activated = await invoke({ publicKey, fetchImpl, purpose: 'recover' })
    expect(activated.recoveryOnly).toBe(false)
  })
})