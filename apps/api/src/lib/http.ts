import type { Context, Env } from 'hono'
import type { ApiErrorCode } from '@mb-browser/shared'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/**
 * 统一 API 错误响应：code 受 ApiErrorCode 约束，拼写或删码在编译期失败。
 * 未捕获异常仍由 apiErrorHandler 统一转成 500 internal_error。
 */
export function apiError<E extends Env>(
  c: Context<E>,
  status: ContentfulStatusCode,
  code: ApiErrorCode,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json({ error: message, code, ...extra }, status)
}

/**
 * 读取 JSON 对象请求体；畸形 JSON、null、数组统一返回 null，
 * 由调用方映射为 400 invalid_body。
 */
/** 只依赖 req.json 的最小结构，避免调用方被迫显式传入 Hono Env 泛型。 */
interface JsonRequestReader {
  req: { json: () => Promise<unknown> }
}

export async function parseJsonObject<T extends object>(
  c: JsonRequestReader,
): Promise<T | null> {
  try {
    const body: unknown = await c.req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return null
    return body as T
  }
  catch {
    return null
  }
}