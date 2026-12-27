import { API_PROTOCOL_HEADER, MIN_CLIENT_PROTOCOL_VERSION } from '@mb-browser/shared'
import type { Context } from 'hono'

/** 返回给过旧客户端的提示：0.2.x 不认识错误码，会直接显示这句话。 */
export const CLIENT_UPGRADE_MESSAGE = 'This MB Browser server requires a newer client. Please upgrade MB Browser Desktop to 0.3.0 or later.'

/** 请求头里的协议版本；缺失或非法时为 1（0.2.x 不发送该头）。 */
export function requestProtocolVersion(c: Context): number {
  const raw = c.req.header(API_PROTOCOL_HEADER)?.trim()
  if (!raw || !/^\d{1,4}$/.test(raw))
    return 1
  return Number(raw)
}

/**
 * `client` audience 是否需要先升级客户端。
 * `admin` audience 不检查：Admin 与服务端同一份产物发布，版本必然一致。
 */
export function clientUpgradeRequired(c: Context, audience: 'admin' | 'client'): boolean {
  return audience === 'client' && requestProtocolVersion(c) < MIN_CLIENT_PROTOCOL_VERSION
}
