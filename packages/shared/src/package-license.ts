/**
 * ADR-022：导出包的服务端许可（硬约束）。
 *
 * 浏览器数据始终本地；这里只定义许可、机器绑定与启动授权的跨端契约。
 * strict 模式每次启动联网预扣 1 次；lease 模式一次预扣 N 次，租约内离线扣减。
 */

export const PACKAGE_LICENSE_FORMAT = 1

/** DEK 对客户端二次包装时使用的 HKDF info；salt = machineHash。 */
export const PACKAGE_DEK_HKDF_INFO = 'mb-package-dek-v1'

export type PackageLicenseStatus = 'active' | 'revoked' | 'exhausted' | 'expired'

export type PackageLicenseBindMode = 'single' | 'none'

export type PackageLicenseMode = 'strict' | 'lease'

/**
 * activate 的用途。
 * - `launch`（缺省）：正常启动，签发即扣次；
 * - `recover`：只为崩溃残留的明文取回 DEK 回来回写密文，**不计数、不允许启动浏览器**。
 *   只对「已经成功启动过至少一次、且现已耗尽或到期」的许可开放；吊销一律拒绝。
 */
export type PackageActivatePurpose = 'launch' | 'recover'

export interface PackageLicenseCreateInput {
  /** 许可归属的 Browser；用于审计与权限校验。 */
  browserId: string
  /** 导出包 manifest 中的稳定 id。 */
  packageId: string
  /** null = 不限次数。 */
  maxLaunches?: number | null
  /** ISO UTC；null = 不限期。 */
  expiresAt?: string | null
  mode?: PackageLicenseMode
  /** 默认 300（strict）；lease 模式按需放宽。 */
  leaseSeconds?: number
  /** strict 固定为 1；lease 模式为一次预扣次数。 */
  leaseLaunches?: number
  bindMode?: PackageLicenseBindMode
  note?: string | null
}

export interface PackageLicenseSummary {
  id: string
  packageId: string
  browserId: string | null
  status: PackageLicenseStatus
  mode: PackageLicenseMode
  maxLaunches: number | null
  launchCount: number
  remainingLaunches: number | null
  expiresAt: string | null
  leaseSeconds: number
  leaseLaunches: number
  bindMode: PackageLicenseBindMode
  note: string | null
  createdAt: string
  updatedAt: string
  revokedAt: string | null
  activationCount: number
  lastLaunchAt: string | null
}

export interface PackageLicenseCreateResponse {
  license: PackageLicenseSummary
  /** 只返回一次；服务端只保存 HMAC-SHA256 摘要。 */
  licenseKey: string
  /**
   * 只返回一次；导出端用它加密载荷后立即丢弃。
   * 服务端只保存 KEK 包装后的副本。
   */
  dek: string
}

export interface PackageActivateInput {
  licenseKey: string
  packageId: string
  /** 客户端随机挑战；服务端原样写进签名令牌，防重放。 */
  nonce: string
  /** 机器指纹哈希；不上传原始 MachineGuid / SMBIOS。 */
  machineHash: string
  /**
   * 同一台机器按旧算法算出的指纹哈希（Windows 曾因注册表路径未转义而回退到 SMBIOS）。
   * 许可绑定值命中其中之一时，服务端把绑定改写为 machineHash，免去 Admin 重置。最多 4 个。
   */
  legacyMachineHashes?: string[] | null
  machineLabel?: string | null
  appVersion?: string | null
  /**
   * 缺省 `launch`。`recover` 表示只取回 DEK 用于崩溃恢复，
   * 不计数、不产生启动记录；服务端返回的令牌带 `purpose: 'recover'`，不能用来启动浏览器。
   */
  purpose?: PackageActivatePurpose
}

export interface PackageLaunchTokenClaims {
  v: typeof PACKAGE_LICENSE_FORMAT
  /** 本次授权的唯一 id，用于审计与重放定位。 */
  jti: string
  licenseId: string
  packageId: string
  nonce: string
  activationId: string
  machineHash: string
  /** 本次预扣次数：strict = 1；lease = N；`recover` 用途恒为 0。 */
  launchesGranted: number
  launchCountAfter: number
  maxLaunches: number | null
  licenseExpiresAt: string | null
  /** 本次授权的有效期；strict 下只用于启动窗口，不代表会话时长。 */
  leaseExpiresAt: string
  serverTime: string
  /**
   * `recover` = 恢复专用令牌，只用于回写崩溃残留的明文，不能启动浏览器。
   * 缺省（旧服务端 / 正常启动）= `launch`。由签名保护，客户端据此拒绝用它启动。
   */
  purpose?: PackageActivatePurpose
}

export interface PackageLaunchToken {
  claims: PackageLaunchTokenClaims
  /** base64(ECDSA P-256 SHA-256 over canonicalJson(claims))。 */
  signature: string
}

export interface PackageActivateResponse {
  launch: PackageLaunchToken
  /** base64(AES-256-GCM(DEK))；密钥由 licenseKey + machineHash 派生。 */
  wrappedDek: string
  dekNonce: string
  serverTime: string
}

/** `changed=false` 表示许可已激活 / 绑定 / 非本人签发 / 已非 active，未改动。 */
export interface PackageLicenseAbandonResponse {
  ok: true
  changed: boolean
}

export interface PackageLicenseRevokeInput {
  reason?: string | null
}

export interface PackageLicenseResetMachineInput {
  /** 指定要重置的激活行；与 machineHash 二选一。 */
  activationId?: string | null
  machineHash?: string | null
}

/** Admin 列表/详情附加字段；不改变汇总结构。 */
export interface PackageLicenseActivationSummary {
  id: string
  licenseId: string
  machineHash: string
  machineLabel: string | null
  status: 'active' | 'revoked'
  firstSeenAt: string
  lastSeenAt: string
}

export interface PackageLicenseLaunchSummary {
  id: string
  licenseId: string
  activationId: string
  launchesGranted: number
  launchCountAfter: number
  issuedAt: string
  expiresAt: string
  ip: string | null
  userAgent: string | null
}