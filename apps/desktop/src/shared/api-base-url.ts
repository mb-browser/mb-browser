/**
 * API 地址在构建期决定（dev → 本地 Worker，prod → .env.production）。
 * Desktop UI 中不可由用户修改。
 */
export function resolveBuiltInApiBaseUrl(): string {
  const raw = import.meta.env.VITE_API_BASE_URL
  if (typeof raw === 'string' && raw.trim())
    return raw.trim().replace(/\/+$/, '')
  return 'http://127.0.0.1:8787'
}
