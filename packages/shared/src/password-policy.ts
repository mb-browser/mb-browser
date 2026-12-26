/**
 * 设置口令的唯一规则。改密、管理员建用户 / 重置、初始管理员种子，
 * 以及 Admin 的口令表单都调用这里；登录入口不套用（只校验非空）。
 */
export const PASSWORD_MIN_LENGTH = 12

export type PasswordPolicyViolation
  = | 'password_required'
    | 'password_whitespace'
    | 'password_too_short'

/**
 * 返回违反的规则；合规返回 null。
 * 首尾空白直接拒绝而不是 trim：存的时候 trim、验的时候不 trim，用户按原样输入就会登录失败。
 */
export function checkPasswordPolicy(value: unknown): PasswordPolicyViolation | null {
  if (typeof value !== 'string' || value.length === 0)
    return 'password_required'
  if (value !== value.trim())
    return 'password_whitespace'
  if (value.length < PASSWORD_MIN_LENGTH)
    return 'password_too_short'
  return null
}

/** 服务端错误响应的英文兜底文案；界面文案按 code 走各端 locale。 */
export function passwordPolicyMessage(violation: PasswordPolicyViolation): string {
  switch (violation) {
    case 'password_required':
      return 'Password is required'
    case 'password_whitespace':
      return 'Password must not start or end with whitespace'
    case 'password_too_short':
      return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`
  }
}
