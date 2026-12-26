import { LOG_EVENTS } from '@mb-browser/shared'
import { coreChild } from '../diagnostics/logger.js'

/**
 * 临时网络故障的退避重试。
 *
 * 只处理「请求可能根本没到服务端 / 网关暂时不可用」的情况，业务错误（4xx、500）原样返回给调用方。
 * 是否允许重试由调用方决定：只有重复执行无害的请求才应传 `retry: true`。
 */

/** 第 n 次重试前的等待（毫秒）；先短后长，共 5 次、约 16s。 */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 3000, 5000, 5000]
/** 服务端 `Retry-After` 最多采纳到 10s，避免被异常响应拖住。 */
const MAX_RETRY_AFTER_MS = 10_000
const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504])

export type NetworkRetryPhase = 'retrying' | 'recovered' | 'gave_up'

export interface NetworkRetryEvent {
  phase: NetworkRetryPhase
  /** 本次是第几次重试（retrying）/ 一共重试了几次（recovered、gave_up）。 */
  attempt: number
  maxAttempts: number
  /** retrying 时：距离下次请求的等待。 */
  delayMs?: number
  /** 日志与提示用的请求标识（API 路径；预签名 URL 只给类型，不含签名）。 */
  target: string
}

interface RetryConfig {
  delaysMs: readonly number[]
  random: () => number
}

let config: RetryConfig = { delaysMs: DEFAULT_RETRY_DELAYS_MS, random: Math.random }
const listeners = new Set<(event: NetworkRetryEvent) => void>()

/** 测试或宿主调整延迟序列；传空数组即关闭重试。 */
export function configureNetworkRetry(options: { delaysMs?: readonly number[], random?: () => number }): void {
  config = {
    delaysMs: options.delaysMs ?? config.delaysMs,
    random: options.random ?? config.random,
  }
}

export function resetNetworkRetryConfig(): void {
  config = { delaysMs: DEFAULT_RETRY_DELAYS_MS, random: Math.random }
}

/** 订阅重试进度（Desktop 用来显示「网络不稳定，正在重试」）；返回取消订阅函数。 */
export function onNetworkRetry(listener: (event: NetworkRetryEvent) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function emit(event: NetworkRetryEvent): void {
  for (const listener of listeners) {
    try {
      listener(event)
    }
    catch {
      // 订阅方的异常不能影响请求本身
    }
  }
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status)
}

/** 调用方主动中止（不重试）；单次超时（TimeoutError）算临时故障，可以重试。 */
function isAbortError(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted)
    return true
  return err instanceof Error && err.name === 'AbortError'
}

/** `Retry-After`（不封顶）：秒数或 HTTP 日期；解析不了返回 0。 */
function rawRetryAfterMs(value: string | null, nowMs = Date.now()): number {
  if (!value)
    return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds))
    return Math.max(0, seconds * 1000)
  const at = Date.parse(value)
  return Number.isNaN(at) ? 0 : Math.max(0, at - nowMs)
}

/** `Retry-After` 封顶到 10s 后的等待。 */
export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number {
  return Math.min(rawRetryAfterMs(value, nowMs), MAX_RETRY_AFTER_MS)
}

/** 当前延迟序列（push 判定「是否已生效」时复用同样的节奏）。 */
export function currentRetryDelays(): readonly number[] {
  return config.delaysMs
}

function jittered(baseMs: number): number {
  // ±20%：同时断网的客户端不会在同一时刻一起重试
  return Math.round(baseMs * (0.8 + config.random() * 0.4))
}

/** 可被中止的等待（push 复查 head 等也用它，点「跳过同步」时立即结束）。 */
export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0)
    return signal?.aborted ? Promise.reject(signal.reason) : Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * init.signal 与 options.signal 合成一个调用方信号：中止判断、退避等待、重发前检查都看它，
 * 否则 init.signal 在退避期间中止时会睡满延迟、再带着已中止的信号发一次。
 */
function callerSignal(a: AbortSignal | null | undefined, b: AbortSignal | null | undefined): AbortSignal | undefined {
  if (a && b && a !== b)
    return AbortSignal.any([a, b])
  return a ?? b ?? undefined
}

function withAttemptTimeout(init: RequestInit | undefined, signal: AbortSignal | undefined, timeoutMs: number | undefined): RequestInit | undefined {
  // 调用方的 signal（Stop 的“跳过同步”等）必须传给真正的 fetch，而不只是退避等待；
  // 否则已在途的请求卡住时中止不会生效。signal 已由 callerSignal 合并了 init.signal，这里再并上单次超时
  if (!timeoutMs)
    return signal ? { ...init, signal } : init
  const timeout = AbortSignal.timeout(timeoutMs)
  return { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
}

export interface FetchWithRetryOptions {
  /** 只有重复执行无害的请求才传 true。 */
  retry: boolean
  /** 日志 / 提示用标识，不要放带签名或凭据的 URL。 */
  target: string
  /**
   * 调用方的中止信号：传给每次 fetch，退避等待与重发前也检查。与 init.signal 不同时两者合并，
   * 任一中止都算调用方主动中止（不重试）。
   */
  signal?: AbortSignal
  /** 本次请求每次决定重试时回调（在全局事件之前）。 */
  onRetry?: (attempt: number) => void
  /** 单次请求的超时；超时按临时故障重试。不要再在 init.signal 里放总超时。 */
  timeoutMs?: number
  /** 测试或自定义 transport（如导出包启动器注入的 fetch）。 */
  fetchImpl?: typeof fetch
}

/**
 * fetch 的重试包装。返回最后一次的 Response（可能仍是 5xx，由调用方按原逻辑报错）；
 * 网络错误重试耗尽后抛出最后一次的错误。
 * body 必须可重复读取（string / Blob / ArrayBuffer），不要传流。
 */
export async function fetchWithRetry(
  input: string,
  init: RequestInit | undefined,
  options: FetchWithRetryOptions,
): Promise<Response> {
  const signal = callerSignal(options.signal, init?.signal)
  const delays = options.retry ? config.delaysMs : []
  const maxAttempts = delays.length
  const log = coreChild({ phase: 'NetworkRetry' })

  const giveUp = (attempt: number) => {
    if (attempt > 0)
      emit({ phase: 'gave_up', attempt, maxAttempts, target: options.target })
  }
  const wait = async (attempt: number, delayMs: number) => {
    try {
      await sleep(delayMs, signal)
    }
    catch (err) {
      // 等待期间被中止（如 Stop 改选「跳过同步」）：结束提示，不再发出请求
      giveUp(attempt)
      throw err
    }
  }

  for (let attempt = 0; ; attempt += 1) {
    // 重发前再确认一次没有被中止：中止之后绝不能再把请求发出去（放弃后不得 push）
    if (attempt > 0 && signal?.aborted) {
      giveUp(attempt)
      throw signal.reason
    }
    let res: Response
    try {
      const doFetch = options.fetchImpl ?? fetch
      res = await doFetch(input, withAttemptTimeout(init, signal, options.timeoutMs))
    }
    catch (err) {
      if (isAbortError(err, signal) || attempt >= maxAttempts) {
        giveUp(attempt)
        throw err
      }
      const delayMs = jittered(delays[attempt]!)
      log.warn(LOG_EVENTS.apiRequestRetry, 'network error; retrying', { target: options.target, attempt: attempt + 1, delayMs, err })
      options.onRetry?.(attempt + 1)
      emit({ phase: 'retrying', attempt: attempt + 1, maxAttempts, delayMs, target: options.target })
      await wait(attempt + 1, delayMs)
      continue
    }

    const retryable = isRetryableStatus(res.status)
    const retryAfterMs = retryable ? rawRetryAfterMs(res.headers?.get('Retry-After') ?? null) : 0
    // 应用层限流要求等很久（> 10s）：这不是网络抖动，直接交给调用方
    const longThrottle = res.status === 429 && retryAfterMs > MAX_RETRY_AFTER_MS
    if (retryable && !longThrottle && attempt < maxAttempts) {
      const delayMs = Math.max(jittered(delays[attempt]!), Math.min(retryAfterMs, MAX_RETRY_AFTER_MS))
      // 丢弃这次的响应体，释放连接
      await res.body?.cancel().catch(() => {})
      log.warn(LOG_EVENTS.apiRequestRetry, 'transient status; retrying', { target: options.target, attempt: attempt + 1, delayMs, status: res.status })
      options.onRetry?.(attempt + 1)
      emit({ phase: 'retrying', attempt: attempt + 1, maxAttempts, delayMs, target: options.target })
      await wait(attempt + 1, delayMs)
      continue
    }

    if (attempt > 0) {
      emit({
        phase: isRetryableStatus(res.status) ? 'gave_up' : 'recovered',
        attempt,
        maxAttempts,
        target: options.target,
      })
    }
    return res
  }
}
