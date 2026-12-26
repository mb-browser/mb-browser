const STORAGE_KEY = 'mb-browser-admin-client-id'

/** Admin Web 的稳定客户端 id：同一浏览器多标签共享，不跨设备。 */
export function getAdminClientId(): string {
  if (typeof localStorage === 'undefined')
    return 'admin-web'

  const existing = localStorage.getItem(STORAGE_KEY)
  if (existing)
    return existing

  const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `admin-${Date.now()}-${Math.random().toString(16).slice(2)}`
  localStorage.setItem(STORAGE_KEY, id)
  return id
}
