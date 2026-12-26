export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogError {
  name: string
  message: string
  code?: string
  status?: number
  stack?: string
  cause?: LogError
}

export interface LogContext {
  browserId?: string
  instanceId?: string
  traceId?: string
  phase?: string
  userId?: string
  usernameHash?: string
  channel?: string
  route?: string
  method?: string
  status?: number
  durationMs?: number
  origin?: string
  appVersion?: string
  platform?: string
  arch?: string
  machineId?: string
  [key: string]: unknown
}

export interface LogRecord {
  /** v1 旧记录没有该字段 */
  v?: 2
  ts: string
  level: LogLevel
  name: string
  /** 新代码必填；v1 旧记录可能缺失 */
  event?: string
  msg: string
  traceId?: string
  ctx: LogContext
  err?: LogError
  durationMs?: number
}

export type LogSink = (record: LogRecord) => void

export interface LoggerOptions {
  name: string
  minLevel?: LogLevel
  /** 单 sink；与 sinks 并存时先调用 */
  sink?: LogSink
  /** 多 sink；若设置则按顺序在可选 sink 之后调用 */
  sinks?: LogSink[]
  /** 脱敏用：把本机路径（如用户主目录）替换为 ~ */
  redactPaths?: string[]
}

export interface Logger {
  child(ctx: LogContext): Logger
  debug(event: string, msg: string, ctx?: LogContext): void
  info(event: string, msg: string, ctx?: LogContext): void
  warn(event: string, msg: string, ctx?: LogContext): void
  error(event: string, msg: string, ctx?: LogContext & { err?: unknown }): void
}

/** renderer → main 的窄日志负载 */
export interface RendererLogPayload {
  level: LogLevel
  event: string
  msg: string
  ctx?: LogContext
}

export const DEFAULT_LOG_PERSIST_LEVELS: LogLevel[] = ['warn', 'error']

export const LOG_MSG_MAX_CHARS = 2_000
export const LOG_STACK_MAX_CHARS = 8_000
export const LOG_CTX_MAX_DEPTH = 4
export const LOG_CTX_MAX_KEYS = 50
export const LOG_CTX_MAX_STRING_CHARS = 2_000
export const LOG_EVENT_MAX_CHARS = 120

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
}

const LEVELS = new Set<string>(Object.keys(LEVEL_RANK))

const REDACTED = '[redacted]'
const REDACT_KEY_RE = /authorization|token|password|secret|cookie|storage.?state|api.?key|private.?key|client.?secret|license.?key/i
/**
 * 只按**完整键名**脱敏的短词（子串匹配会误伤 `linked`、`deku` 等普通键）。
 * 比较前去掉 `_` / `-` 并转小写。
 */
const REDACT_EXACT_KEYS = new Set(['uuid', 'link', 'proxyconfig', 'privatekey', 'licensekey', 'dek', 'wrappeddek', 'kek', 'pepper'])
/** 口令里未转义的 `/ ? #` 之后最多向后找这么远的 `@`（保证整体线性）。 */
const USERINFO_LOOKAHEAD_CHARS = 512
/**
 * 脱敏前的预截断窗口 = 输出上限 × 2 + 该余量。
 * 脱敏会改变长度（路径 → `~`），留余量是为了截断后的输出仍尽量填满上限。
 */
const REDACT_WINDOW_SLACK_CHARS = 1_024

function isSensitiveKey(key: string): boolean {
  return REDACT_KEY_RE.test(key) || REDACT_EXACT_KEYS.has(key.replace(/[-_]/g, '').toLowerCase())
}
const BEARER_RE = /(Bearer\s+)[\w.~+/=-]+/gi
const SECRET_PARAM_RE = /\b(access_token|refresh_token|token|password|secret|api_key)=([^\s&]+)/gi

function processEnvLogLevel(): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  return proc?.env?.LOG_LEVEL
}

export function parseLogLevel(raw: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  const value = raw?.trim().toLowerCase()
  if (value && LEVELS.has(value))
    return value as LogLevel
  return fallback
}

/** 解析 `log_persist_levels` / `LOG_PERSIST_LEVELS`；逗号分隔，非法项忽略，全非法回落 fallback。 */
export function parseLogLevels(raw: string | undefined | null, fallback: LogLevel[] = DEFAULT_LOG_PERSIST_LEVELS): LogLevel[] {
  if (!raw)
    return [...fallback]
  const levels = raw.split(',')
    .map(token => token.trim().toLowerCase())
    .filter((token): token is LogLevel => LEVELS.has(token))
  return levels.length > 0 ? [...new Set(levels)] : [...fallback]
}

export function shouldPersistLevel(
  level: LogLevel,
  persistLevels: readonly LogLevel[] = DEFAULT_LOG_PERSIST_LEVELS,
): boolean {
  // debug 永不落 D1；error 始终落库，错误率告警与事后排障都依赖它。
  if (level === 'debug')
    return false
  if (level === 'error')
    return true
  return persistLevels.includes(level)
}

const CODE_SLASH = 47
const CODE_QUESTION = 63
const CODE_HASH = 35
const CODE_AT = 64
const CODE_COLON = 58

function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 0xA0 || code === 0x2028 || code === 0x2029 || code === 0xFEFF
}

function isSchemeCharCode(code: number): boolean {
  // [a-z0-9+.-]，大小写不敏感
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
    || code === 43 || code === 45 || code === 46
}

/** `host` / `host:port` / `[v6]:port`：`://` 之后、第一个 `/ ? #` 之前像主机而不是 `user:pass` 的前半段。 */
function looksLikeHostPort(value: string, start: number, end: number): boolean {
  if (value.charCodeAt(start) === 91) // '['：IPv6 字面量
    return true
  const colon = value.lastIndexOf(':', end - 1)
  if (colon < start)
    return true
  for (let i = colon + 1; i < end; i++) {
    const code = value.charCodeAt(i)
    if (code < 48 || code > 57)
      return false
  }
  return true
}

/**
 * 去掉 `scheme://user:pass@host` 的 userinfo（代理 URL、vless 链接里的 uuid）。
 *
 * 原先的正则 `\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@` 在没有 `://` 的长串上会从每个词边界
 * 重新贪婪匹配 scheme，二次方回溯。改为先定位 `://` 再向后找 `@` 的单趟扫描：
 * - authority（到第一个 `/ ? #` 或空白为止）里有 `@` → 脱敏到其中**最后一个** `@`（口令含 `@`）。
 * - authority 里没有 `@`，但它形如 `user:非端口`（口令含未转义的 `/ ? #`）→ 在有限窗口内向后找到
 *   空白前的最后一个 `@` 并脱敏到那里；宁可多遮一段路径，也不留半截口令。
 * - 输入已被截断且 authority 一直延伸到末尾 → 无法判断后面是否还有 `@`，整段遮掉。
 * 仍不覆盖的情况（与合法 URL 无法区分）：userinfo 里既没有 `:`、又含未转义的 `/ ? #`；
 * `:` 后在第一个 `/ ? #` 之前全是数字；口令同时含 `@` 与其后的 `/ ? #`（只遮到 authority 内最后一个 `@`）。
 */
function redactUrlUserinfo(value: string, inputTruncated: boolean): string {
  let out = ''
  let copied = 0
  let from = 0
  for (;;) {
    const sep = value.indexOf('://', from)
    if (sep < 0)
      break
    const start = sep + 3
    from = start
    if (sep === 0 || !isSchemeCharCode(value.charCodeAt(sep - 1)))
      continue

    let end = start
    let lastAt = -1
    let stop = 0
    for (; end < value.length; end++) {
      const code = value.charCodeAt(end)
      if (code === CODE_SLASH || code === CODE_QUESTION || code === CODE_HASH || isWhitespaceCode(code)) {
        stop = code
        break
      }
      if (code === CODE_AT)
        lastAt = end
    }
    // authority 内不含 `/`，其中不会再出现 `://`，下一轮从它的末尾继续即可保持线性
    from = end

    let redactTo = -1
    if (lastAt > start) {
      redactTo = lastAt
    }
    else if (lastAt < 0 && end === value.length && inputTruncated && end > start) {
      out += `${value.slice(copied, start)}${REDACTED}`
      copied = end
      continue
    }
    else if (lastAt < 0 && end > start && stop !== 0 && !isWhitespaceCode(stop) && !looksLikeHostPort(value, start, end)) {
      const limit = Math.min(value.length, end + USERINFO_LOOKAHEAD_CHARS)
      let at = -1
      let i = end
      for (; i < limit; i++) {
        const code = value.charCodeAt(i)
        if (isWhitespaceCode(code))
          break
        if (code === CODE_AT)
          at = i
      }
      if (at >= 0)
        redactTo = at
      else if (i === value.length && inputTruncated)
        redactTo = value.length
    }
    if (redactTo < 0)
      continue
    out += `${value.slice(copied, start)}${REDACTED}`
    copied = redactTo
    from = Math.max(from, redactTo)
  }
  return copied === 0 ? value : out + value.slice(copied)
}

function redactText(value: string, redactPaths: readonly string[], inputTruncated: boolean): string {
  let out = value
  for (const path of redactPaths) {
    if (path)
      out = out.split(path).join('~')
  }
  out = out.replace(BEARER_RE, `$1${REDACTED}`)
  out = out.replace(SECRET_PARAM_RE, `$1=${REDACTED}`)
  return redactUrlUserinfo(out, inputTruncated)
}

/** 去掉已知的凭证模式与本机路径；不追求过度正则，避免破坏正常堆栈。 */
export function redactLogText(value: string, redactPaths: readonly string[] = []): string {
  return redactText(value, redactPaths, false)
}

/**
 * 先截断再脱敏，脱敏成本只与输出上限有关，而不是与调用方传入的任意长度有关。
 * 截断可能把一个凭据从中间切开，所以把「输入已截断」告诉脱敏，由它保守处理末尾。
 */
function redactAndTruncate(value: string, max: number, redactPaths: readonly string[]): string {
  const window = max * 2 + REDACT_WINDOW_SLACK_CHARS
  const cut = value.length > window
  const redacted = redactText(cut ? value.slice(0, window) : value, redactPaths, cut)
  if (redacted.length > max)
    return `${redacted.slice(0, max)}…`
  return cut ? `${redacted}…` : redacted
}

function sanitizeValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  redactPaths: readonly string[],
): unknown {
  if (typeof value === 'string')
    return redactAndTruncate(value, LOG_CTX_MAX_STRING_CHARS, redactPaths)
  if (value == null || typeof value === 'number' || typeof value === 'boolean')
    return value
  if (typeof value === 'bigint')
    return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol')
    return `[${typeof value}]`
  if (typeof value !== 'object')
    return String(value)

  if (value instanceof Date)
    return value.toISOString()

  if (seen.has(value))
    return '[circular]'
  if (depth >= LOG_CTX_MAX_DEPTH)
    return '[object]'

  seen.add(value)

  if (Array.isArray(value)) {
    return value
      .slice(0, LOG_CTX_MAX_KEYS)
      .map(item => sanitizeValue(item, depth + 1, seen, redactPaths))
  }

  if (value instanceof Error)
    return serializeError(value, 0, new WeakSet(), redactPaths)

  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value).slice(0, LOG_CTX_MAX_KEYS)) {
    result[key] = isSensitiveKey(key)
      ? REDACTED
      : sanitizeValue(item, depth + 1, seen, redactPaths)
  }
  return result
}

export function sanitizeLogContext(
  ctx: LogContext,
  redactPaths: readonly string[] = [],
): LogContext {
  const result: LogContext = {}
  for (const [key, value] of Object.entries(ctx)) {
    if (value === undefined)
      continue
    result[key] = isSensitiveKey(key)
      ? REDACTED
      : sanitizeValue(value, 0, new WeakSet(), redactPaths)
  }
  return result
}

/**
 * 把任意错误转成可落盘/落库的结构；shared 不能依赖 core，
 * 因此 code/status 按属性鸭子类型读取（ApiHttpError 等无需 import）。
 */
export function serializeError(
  err: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  redactPaths: readonly string[] = [],
): LogError | undefined {
  if (err == null)
    return undefined
  if (typeof err !== 'object')
    return { name: 'Error', message: redactAndTruncate(String(err), LOG_MSG_MAX_CHARS, redactPaths) }

  if (seen.has(err))
    return { name: 'Error', message: '[circular]' }
  seen.add(err)

  const source = err as {
    name?: unknown
    message?: unknown
    stack?: unknown
    code?: unknown
    status?: unknown
    cause?: unknown
  }
  const name = typeof source.name === 'string' && source.name ? source.name : 'Error'
  const message = redactAndTruncate(
    typeof source.message === 'string' ? source.message : String(err),
    LOG_MSG_MAX_CHARS,
    redactPaths,
  )
  const stack = typeof source.stack === 'string'
    ? redactAndTruncate(source.stack, LOG_STACK_MAX_CHARS, redactPaths)
    : undefined
  const code = typeof source.code === 'string' ? source.code : undefined
  const status = typeof source.status === 'number' ? source.status : undefined
  const cause = depth < 3 && source.cause != null
    ? serializeError(source.cause, depth + 1, seen, redactPaths)
    : undefined

  return {
    name,
    message,
    ...(code ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(stack ? { stack } : {}),
    ...(cause ? { cause } : {}),
  }
}

/** 默认控制台 sink（JSON 行） */
export function defaultLogSink(record: LogRecord): void {
  let line: string
  try {
    line = JSON.stringify(record)
  }
  catch {
    line = `${record.ts} [${record.level.toUpperCase()}] ${record.name}: ${record.msg}`
  }
  if (record.level === 'error')
    console.error(line)
  else if (record.level === 'warn')
    console.warn(line)
  else
    console.log(line)
}

function escapeLogLine(value: string): string {
  return value.replace(/\r?\n/g, '\\n')
}

/** 将结构化记录格式化为 support pack 可读行：iso [LEVEL] name event trace msg {ctx} err */
export function formatLogLine(record: LogRecord): string {
  const meta: string[] = []
  if (record.event)
    meta.push(`event=${record.event}`)
  if (record.traceId)
    meta.push(`trace=${record.traceId}`)

  const ctxKeys = Object.keys(record.ctx)
  const ctx = ctxKeys.length > 0 ? ` ${JSON.stringify(record.ctx)}` : ''
  const err = record.err ? ` err=${JSON.stringify(record.err)}` : ''
  const head = `${record.ts} [${record.level.toUpperCase()}] ${record.name}${meta.length > 0 ? ` ${meta.join(' ')}` : ''}:`
  return `${head} ${escapeLogLine(record.msg)}${ctx}${err}`
}

export function tryParseLogRecord(raw: string): LogRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LogRecord>
    if (
      typeof parsed.ts === 'string'
      && typeof parsed.level === 'string'
      && LEVELS.has(parsed.level)
      && typeof parsed.name === 'string'
      && typeof parsed.msg === 'string'
      && parsed.ctx != null
      && typeof parsed.ctx === 'object'
      && !Array.isArray(parsed.ctx)
    ) {
      return parsed as LogRecord
    }
  }
  catch {
    // 非 JSON 行
  }
  return null
}

export function createLogger(options: LoggerOptions, baseCtx: LogContext = {}): Logger {
  const minLevel = options.minLevel ?? parseLogLevel(processEnvLogLevel())
  const redactPaths = options.redactPaths ?? []

  const emit = (level: LogLevel, event: string, msg: string, ctx?: LogContext) => {
    if (LEVEL_RANK[level] < LEVEL_RANK[minLevel])
      return

    const sinks: LogSink[] = []
    if (options.sink)
      sinks.push(options.sink)
    if (options.sinks)
      sinks.push(...options.sinks)
    if (sinks.length === 0)
      sinks.push(defaultLogSink)

    const merged: LogContext = { ...baseCtx, ...ctx }
    const traceId = typeof merged.traceId === 'string' && merged.traceId ? merged.traceId : undefined
    const durationMs = typeof merged.durationMs === 'number' && Number.isFinite(merged.durationMs)
      ? merged.durationMs
      : undefined
    const err = 'err' in merged ? merged.err : undefined

    const rest: LogContext = { ...merged }
    delete rest.traceId
    delete rest.durationMs
    delete rest.err

    const record: LogRecord = {
      v: 2,
      ts: new Date().toISOString(),
      level,
      name: options.name,
      event: redactAndTruncate(String(event ?? 'log'), LOG_EVENT_MAX_CHARS, redactPaths),
      msg: redactAndTruncate(msg, LOG_MSG_MAX_CHARS, redactPaths),
      ctx: sanitizeLogContext(rest, redactPaths),
      ...(traceId ? { traceId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    }

    const serialized = serializeError(err, 0, new WeakSet(), redactPaths)
    if (serialized)
      record.err = serialized

    for (const sink of sinks) {
      try {
        sink(record)
      }
      catch (sinkErr) {
        // sink 失败不能拖垮业务，也不能递归调用 logger
        try {
          console.error('[logger] sink failed', sinkErr)
        }
        catch {
          // 忽略 stderr 也不可用的极端情况
        }
      }
    }
  }

  return {
    child(ctx: LogContext): Logger {
      return createLogger(options, { ...baseCtx, ...ctx })
    },
    debug: (event, msg, ctx) => emit('debug', event, msg, ctx),
    info: (event, msg, ctx) => emit('info', event, msg, ctx),
    warn: (event, msg, ctx) => emit('warn', event, msg, ctx),
    error: (event, msg, ctx) => emit('error', event, msg, ctx),
  }
}
