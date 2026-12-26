import { randomBytes } from 'node:crypto'
import type {
  PackageActivateInput,
  PackageActivatePurpose,
  PackageActivateResponse,
  PackageLaunchTokenClaims,
} from '@mb-browser/shared'
import { API_ROUTES, PACKAGE_DEK_HKDF_INFO } from '@mb-browser/shared'
import { fetchWithRetry } from '../net/retry.js'

/**
 * ADR-022：导出包客户端许可。
 * - 调服务端 activate，拿签名令牌 + 机器包装 DEK；
 * - 用内置公钥验签，再用 licenseKey + machineHash 解包 DEK；
 * - 不持久化 DEK（strict 模式）；调用方用完即弃。
 */

export type PackageLicenseClientErrorCode =
  | 'network'
  | 'invalid_response'
  | 'license_denied'
  | 'token_invalid'
  | 'dek_unwrap_failed'

export class PackageLicenseClientError extends Error {
  constructor(
    readonly code: PackageLicenseClientErrorCode,
    message: string,
    readonly serverCode?: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'PackageLicenseClientError'
  }
}

export interface ActivatePackageLicenseInput {
  serverUrl: string
  licenseKey: string
  packageId: string
  licenseId: string
  machineHash: string
  /** 见 PackageActivateInput.legacyMachineHashes */
  legacyMachineHashes?: string[]
  machineLabel?: string | null
  appVersion?: string | null
  /** base64(SPKI)，构建时内置，不能来自包内可改文件。 */
  publicKey: string
  /**
   * `recover` = 只为崩溃恢复取回 DEK，不计数、不能启动浏览器。
   * 缺省 `launch`。
   */
  purpose?: PackageActivatePurpose
  fetchImpl?: typeof globalThis.fetch
  /** 单次请求超时，缺省 15s；超时按临时故障重试。 */
  timeoutMs?: number
  /**
   * 整个申请的总时限（含退避重试、响应体中断后的重试轮、换新 nonce 的重新申请），缺省 120s。
   * 到时停止重试，按网络不可达报错。
   */
  totalTimeoutMs?: number
}

/** activate 单次请求的默认超时。 */
export const PACKAGE_ACTIVATE_TIMEOUT_MS = 15_000
/** activate 整个申请的默认总时限。 */
export const PACKAGE_ACTIVATE_TOTAL_TIMEOUT_MS = 120_000

export interface ActivatedPackageLicense {
  claims: PackageLaunchTokenClaims
  /** 32 字节 payload key；只在调用方内存中驻留。 */
  dek: Buffer
  serverTime: string
  /**
   * `true` 表示这是恢复专用令牌（`claims.purpose === 'recover'`），
   * 只能用来回写崩溃残留的明文，**不得**据此启动浏览器。
   */
  recoveryOnly: boolean
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined)
    return 'null'
  if (typeof value !== 'object')
    return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value))
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'))
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

/** WebCrypto 的 DOM 类型要求 ArrayBuffer，Buffer/Uint8Array 的泛型可能带 SharedArrayBuffer。 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

async function verifyToken(input: {
  publicKey: string
  claims: PackageLaunchTokenClaims
  signature: string
}): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'spki',
    toArrayBuffer(decodeBase64(input.publicKey)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    toArrayBuffer(decodeBase64(input.signature)),
    toArrayBuffer(utf8(canonicalJson(input.claims))),
  )
}

async function unwrapDek(input: {
  wrappedDek: string
  licenseKey: string
  machineHash: string
}): Promise<Buffer> {
  const payload = decodeBase64(input.wrappedDek)
  if (payload.byteLength <= 12)
    throw new PackageLicenseClientError('dek_unwrap_failed', 'wrapped DEK is truncated')
  const nonce = payload.subarray(0, 12)
  const ciphertext = payload.subarray(12)

  const ikm = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(utf8(input.licenseKey)),
    'HKDF',
    false,
    ['deriveKey'],
  )
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(utf8(input.machineHash)),
      info: toArrayBuffer(utf8(PACKAGE_DEK_HKDF_INFO)),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  )

  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce) },
      key,
      toArrayBuffer(ciphertext),
    )
    const dek = Buffer.from(plaintext)
    if (dek.byteLength !== 32)
      throw new Error('decrypted DEK is not 32 bytes')
    return dek
  }
  catch (error) {
    throw new PackageLicenseClientError(
      'dek_unwrap_failed',
      `failed to unwrap package DEK: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function parseTime(value: string, label: string): number {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed))
    throw new PackageLicenseClientError('token_invalid', `${label} is not a valid ISO date`)
  return parsed
}

function assertClaims(input: {
  claims: PackageLaunchTokenClaims
  packageId: string
  licenseId: string
  machineHash: string
  nonce: string
}): void {
  const { claims } = input
  if (claims.v !== 1)
    throw new PackageLicenseClientError('token_invalid', 'unsupported launch token version')
  if (claims.purpose !== undefined && claims.purpose !== 'launch' && claims.purpose !== 'recover')
    throw new PackageLicenseClientError('token_invalid', 'unsupported launch token purpose')
  if (claims.packageId !== input.packageId)
    throw new PackageLicenseClientError('token_invalid', 'launch token packageId mismatch')
  if (claims.licenseId !== input.licenseId)
    throw new PackageLicenseClientError('token_invalid', 'launch token licenseId mismatch')
  if (claims.machineHash !== input.machineHash)
    throw new PackageLicenseClientError('token_invalid', 'launch token machine mismatch')
  if (claims.nonce !== input.nonce)
    throw new PackageLicenseClientError('token_invalid', 'launch token nonce mismatch')
  if (claims.maxLaunches !== null && claims.launchCountAfter > claims.maxLaunches)
    throw new PackageLicenseClientError('token_invalid', 'launch token exceeds the license limit')
  if (claims.purpose === 'recover') {
    // 恢复专用令牌不发放任何启动次数
    if (claims.launchesGranted !== 0)
      throw new PackageLicenseClientError('token_invalid', 'recovery token must not grant launches')
  }
  else if (!Number.isInteger(claims.launchesGranted) || claims.launchesGranted <= 0) {
    throw new PackageLicenseClientError('token_invalid', 'launch token has no granted launches')
  }

  const skewMs = 5 * 60_000
  const serverTime = parseTime(claims.serverTime, 'serverTime')
  const leaseExpiresAt = parseTime(claims.leaseExpiresAt, 'leaseExpiresAt')
  if (leaseExpiresAt <= serverTime - skewMs)
    throw new PackageLicenseClientError('token_invalid', 'launch lease has expired')
  // 恢复令牌本来就是发给「已到期」的许可的，不能再要求许可未到期
  if (claims.purpose !== 'recover' && claims.licenseExpiresAt) {
    const licenseExpiresAt = parseTime(claims.licenseExpiresAt, 'licenseExpiresAt')
    if (licenseExpiresAt <= serverTime - skewMs)
      throw new PackageLicenseClientError('token_invalid', 'license has expired')
  }
}

/** 读响应体失败的重试轮数（每轮内部 fetchWithRetry 还会按节奏重试）。 */
const BODY_READ_ROUNDS = 3

export async function activatePackageLicense(
  input: ActivatePackageLicenseInput,
): Promise<ActivatedPackageLicense> {
  // 总时限覆盖下面所有轮次：中止后 fetchWithRetry 不再等待 / 重发，按网络不可达报错
  const deadline = AbortSignal.timeout(input.totalTimeoutMs ?? PACKAGE_ACTIVATE_TOTAL_TIMEOUT_MS)
  try {
    return await activateOnce(input, deadline)
  }
  catch (error) {
    // 该 nonce 已无法重放（机器被管理员重置、租约已过等）→ 换新 nonce 按一次新的启动申请（只一次）
    if (error instanceof PackageLicenseClientError && error.serverCode === 'package_license_nonce_reused')
      return activateOnce(input, deadline)
    throw error
  }
}

async function activateOnce(
  input: ActivatePackageLicenseInput,
  deadline: AbortSignal,
): Promise<ActivatedPackageLicense> {
  const serverUrl = input.serverUrl.replace(/\/+$/, '')
  const nonce = randomBytes(16).toString('base64')
  const body: PackageActivateInput = {
    licenseKey: input.licenseKey,
    packageId: input.packageId,
    nonce,
    machineHash: input.machineHash,
    ...(input.legacyMachineHashes?.length ? { legacyMachineHashes: input.legacyMachineHashes } : {}),
    machineLabel: input.machineLabel ?? null,
    appVersion: input.appVersion ?? null,
    ...(input.purpose === 'recover' ? { purpose: 'recover' as const } : {}),
  }

  let response!: Response
  let text = ''
  for (let round = 1; ; round += 1) {
    try {
      // 服务端按 nonce 幂等（同一 nonce 只扣一次、重复请求重发同一张令牌），所以可以安全重试；
      // 每次重试沿用同一个 body（同一 nonce）。单次超时也按临时故障重试
      response = await fetchWithRetry(`${serverUrl}${API_ROUTES.packageLicenses.activate}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }, {
        retry: true,
        target: API_ROUTES.packageLicenses.activate,
        timeoutMs: input.timeoutMs ?? PACKAGE_ACTIVATE_TIMEOUT_MS,
        fetchImpl: input.fetchImpl ?? globalThis.fetch,
        signal: deadline,
      })
    }
    catch (error) {
      throw new PackageLicenseClientError(
        'network',
        `license server is unreachable: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    try {
      // 响应头到了、响应体在途中断开（或单次超时落在读响应体阶段）：服务端可能已经扣次，
      // 用同一 nonce 再来一轮，服务端会重放同一张令牌
      text = await response.text()
      break
    }
    catch (error) {
      if (round >= BODY_READ_ROUNDS || deadline.aborted) {
        throw new PackageLicenseClientError(
          'network',
          `license server response was interrupted: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  let payload: unknown
  try {
    payload = JSON.parse(text)
  }
  catch {
    throw new PackageLicenseClientError('invalid_response', 'license server returned invalid JSON', undefined, response.status)
  }

  if (!response.ok) {
    const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    const serverCode = typeof record.code === 'string' ? record.code : undefined
    const message = typeof record.error === 'string' ? record.error : `license activation failed (${response.status})`
    throw new PackageLicenseClientError('license_denied', message, serverCode, response.status)
  }

  const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null
  if (!record || !record.launch || typeof record.launch !== 'object')
    throw new PackageLicenseClientError('invalid_response', 'license response is missing launch token')
  const launch = record.launch as Record<string, unknown>
  const claims = launch.claims as PackageLaunchTokenClaims | undefined
  const signature = launch.signature
  if (!claims || typeof signature !== 'string')
    throw new PackageLicenseClientError('invalid_response', 'license response is missing signature')
  if (typeof record.wrappedDek !== 'string' || !record.wrappedDek)
    throw new PackageLicenseClientError('invalid_response', 'license response is missing wrapped DEK')

  assertClaims({
    claims,
    packageId: input.packageId,
    licenseId: input.licenseId,
    machineHash: input.machineHash,
    nonce,
  })

  let verified = false
  try {
    verified = await verifyToken({ publicKey: input.publicKey, claims, signature })
  }
  catch {
    verified = false
  }
  if (!verified)
    throw new PackageLicenseClientError('token_invalid', 'launch token signature is invalid')

  const dek = await unwrapDek({
    wrappedDek: record.wrappedDek,
    licenseKey: input.licenseKey,
    machineHash: input.machineHash,
  })

  return {
    claims,
    dek,
    serverTime: claims.serverTime,
    recoveryOnly: claims.purpose === 'recover',
  }
}

/** 测试/诊断用：保持与服务端一致的签名载荷序列化。 */
export const __canonicalJsonForTests = canonicalJson