import { MbRuntimeHolder } from '@mb-browser/core'
import { desktopSettingsStore } from './settings-store.js'

/** 共享 runtime holder，避免 token 刷新 single-flight 被重复实现。 */
export const runtimeHolder = new MbRuntimeHolder(
  () => desktopSettingsStore.get(),
  desktopSettingsStore,
  'client',
)
