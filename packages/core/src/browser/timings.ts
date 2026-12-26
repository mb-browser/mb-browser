/**
 * 浏览器生命周期/同步的可注入时间参数。
 * 生产用默认值；单测与 E2E fake launcher 传入极短值，
 * 避免每个用例为 SessionFlush/terminate 等待 20s。
 */
export interface BrowserTimings {
  heartbeatIntervalMs: number
  takeoverPollIntervalMs: number
  /** Stop 时等待浏览器进程自行退出的上限。 */
  stopProcessWaitMs: number
  /** 关窗后等待 Session 刷盘/进程退出的上限。 */
  windowCloseFlushMaxMs: number
  /** 首次 flush 超时且进程仍存活时，再给 Chromium 一段宽限；仍无变化才 terminate。 */
  windowCloseFlushExtendedMs: number
  windowCloseFlushPollMs: number
  windowCloseTerminateGracefulMs: number
  terminateGracefulMs: number
  contextCloseWaitMs: number
  /** 进程退出后再等 Session 落盘的固定延迟。 */
  postExitDelayMs: number
  storageSyncIntervalMs: number
  storageSyncInitialDelayMs: number
}

export const DEFAULT_BROWSER_TIMINGS: BrowserTimings = {
  heartbeatIntervalMs: 30_000,
  takeoverPollIntervalMs: 10_000,
  stopProcessWaitMs: 12_000,
  windowCloseFlushMaxMs: 4_000,
  windowCloseFlushExtendedMs: 8_000,
  windowCloseFlushPollMs: 200,
  windowCloseTerminateGracefulMs: 3_000,
  terminateGracefulMs: 15_000,
  contextCloseWaitMs: 5_000,
  postExitDelayMs: 800,
  storageSyncIntervalMs: 2 * 60 * 1000,
  storageSyncInitialDelayMs: 15_000,
}

export function resolveBrowserTimings(overrides?: Partial<BrowserTimings>): BrowserTimings {
  return { ...DEFAULT_BROWSER_TIMINGS, ...overrides }
}
