export type UserRole = 'admin' | 'user'
export type UserStatus = 'active' | 'disabled'

export interface AdminUserPublic {
  id: string
  username: string
  nickname: string | null
  avatar: string | null
  role: UserRole
  status: UserStatus
  createdAt: string
  updatedAt: string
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
