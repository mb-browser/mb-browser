export interface HealthCheckItem {
  id: string
  label: string
  ok: boolean
  /** 稳定可翻译的消息码；客户端按 id + messageCode 映射本地化文案。 */
  messageCode?: string
  messageParams?: Record<string, string | number>
  /** 英文 fallback / 技术详情。 */
  message?: string
}

export interface PublicHealthResponse {
  status: 'healthy' | 'degraded' | 'unhealthy'
  version: string
  checks: Record<string, boolean>
}

export interface SetupStatusResponse {
  ready: boolean
  version: string
  checks: HealthCheckItem[]
}
