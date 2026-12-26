/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string
  /** GitHub 仓库 `owner/name`；设置后打包版定期检查新版本 */
  readonly VITE_RELEASES_REPO?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
