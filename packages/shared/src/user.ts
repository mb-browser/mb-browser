export type UserRole = 'admin' | 'user'
/** ADR-023：`pending` 为 GitHub 首次登录自动建出、等待管理员放行的账号。 */
export type UserStatus = 'active' | 'pending' | 'disabled'

export interface AdminUserPublic {
  id: string
  username: string
  nickname: string | null
  avatar: string | null
  role: UserRole
  status: UserStatus
  /** ADR-023：非空即试用账号，到期后按 disabled 处理（ISO 时间）。 */
  trialExpiresAt: string | null
  /** 已绑定的第三方身份（仅展示用）。 */
  identities?: UserIdentitySummary[]
  createdAt: string
  updatedAt: string
}

/** `GET /api/auth/me` 响应：当前登录用户（不含审计时间与第三方身份）。 */
export type CurrentUserResponse = Pick<AdminUserPublic, 'id' | 'username' | 'nickname' | 'avatar' | 'role' | 'status' | 'trialExpiresAt'> & {
  permissions: string[]
}

export interface UserIdentitySummary {
  provider: import('./oauth.js').OAuthProvider
  login: string | null
}

export interface AdminUserInput {
  username: string
  password?: string
  nickname?: string
  avatar?: string
  role?: UserRole
  status?: UserStatus
}

export interface AdminUserUpdateInput {
  username?: string
  password?: string
  nickname?: string | null
  avatar?: string | null
  role?: UserRole
  status?: UserStatus
}

export interface ChangePasswordInput {
  currentPassword: string
  newPassword: string
}
