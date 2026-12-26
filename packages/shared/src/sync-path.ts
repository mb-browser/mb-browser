/** 同步版本记录里单个相对路径的长度上限。 */
export const SYNC_REL_PATH_MAX_LENGTH = 1024

/**
 * 同步版本记录中的相对路径是否安全：服务端 push 校验与客户端落盘前共用。
 * 只接受 POSIX 分隔、无 `.`/`..`/空段、非绝对、无盘符、无 NUL 的相对路径。
 */
export function isSafeSyncRelPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > SYNC_REL_PATH_MAX_LENGTH)
    return false
  if (p.includes('\0') || p.includes('\\') || p.startsWith('/') || /^[A-Z]:/i.test(p))
    return false
  return p.split('/').every(seg => seg !== '' && seg !== '.' && seg !== '..')
}
