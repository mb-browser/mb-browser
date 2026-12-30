import type { ProxyProfileKind } from './types.js'

/**
 * Desktop 配置面板「测试代理」的结果（ADR-021 修订：检测与诊断）。
 * 测的是已保存的设置：绑定的代理档案，没有档案时是 Browser 的自定义代理。
 * 阶段按顺序执行，前一阶段失败后面的都是 not_run；不经内核的代理（HTTP / 无认证 SOCKS）前两个阶段为 skipped。
 */
export const PROXY_TEST_STAGES = [
  /** 定位并校验内核可执行文件（Desktop 的 lock 校验）。 */
  'core_binary',
  /** 生成配置、起内核进程、等本地端口就绪。 */
  'core_start',
  /** 经代理访问一个探测地址：节点域名解析、握手（Reality / TLS）、隧道是否打通。 */
  'node_connect',
  /** 经代理查询出口 IP / 国家 / 时区（与启动链同一套 geo 模板与兜底 provider）。 */
  'egress_lookup',
] as const

export type ProxyTestStage = typeof PROXY_TEST_STAGES[number]

export type ProxyTestStageStatus = 'ok' | 'failed' | 'skipped' | 'not_run'

export interface ProxyTestStageResult {
  stage: ProxyTestStage
  status: ProxyTestStageStatus
  /** 实际执行过的阶段才有耗时。 */
  durationMs: number | null
}

export interface ProxyTestEgress {
  ip: string | null
  countryCode: string | null
  city: string | null
  timezone: string | null
}

interface ProxyTestResultBase {
  /** 测的是自定义代理时为 null。 */
  profileId: string | null
  profileName: string | null
  /** 自定义代理按 endpoint 报。 */
  kind: ProxyProfileKind
  stages: ProxyTestStageResult[]
  testedAt: string
}

export interface ProxyTestSuccess extends ProxyTestResultBase {
  ok: true
  egress: ProxyTestEgress
  /** 经代理完成一次探测请求的耗时（含节点握手）。 */
  latencyMs: number
}

export interface ProxyTestFailure extends ProxyTestResultBase {
  ok: false
  failedStage: ProxyTestStage
  /** 稳定错误码（LaunchErrorCode 等）；没有时为 null。 */
  code: string | null
  /** 英文技术详情（已去凭据、截断）。 */
  detail: string
  /** 内核最后几行日志；endpoint 档案或内核没有输出时为空。 */
  logTail: string[]
}

export type ProxyProfileTestResult = ProxyTestSuccess | ProxyTestFailure
