import type { MbBrowserApi } from '../../preload/index'

declare global {
  interface Window {
    mbBrowser: MbBrowserApi
  }

  interface ImportMetaEnv {
    readonly VITE_API_BASE_URL?: string
    /** false / 0 / off / no：登录页隐藏账号密码表单，只保留 GitHub 登录 */
    readonly VITE_PASSWORD_LOGIN?: string
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}

export {}
