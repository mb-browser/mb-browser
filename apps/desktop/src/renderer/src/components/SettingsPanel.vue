<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import type { AppLocale, ThemeModePref } from '@mb-browser/shared'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../stores/settings'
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

function schedulePatch(patch: Parameters<typeof patchUserPreferencesRemote>[0]): void {
  if (patchTimer)
    clearTimeout(patchTimer)
  patchTimer = setTimeout(() => {
    void patchUserPreferencesRemote(patch)
  }, 300)
}

async function hydrate(): Promise<void> {
  await store.load()
  const prefs = await syncPreferencesAfterLogin()
  if (prefs?.primaryColor)
    primaryColor.value = prefs.primaryColor
  ready.value = true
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

    <section class="mb-drawer-section">
      <div class="mb-drawer-section-head">
        <div>
          <h3 class="mb-drawer-section-title">
            {{ t('settings.cloudflare') }}
          </h3>
          <p class="mb-card-sub">
            {{ t('settings.cloudflareHint') }}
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
      <template v-if="store.clientConfig?.defaultAccount">
        <dl class="space-y-3 text-sm">
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.account') }}
            </dt>
            <dd>{{ store.clientConfig.defaultAccount.name }}</dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.cfAccountId') }}
            </dt>
            <dd class="mb-mono text-xs">
              {{ store.clientConfig.defaultAccount.accountId }}
            </dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.r2Bucket') }}
            </dt>
            <dd class="mb-mono text-xs">
              {{ store.clientConfig.defaultAccount.r2Bucket }}
            </dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.prefix') }}
            </dt>
            <dd class="mb-mono text-xs">
              {{ store.clientConfig.defaultAccount.r2Prefix }}
            </dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="mb-muted">
              {{ t('settings.uploadMode') }}
            </dt>
            <dd>
              <span
                class="mb-badge"
                :class="store.clientConfig.defaultAccount.useWorkerProxy
                  ? 'bg-panel-warning/20 text-panel-warning'
                  : 'bg-panel-success/20 text-panel-success'"
              >
                {{ store.clientConfig.defaultAccount.useWorkerProxy ? t('settings.workerProxy') : t('settings.directR2') }}
              </span>
            </dd>
          </div>
        </dl>
        <p
          v-if="store.clientConfig.defaultAccount.useWorkerProxy"
          class="mb-alert mb-alert--warn mt-3"
        >
          {{ t('settings.workerProxyWarn') }}
        </p>
      </template>
      <p v-else-if="store.clientConfigError" class="mb-alert mb-alert--danger">
        {{ store.clientConfigError }}
      </p>
      <p v-else class="text-sm text-panel-muted">
        {{ t('settings.noCfAccount') }}
      </p>
    </section>

  </div>
  <p v-else class="text-sm text-panel-muted">
    …
  </p>
</template>
