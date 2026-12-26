import { resolve, sep } from 'node:path'
import { isSafeSyncRelPath } from '@mb-browser/shared'

/** core 在发请求前就拒绝的同步操作；code 经 IPC 透传给 renderer。 */
export type SyncIntegrityCode
  /** 上次拉取中断，目录是半应用状态，不能上传 */
  = | 'sync_pull_incomplete'
  /** 云端已有数据而本机为空，拒绝把空目录推成 head */
    | 'local_profile_empty'

/**
 * 版本记录内容不可信（路径越界 / 对象 hash 不符）时抛出，中止本次拉取；
 * 带 code 时表示本地状态不允许这次上传。
 */
export class SyncIntegrityError extends Error {
  readonly code?: SyncIntegrityCode

  constructor(message: string, code?: SyncIntegrityCode) {
    super(message)
    this.name = 'SyncIntegrityError'
    this.code = code
  }
}

/** browserId / instanceId 不是单个安全路径段。 */
export class UnsafeLocalIdError extends Error {
  constructor(kind: 'browserId' | 'instanceId') {
    super(`Invalid ${kind}`)
    this.name = 'UnsafeLocalIdError'
  }
}

/** 服务端生成的是 UUID；这里只要求「字母数字开头、仅含字母数字 _ -、不超过 64 字符」，足以挡住路径分隔符、`.` / `..` 与隐藏名。 */
const SAFE_LOCAL_ID_RE = /^[A-Z0-9][\w-]{0,63}$/i

/**
 * id 来自 renderer / CLI 参数，拼本地路径之前必须校验——
 * 否则 `../../x` 可以让预检在任意位置建目录、让启动删任意目录下的 `.proxy-core`。
 */
export function assertSafeLocalId(kind: 'browserId' | 'instanceId', id: unknown): asserts id is string {
  if (typeof id !== 'string' || !SAFE_LOCAL_ID_RE.test(id))
    throw new UnsafeLocalIdError(kind)
}

/**
 * 把版本记录里的相对路径解析为 browserDir 内的绝对路径。
 * 先过共享的语法白名单，再做 resolve 后的前缀断言作为纵深防御。
 */
export function resolveInsideBrowserDir(browserDir: string, relPath: string): string {
  if (!isSafeSyncRelPath(relPath))
    throw new SyncIntegrityError(`Unsafe sync path: ${JSON.stringify(relPath)}`)
  const root = resolve(browserDir)
  const target = resolve(root, relPath)
  if (!target.startsWith(root + sep))
    throw new SyncIntegrityError(`Sync path escapes browser dir: ${JSON.stringify(relPath)}`)
  return target
}
