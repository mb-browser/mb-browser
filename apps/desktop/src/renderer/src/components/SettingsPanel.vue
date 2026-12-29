<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import type { AppLocale, RuntimeComponentStatus, ThemeModePref } from '@mb-browser/shared'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useSettingsStore } from '../stores/settings'
import ServerAddressField from './ServerAddressField.vue'
import { useTheme } from '../composables/useTheme'
import {
  PRIMARY_COLOR_PRESETS,
  patchUserPreferencesRemote,
  syncPreferencesAfterLogin,
} from '../composables/useUserPreferences'

const props = defineProps<{
  open: boolean
}>()

const store = useSettingsStore()
const router = useRouter()
const { t } = useI18n()
const { themeMode, setTheme } = useTheme()

const primaryColor = ref<string>(PRIMARY_COLOR_PRESETS[0])
const ready = ref(false)
/** 只有 Windows 会把新托盘图标收进「隐藏的图标」面板，提示只在这个平台显示。 */
const isWindows = typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows')
let patchTimer: ReturnType<typeof setTimeout> | undefined

function handleLocaleChange(event: Event): void {
  const next = (event.target as HTMLSelectElement).value
  if (next !== 'zh' && next !== 'en')
    return
  void store.setLocale(next as AppLocale)
  schedulePatch({ locale: next })
}

function handleLaunchAtLogin(event: Event): void {
  void store.setLaunchAtLogin((event.target as HTMLInputElement).checked)
}

function handleDiagnosticsUpload(event: Event): void {
  void store.setDiagnosticsUpload((event.target as HTMLInputElement).checked)
}

function handleThemeModeChange(event: Event): void {
  const next = (event.target as HTMLSelectElement).value as ThemeModePref
  if (next !== 'light' && next !== 'dark' && next !== 'auto')
    return
  setTheme(next)
  schedulePatch({ themeMode: next })
}

function selectPrimary(hex: string): void {
  primaryColor.value = hex
  schedulePatch({ primaryColor: hex })
}

const RUNTIME_STATE_CLASS: Record<RuntimeComponentStatus['state'], string> = {
  ok: 'bg-panel-success/20 text-panel-success',
  missing: 'bg-panel-warning/20 text-panel-warning',
  mismatch: 'bg-panel-danger/20 text-panel-danger',
  unsupported: 'bg-panel-danger/20 text-panel-danger',
}

function runtimeStateLabel(component: RuntimeComponentStatus): string {
  if (component.state === 'ok') {
    return component.version
      ? t('settings.runtime.state.okVersion', { version: component.version })
      : t('settings.runtime.state.ok')
  }
  // 未下载不是故障：标签用「待下载」而不是「文件缺失」
  if (component.reason === 'not_downloaded')
    return t('settings.runtime.state.notDownloaded')
  return t(`settings.runtime.state.${component.state}`)
}

/** 处理办法按「哪个内核 + 什么原因」选：代理内核随包发布，浏览器内核在用户缓存目录、可重新下载。 */
function runtimeFixKey(component: RuntimeComponentStatus): string | null {
  switch (component.reason) {
    case undefined:
    case 'override_unverified':
      return null
    case 'not_downloaded':
      return 'settings.runtime.fix.firstLaunch'
    case 'platform_unsupported':
      return 'settings.runtime.fix.unsupported'
    case 'lock_missing':
    case 'lock_invalid':
      return 'settings.runtime.fix.reinstall'
    case 'check_failed':
      return 'settings.runtime.fix.checkFailed'
    default:
      return component.id === 'browser_core'
        ? 'settings.runtime.fix.redownload'
        : 'settings.runtime.fix.reinstallTrust'
  }
}

/** 切换服务器后会话已清空，回到登录页。 */
function handleServerSwitched(): void {
  void router.push({ name: 'login' })
}

function schedulePatch(patch: Parameters<typeof patchUserPreferencesRemote>[0]): void {
  if (patchTimer)
    clearTimeout(patchTimer)
  patchTimer = setTimeout(() => {
    void patchUserPreferencesRemote(patch)
  }, 300)
}

const appVersion = ref('')

function openAboutLink(link: 'source' | 'releases'): void {
  void window.mbBrowser?.openAboutLink?.(link)
}

async function hydrate(): Promise<void> {
  void window.mbBrowser?.getAboutInfo?.().then((info) => {
    appVersion.value = info.version
  }).catch(() => {})
  await store.load()
  const prefs = await syncPreferencesAfterLogin()
  if (prefs?.primaryColor)
    primaryColor.value = prefs.primaryColor
  ready.value = true
  // 每次打开都重新检测：内核文件可能在两次打开之间被安全软件隔离或替换
  void store.loadRuntimeStatus()
}

watch(
  () => props.open,
  (open) => {
    if (open)
      void hydrate()
  },
)

onMounted(() => {
  if (props.open)
    void hydrate()
})

onUnmounted(() => {
  if (patchTimer)
    clearTimeout(patchTimer)
})
</script>

<template>
  <div v-if="ready" class="mb-stack">
    <p class="text-xs text-panel-muted">
      {{ t('settings.autoSavedHint') }}
    </p>
    <section class="mb-drawer-section" data-testid="settings-server">
      <h3 class="mb-drawer-section-title">
        {{ t('server.title') }}
      </h3>
      <ServerAddressField @switched="handleServerSwitched" />
    </section>

    <section class="mb-drawer-section">
      <h3 class="mb-drawer-section-title">
        {{ t('settings.appearance') }}
      </h3>
      <div class="mb-field">
        <label class="mb-label" for="settings-theme-mode">{{ t('settings.themeMode') }}</label>
        <select
          id="settings-theme-mode"
          :value="themeMode"
          class="mb-select"
          @change="handleThemeModeChange"
        >
          <option value="light">
            {{ t('settings.themeLight') }}
          </option>
          <option value="dark">
            {{ t('settings.themeDark') }}
          </option>
          <option value="auto">
            {{ t('settings.themeAuto') }}
          </option>
        </select>
      </div>

      <div class="mb-field">
        <span class="mb-label">{{ t('settings.primaryColor') }}</span>
        <div class="mb-row mt-1">
          <button
            v-for="hex in PRIMARY_COLOR_PRESETS"
            :key="hex"
            type="button"
            class="mb-swatch"
            :class="{ 'mb-swatch--active': primaryColor.toUpperCase() === hex.toUpperCase() }"
            :style="{ background: hex }"
            :title="hex"
            :aria-label="hex"
            @click="selectPrimary(hex)"
          />
        </div>
      </div>

      <div class="mb-field">
        <label class="mb-label" for="settings-locale">{{ t('settings.language') }}</label>
        <select
          id="settings-locale"
          :value="store.locale"
          class="mb-select"
          @change="handleLocaleChange"
        >
          <option value="zh">
            {{ t('settings.languageZh') }}
          </option>
          <option value="en">
            {{ t('settings.languageEn') }}
          </option>
        </select>
      </div>
    </section>

    <section class="mb-drawer-section">
      <h3 class="mb-drawer-section-title">
        {{ t('settings.background') }}
      </h3>
      <label class="flex items-start gap-2 text-sm text-panel-text">
        <input
          type="checkbox"
          class="mt-1"
          :checked="store.launchAtLogin"
          @change="handleLaunchAtLogin"
        >
        <span>
          <span class="block font-medium">{{ t('settings.launchAtLogin') }}</span>
          <span class="mt-0.5 block text-xs text-panel-muted">{{ t('settings.launchAtLoginHint') }}</span>
        </span>
      </label>
      <p class="mt-2 text-xs text-panel-muted">
        {{ t('settings.closeToTrayHint') }}
      </p>
      <p v-if="isWindows" class="mt-1 text-xs text-panel-muted">
        {{ t('settings.trayHiddenHint') }}
      </p>
    </section>

    <section class="mb-drawer-section">
      <h3 class="mb-drawer-section-title">
        {{ t('settings.diagnostics') }}
      </h3>
      <label class="flex items-start gap-2 text-sm text-panel-text">
        <input
          type="checkbox"
          class="mt-1"
          :checked="store.diagnosticsUpload"
          @change="handleDiagnosticsUpload"
        >
        <span>
          <span class="block font-medium">{{ t('settings.diagnosticsUpload') }}</span>
          <span class="mt-0.5 block text-xs text-panel-muted">{{ t('settings.diagnosticsUploadHint') }}</span>
        </span>
      </label>
    </section>

    <section class="mb-drawer-section" data-testid="settings-runtime-status">
      <div class="mb-drawer-section-head">
        <div>
          <h3 class="mb-drawer-section-title">
            {{ t('settings.runtime.title') }}
          </h3>
          <p class="mb-card-sub">
            {{ t('settings.runtime.hint') }}
          </p>
        </div>
        <button
          type="button"
          class="mb-btn mb-btn--sm shrink-0"
          data-testid="settings-runtime-refresh"
          :disabled="store.runtimeStatusLoading"
          @click="store.loadRuntimeStatus()"
        >
          {{ store.runtimeStatusLoading ? t('settings.runtime.checking') : t('settings.refresh') }}
        </button>
      </div>
      <p v-if="store.runtimeStatusError" class="mb-alert mb-alert--danger">
        {{ t('settings.runtime.checkError', { detail: store.runtimeStatusError }) }}
      </p>
      <ul v-else-if="store.runtimeStatus" class="space-y-3">
        <li
          v-for="component in store.runtimeStatus.components"
          :key="component.id"
          :data-testid="`settings-runtime-${component.id}`"
          :data-state="component.state"
        >
          <div class="flex items-center justify-between gap-4 text-sm">
            <span>{{ t(`settings.runtime.component.${component.id}`) }}</span>
            <span class="mb-badge" :class="RUNTIME_STATE_CLASS[component.state]">
              {{ runtimeStateLabel(component) }}
            </span>
          </div>
          <p v-if="component.reason" class="mt-1 text-xs text-panel-muted">
            {{ t(`settings.runtime.reason.${component.reason}`, { platform: store.runtimeStatus.platform }) }}
          </p>
          <p v-if="runtimeFixKey(component)" class="mt-1 text-xs text-panel-text">
            {{ t(runtimeFixKey(component)!) }}
          </p>
          <p v-if="component.state !== 'ok' && component.path" class="mt-1 break-all text-xs text-panel-muted">
            {{ t('settings.runtime.path', { path: component.path }) }}
          </p>
          <p v-if="component.detail" class="mb-mono mt-1 break-all text-xs text-panel-muted">
            {{ component.detail }}
          </p>
        </li>
      </ul>
      <p v-else class="text-sm text-panel-muted">
        {{ t('settings.runtime.checking') }}
      </p>
    </section>

    <section class="mb-drawer-section">
      <div class="mb-drawer-section-head">
        <div>
          <h3 class="mb-drawer-section-title">
            {{ t('settings.storage') }}
          </h3>
          <p class="mb-card-sub">
            {{ t('settings.storageHint') }}
          </p>
        </div>
        <button
          type="button"
          class="mb-btn mb-btn--sm shrink-0"
          :disabled="store.clientConfigLoading"
          @click="store.loadClientConfig()"
        >
          {{ store.clientConfigLoading ? t('settings.refreshing') : t('settings.refresh') }}
        </button>
      </div>
      <template v-if="store.clientConfig?.storage">
        <dl class="space-y-3 text-sm" data-testid="settings-storage">
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.storageTarget') }}
            </dt>
            <dd>{{ store.clientConfig.storage.name }}</dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.bucket') }}
            </dt>
            <dd class="mb-mono text-xs">
              {{ store.clientConfig.storage.bucket }}
            </dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.prefix') }}
            </dt>
            <dd class="mb-mono text-xs">
              {{ store.clientConfig.storage.prefix }}
            </dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.uploadMode') }}
            </dt>
            <dd>
              <span class="mb-badge bg-panel-success/20 text-panel-success">
                {{ store.clientConfig.storage.uploadMode === 'direct' ? t('settings.uploadDirect') : t('settings.uploadProxy') }}
              </span>
            </dd>
          </div>
        </dl>
      </template>
      <p v-else-if="store.clientConfigError" class="mb-alert mb-alert--danger">
        {{ store.clientConfigError }}
      </p>
      <p v-else class="text-sm text-panel-muted">
        {{ t('settings.noStorageTarget') }}
      </p>
    </section>

    <section class="mb-drawer-section" data-testid="settings-about">
      <h3 class="mb-drawer-section-title">
        {{ t('settings.about.title') }}
      </h3>
      <p v-if="appVersion" class="mb-card-sub" data-testid="settings-about-version">
        {{ t('settings.about.version', { version: appVersion }) }}
      </p>
      <div class="mt-2 flex flex-wrap gap-2">
        <button type="button" class="mb-btn mb-btn--sm" data-testid="settings-about-source" @click="openAboutLink('source')">
          {{ t('settings.about.source') }}
        </button>
        <button type="button" class="mb-btn mb-btn--sm" data-testid="settings-about-releases" @click="openAboutLink('releases')">
          {{ t('settings.about.releases') }}
        </button>
      </div>
    </section>

  </div>
  <p v-else class="text-sm text-panel-muted">
    …
  </p>
</template>
