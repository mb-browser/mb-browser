import { peerIp } from './env.js'

export const LOGIN_WINDOW_MS = 60_000
export const LOGIN_MAX_ATTEMPTS = 5
/** 同一用户名每窗口超过该次数只告警（不再拒绝）。 */
export const LOGIN_USER_ALERT_ATTEMPTS = 20
export const LOGIN_FAIL_LOCK_THRESHOLD = 10
export const LOGIN_LOCK_MS = 15 * 60_000
/** (用户名, IP) 失败计数的时间窗；窗口内未达阈值则到期后从头计数。 */
export const LOGIN_FAIL_WINDOW_MS = 15 * 60_000
/**
 * 账号级计数不再拒绝登录。同一用户名在窗口内跨 IP 失败达到阈值即进入「受攻击」状态：
 * 发一次告警，并在该状态持续期间把此账号的 (用户名, IP) 锁定阈值收紧。
 * 不做账号级拒绝的原因：默认管理员用户名固定，账号级拒绝等于公开的拒绝服务入口。
 */
export const ACCOUNT_ATTACK_THRESHOLD = 20
export const ACCOUNT_ATTACK_WINDOW_MS = 30 * 60_000
export const ACCOUNT_ATTACK_MS = 30 * 60_000
export const LOGIN_FAIL_LOCK_THRESHOLD_UNDER_ATTACK = 3
/** 超过该长度的用户名不可能存在，直接拒绝，避免限流表被超长键撑大。 */
export const LOGIN_USERNAME_MAX_LENGTH = 128

/** 账号级计数在 login_lockouts 里的键；`*` 不是合法 IP，不会与 `(用户名|IP)` 键冲突。 */
export function accountLockoutKey(usernameKey: string): string {
  return `${usernameKey}|*`
}
/** 改密接口按用户的失败计数键。登录键是 `<用户名>|<IP>`，`#` 开头的后缀不是地址，不会相撞。 */
export function changePasswordLockoutKey(userId: string): string {
  return `${userId}|#change-password`
}
/** 分享 / 转交按调用方限制用户名查询次数，压住用这两个接口枚举用户名的速度。 */
export const SHARE_LOOKUP_WINDOW_MS = 60_000
export const SHARE_LOOKUP_MAX_ATTEMPTS = 30
export const REFRESH_WINDOW_MS = 60_000
export const REFRESH_MAX_ATTEMPTS = 30
/** ADR-023：OAuth start / callback / exchange / link 各自按 IP 的令牌桶。 */
export const OAUTH_WINDOW_MS = 60_000
export const OAUTH_MAX_ATTEMPTS = 20
export const FAIL_DELAY_MS = 400

export type RateLimitDecision
  = { allowed: true }
  | { allowed: false, retryAfterSeconds: number, code: 'rate_limited' | 'locked' }

export interface LoginCounterState {
  failCount: number
  lockedUntil: number | null
  /** 正是这一次把计数推到阈值并写下 locked_until（每轮计数只会有一个请求看到 true）。 */
  reachedThresholdNow: boolean
}

/**
 * 登录计数加一，单条 UPSERT 完成「窗口/锁过期则重置、加一、达阈值则锁定」，
 * 并发请求不会互相覆盖。调用方必须用返回值判定，不能用此前读到的状态。
 * 锁定期内继续累加但不延长 locked_until，否则被锁的一方每次重试都会给自己续锁。
 */
export async function bumpLoginCounter(
  db: D1Database,
  key: string,
  nowMs: number,
  opts: { threshold: number, lockMs: number, windowMs: number },
): Promise<LoginCounterState> {
  // DO UPDATE 里引用原行的列要带表名：PostgreSQL 否则与 excluded 的同名列歧义（SQLite 两种写法都接受）
  const reset = `((login_lockouts.locked_until IS NOT NULL AND login_lockouts.locked_until <= ?2)
      OR (login_lockouts.locked_until IS NULL AND ?2 - COALESCE(login_lockouts.window_started_at, 0) >= ?5))`
  const row = await db
    .prepare(
      `INSERT INTO login_lockouts (username, fail_count, locked_until, window_started_at)
       VALUES (?1, 1, CASE WHEN ?3 <= 1 THEN ?2 + ?4 END, ?2)
       ON CONFLICT(username) DO UPDATE SET
         fail_count = CASE WHEN ${reset} THEN 1 ELSE login_lockouts.fail_count + 1 END,
         locked_until = CASE
           WHEN ${reset} THEN (CASE WHEN ?3 <= 1 THEN ?2 + ?4 END)
           WHEN login_lockouts.locked_until IS NOT NULL THEN login_lockouts.locked_until
           WHEN login_lockouts.fail_count + 1 >= ?3 THEN ?2 + ?4
         END,
         window_started_at = CASE WHEN ${reset} THEN ?2 ELSE login_lockouts.window_started_at END
       RETURNING fail_count AS failCount, locked_until AS lockedUntil`,
    )
    .bind(key, nowMs, opts.threshold, opts.lockMs, opts.windowMs)
    .first<{ failCount: number, lockedUntil: number | null }>()
  if (!row)
    throw new Error('login counter upsert returned no row')
  return {
    failCount: row.failCount,
    lockedUntil: row.lockedUntil,
    reachedThresholdNow: row.failCount === opts.threshold && row.lockedUntil === nowMs + opts.lockMs,
  }
}

/**
 * 单条 UPSERT 计数并在同一条语句里处理窗口过期；是否放行只看 RETURNING 的计数。
 * 超限后计数封顶在 limit + 1，被拒的请求不会让数值无限增长。
 */
export async function consumeD1Bucket(
  db: D1Database,
  bucketKey: string,
  nowMs: number,
  windowMs: number,
  limit: number,
): Promise<RateLimitDecision> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, window_started_at, count)
       VALUES (?1, ?2, 1)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE
           WHEN ?2 - rate_limit_buckets.window_started_at >= ?3 THEN 1
           WHEN rate_limit_buckets.count + 1 > ?4 + 1 THEN ?4 + 1
           ELSE rate_limit_buckets.count + 1
         END,
         window_started_at = CASE WHEN ?2 - rate_limit_buckets.window_started_at >= ?3 THEN ?2 ELSE rate_limit_buckets.window_started_at END
       RETURNING window_started_at AS windowStartedAt, count`,
    )
    .bind(bucketKey, nowMs, windowMs, limit)
    .first<{ windowStartedAt: number, count: number }>()
  if (!row)
    throw new Error('rate limit upsert returned no row')

  if (row.count <= limit)
    return { allowed: true }
  const retryAfterSeconds = Math.max(1, Math.ceil((row.windowStartedAt + windowMs - nowMs) / 1000))
  return { allowed: false, retryAfterSeconds, code: 'rate_limited' }
}

/** 长度不同也走完整个循环，比较耗时不随首个不同字节的位置变化。 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++)
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  return diff === 0
}

/**
 * ADR-025：请求方 IP。对端地址由运行入口注入（`CLIENT_IP`：Worker 取 CF-Connecting-IP，
 * Node 取 socket 地址或按 MB_TRUST_PROXY 取 X-Forwarded-For），业务代码不读任何平台专属头。
 * Admin 与 API 同源（Worker 静态资源 / 服务端 `/admin/`），没有中间转发层要采信。
 */
export function resolveClientIp(options: { peerIp?: string | null } = {}): string {
  return options.peerIp?.trim() || 'local'
}

/** 路由里取请求方 IP 的便捷写法。 */
export function requestClientIp(c: { env: Env }): string {
  return resolveClientIp({ peerIp: peerIp(c.env) })
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4 || !parts.every(part => /^\d{1,3}$/.test(part)))
    return null
  const octets = parts.map(Number)
  return octets.every(octet => octet <= 255) ? octets : null
}

/** 展开成 8 组 16 位数；不是合法 IPv6 返回 null。 */
function parseIpv6Groups(value: string): number[] | null {
  let text = value
  // 末尾内嵌的点分 IPv4（::ffff:1.2.3.4）换成两组十六进制
  const lastColon = text.lastIndexOf(':')
  if (text.includes('.')) {
    const octets = parseIpv4(text.slice(lastColon + 1))
    if (!octets)
      return null
    text = `${text.slice(0, lastColon + 1)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2)
    return null
  const toGroups = (part: string): number[] | null => {
    if (part === '')
      return []
    const groups = part.split(':')
    if (!groups.every(group => /^[0-9a-f]{1,4}$/i.test(group)))
      return null
    return groups.map(group => Number.parseInt(group, 16))
  }
  const head = toGroups(halves[0]!)
  const tail = halves.length === 2 ? toGroups(halves[1]!) : []
  if (!head || !tail)
    return null
  if (halves.length === 1)
    return head.length === 8 ? head : null
  const missing = 8 - head.length - tail.length
  if (missing < 1)
    return null
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail]
}

/**
 * 限流键用的客户端地址。一个 IPv6 用户通常拿到整段 /64，逐个地址计数等于不限流，
 * 所以 IPv6 归一到 /64；IPv4 与无法识别的值原样返回（宁可不合并，也不把不相干的来源并进同一个键）。
 * 只用于限流键，日志与审计仍记完整地址。
 */
export function rateLimitIpKey(ip: string): string {
  if (!ip.includes(':'))
    return ip
  const bare = ip.replace(/^\[|\]$/g, '').split('%')[0]!
  const groups = parseIpv6Groups(bare)
  if (!groups)
    return ip
  // IPv4 映射地址（::ffff:a.b.c.d）按 IPv4 计，否则所有 IPv4 客户端会落进同一个 /64
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xFFFF)
    return `${groups[6]! >> 8}.${groups[6]! & 0xFF}.${groups[7]! >> 8}.${groups[7]! & 0xFF}`
  return `${groups.slice(0, 4).map(group => group.toString(16)).join(':')}::/64`
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
