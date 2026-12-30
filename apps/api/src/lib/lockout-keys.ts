// 单独成文件：运维脚本（password-reset）要用这两个键，但不能拖进依赖 Worker 类型的 rate-limit.ts

/** 账号级计数在 login_lockouts 里的键；`*` 不是合法 IP，不会与 `(用户名|IP)` 键冲突。 */
export function accountLockoutKey(usernameKey: string): string {
  return `${usernameKey}|*`
}
/** 改密接口按用户的失败计数键。登录键是 `<用户名>|<IP>`，`#` 开头的后缀不是地址，不会相撞。 */
export function changePasswordLockoutKey(userId: string): string {
  return `${userId}|#change-password`
}
