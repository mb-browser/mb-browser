import type { MbBrowserApi } from '../../preload/index'

declare global {
  interface Window {
    mbBrowser: MbBrowserApi
  }

  interface ImportMetaEnv {
    readonly VITE_API_BASE_URL?: string
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}

export {}
