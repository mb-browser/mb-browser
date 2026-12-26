import { LOG_EVENTS } from '@mb-browser/shared'
import { ApiHttpError, type ApiClient } from '../api/client.js'
import { coreChild } from '../diagnostics/logger.js'

/** 持锁期间锁被接管 / 强制释放（续期返回 lock_lost）。code 经 IPC 透传。 */
export class SyncLockLostError extends Error {
  readonly code = 'lock_lost'

  constructor(browserId: string) {
    super(`Sync lock for ${browserId} was lost`)
    this.name = 'SyncLockLostError'
  }
}

export interface SyncLockKeeperOptions {
  api: ApiClient
  browserId: string
  instanceId: string
  ttlSeconds?: number
  /** 续期间隔；默认 30s（TTL 600s，stale 判定 90s）。 */
  intervalMs?: number
  /** 确认锁已丢失（恢复失败或无法验证）时回调一次。 */
  onLockLost?: () => void
  /**
   * 本地影子的版本号（无影子为 null）。提供后，续期返回 lock_lost 时先尝试恢复：
   * 重新 acquire 成功且 head 仍等于该版本（期间没有别人推送）→ 继续持锁。
   * 不提供则无法验证，lock_lost 直接按丢锁处理。
   */
  getLocalVersion?: () => Promise<string | null>
}

/**
 * 持锁期间的续期器——acquire → 每 intervalMs 一次 renewOnly → release。
 * 生命周期独立于实例心跳：启动拉取、Stop 上传、强制上传、「保留云端」拉取全程都在续期，
 * 不会因为某段操作耗时过长而被判 stale 抢锁或 TTL 自然过期。
 * 续期返回 lock_lost 时先尝试恢复；确认丢锁才停止续期、`signal` abort，调用方据此中止上传 / 启动。
 */
export class SyncLockKeeper {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly controller = new AbortController()
  private held = false
  private released = false
  private renewing: Promise<void> | null = null
  /** 最近一次确认持锁（acquire / 续期成功）的时间；用于判断网络错误是否已持续超过 TTL。 */
  private lastConfirmedAt = 0

  constructor(private readonly options: SyncLockKeeperOptions) {}

  /** 锁丢失时 abort；可传给上传 / 拉取。 */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  get lost(): boolean {
    return this.controller.signal.aborted
  }

  get isHeld(): boolean {
    return this.held && !this.released && !this.lost
  }

  async acquire(): Promise<void> {
    const { api, browserId, instanceId } = this.options
    await api.acquireLock({ browserId, instanceId, ttlSeconds: this.ttl })
    this.held = true
    this.lastConfirmedAt = Date.now()
    this.startTimer()
  }

  /** 锁丢失时抛 SyncLockLostError。 */
  throwIfLost(): void {
    if (this.lost)
      throw new SyncLockLostError(this.options.browserId)
  }

  /** 立即续期一次（测试与关键步骤前使用）。 */
  renewNow(): Promise<void> {
    if (!this.renewing) {
      this.renewing = this.renew().finally(() => {
        this.renewing = null
      })
    }
    return this.renewing
  }

  /** 停止续期并释放锁（锁已丢失时只停定时器）。重复调用安全。 */
  async release(): Promise<void> {
    this.stopTimer()
    if (this.released || !this.held)
      return
    this.released = true
    if (this.lost)
      return
    const { api, browserId, instanceId } = this.options
    await api.releaseLock({ browserId, instanceId }).catch((err) => {
      coreChild({ phase: 'SyncLockKeeper', browserId, instanceId }).warn(LOG_EVENTS.syncReleaseLockFail, 'release lock failed', { err })
    })
  }

  /** 只停续期，不释放（实例被放弃、锁由服务端 TTL 回收的场景）。 */
  dispose(): void {
    this.stopTimer()
  }

  private get ttl(): number {
    return this.options.ttlSeconds ?? 600
  }

  private startTimer(): void {
    this.stopTimer()
    this.timer = setInterval(() => {
      void this.renewNow()
    }, this.options.intervalMs ?? 30_000)
    // Node：不因续期定时器阻止进程退出
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async renew(): Promise<void> {
    if (!this.held || this.released || this.lost)
      return
    const { api, browserId, instanceId } = this.options
    try {
      await api.renewLock(browserId, instanceId, this.ttl)
      this.lastConfirmedAt = Date.now()
    }
    catch (err) {
      // 请求在途时已 release（上传失败后的收尾）——此时的 lock_lost 只是我们自己删了锁行
      if (this.released)
        return
      const log = coreChild({ phase: 'SyncLockKeeper', browserId, instanceId })
      const rejected = err instanceof ApiHttpError && err.code === 'lock_lost'
      // 管理员强制释放 / 强制接管：终态，绝不尝试抢回（否则管理员的操作会被静默撤销）。
      const revoked = err instanceof ApiHttpError && err.code === 'lock_revoked'
      // 网络错误持续超过 TTL：服务端的锁已过期，状态未知，同样走「重新抢锁 + head 未变」验证
      const overdue = Date.now() - this.lastConfirmedAt > this.ttl * 1000
      if (!rejected && !revoked && !overdue) {
        // 网络抖动等：下个周期重试
        log.warn(LOG_EVENTS.browserLockRenewFail, 'lock renew failed', { err })
        return
      }
      if (revoked) {
        if (this.released)
          return
        this.stopTimer()
        this.controller.abort(new SyncLockLostError(browserId))
        log.warn(LOG_EVENTS.browserLockLost, 'lock revoked by administrator')
        this.options.onLockLost?.()
        return
      }
      const outcome = await this.tryRecover()
      if (outcome === 'recovered') {
        this.lastConfirmedAt = Date.now()
        log.info('sync.lock.recovered', 'lock expired without a takeover; re-acquired')
        return
      }
      if (outcome === 'unknown') {
        log.warn(LOG_EVENTS.browserLockRenewFail, 'lock renew failed', { err })
        return
      }
      if (this.released)
        return
      this.stopTimer()
      this.controller.abort(new SyncLockLostError(browserId))
      log.warn(LOG_EVENTS.browserLockLost, 'lock lost')
      this.options.onLockLost?.()
    }
  }

  /**
   * 锁行不在了不等于被接管——休眠 / 断网超过 TTL 后只是过期。
   * 重新 acquire 成功且 head 仍是本地基线（期间没人推送）→ recovered；
   * 被别人持有、head 已变或无法验证 → lost；连 acquire 都发不出去（网络）→ unknown，下个周期再试。
   */
  private async tryRecover(): Promise<'recovered' | 'lost' | 'unknown'> {
    const { api, browserId, instanceId, getLocalVersion } = this.options
    if (!getLocalVersion)
      return 'lost'
    try {
      await api.acquireLock({ browserId, instanceId, ttlSeconds: this.ttl })
    }
    catch (err) {
      // 409 lock_held / 403：确实不归我们了；5xx 与网络错误说明不了什么
      return err instanceof ApiHttpError && err.status < 500 ? 'lost' : 'unknown'
    }
    const giveBack = () => api.releaseLock({ browserId, instanceId }).catch(() => {})
    if (this.released) {
      // 抢锁请求在途时调用方已 release：不能留下没人续期的锁
      await giveBack()
      return 'lost'
    }
    try {
      const [head, localVersion] = await Promise.all([api.getSyncHead(browserId), getLocalVersion()])
      if ((head?.version ?? null) === localVersion)
        return 'recovered'
    }
    catch {
      // head 读不到就无法证明没人推送过：按丢锁处理（Stop 时还会再验证一次）
    }
    await giveBack()
    return 'lost'
  }
}
