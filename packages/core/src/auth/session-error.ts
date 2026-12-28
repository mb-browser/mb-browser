/** 登录 / 刷新 / OAuth 交换失败：保留服务端的错误码（如 client_upgrade_required）与状态码。 */
export class SessionLoginError extends Error {
  readonly code?: string
  readonly status: number

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'SessionLoginError'
    this.status = status
    this.code = code
  }
}
