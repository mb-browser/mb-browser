<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { useTheme } from './composables/useTheme'
import { hydrateLocalAppearance, patchUserPreferencesRemote, syncPreferencesAfterLogin } from './composables/useUserPreferences'
import { useLegacyLocalePrompt } from './composables/useLegacyLocalePrompt'
import { useAuthStore } from './stores/auth'
import { useInboxStore } from './stores/inbox'
import SettingsDrawer from './components/SettingsDrawer.vue'
import InboxDialog from './components/InboxDialog.vue'
import LegacyLocalePrompt from './components/LegacyLocalePrompt.vue'
import UserAvatarMenu from './components/UserAvatarMenu.vue'

const auth = useAuthStore()
const inbox = useInboxStore()
const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const { isDark, toggleWithTransition } = useTheme()
const {
  visible: legacyLocalePromptVisible,
  initialize: initializeLegacyLocalePrompt,
  followSystem: followSystemLocale,
  keepChinese: keepChineseLocale,
} = useLegacyLocalePrompt()
const settingsOpen = ref(false)
const inboxOpen = ref(false)
let unsubscribeInboxOpen: (() => void) | null = null
let unsubscribeInboxUnread: (() => void) | null = null
let unsubscribeNetworkRetry: (() => void) | null = null
let unsubscribeUpdate: (() => void) | null = null
let unsubscribeUpgradeRequired: (() => void) | null = null

// 新版本提示：主进程查到后推送；启动时可能已经查到，挂载时再取一次
const updateNotice = ref<{ currentVersion: string, version: string } | null>(null)
function openUpdateDownload(): void {
  void window.mbBrowser?.openUpdateDownload?.()
}
function dismissUpdate(): void {
  updateNotice.value = null
  void window.mbBrowser?.dismissUpdate?.()
}

// 服务端要求更高的客户端协议：不升级无法继续使用，常驻提示、不可忽略
const upgradeRequired = ref<{ currentVersion: string, canDownload: boolean } | null>(null)
function openLatestRelease(): void {
  void window.mbBrowser?.openLatestRelease?.()
}

// 网络临时故障时显示重试进度；恢复或放弃后隐藏。保险计时器防止丢失结束事件时一直挂着
const networkRetry = ref<{ attempt: number, maxAttempts: number } | null>(null)
let networkRetryTimer: ReturnType<typeof setTimeout> | null = null
function clearNetworkRetry(): void {
  networkRetry.value = null
  if (networkRetryTimer) {
    clearTimeout(networkRetryTimer)
    networkRetryTimer = null
  }
}

const inboxBadge = ref('')
watch(
  () => inbox.unreadCount,
  (count) => {
    inboxBadge.value = count > 99 ? '99+' : String(count)
  },
  { immediate: true },
)

async function consumeSettingsQuery(): Promise<void> {
  if (route.query.settings !== '1')
    return
  if (auth.loggedIn)
    settingsOpen.value = true
  const query = { ...route.query }
  delete query.settings
  await router.replace({ path: route.path, query })
}

async function handleFollowSystem(): Promise<void> {
  const next = await followSystemLocale()
  // 语言已在 applyLocaleChoice 中应用；远程写入只同步服务端，避免重放默认主题/主题色。
  if (next && auth.loggedIn)
    void patchUserPreferencesRemote({ locale: next }, { applyLocal: false })
}

async function handleKeepChinese(): Promise<void> {
  await keepChineseLocale()
}

onMounted(async () => {
  hydrateLocalAppearance()
  // 先读语言来源：登录同步与一次性提示都依赖 localeSource。
  await initializeLegacyLocalePrompt()
  if (!auth.hydrated)
    await auth.hydrate()
  if (auth.loggedIn) {
    await syncPreferencesAfterLogin()
    void inbox.refreshUnread()
  }
  unsubscribeInboxOpen = window.mbBrowser?.onInboxOpen?.(() => {
    if (auth.loggedIn)
      inboxOpen.value = true
  }) ?? null
  unsubscribeInboxUnread = window.mbBrowser?.onInboxUnread?.(count => {
    inbox.setUnreadCount(count)
  }) ?? null
  unsubscribeNetworkRetry = window.mbBrowser?.onNetworkRetry?.((notice) => {
    if (notice.phase !== 'retrying') {
      clearNetworkRetry()
      return
    }
    networkRetry.value = { attempt: notice.attempt, maxAttempts: notice.maxAttempts }
    if (networkRetryTimer)
      clearTimeout(networkRetryTimer)
    networkRetryTimer = setTimeout(clearNetworkRetry, (notice.delayMs ?? 0) + 30_000)
  }) ?? null
  unsubscribeUpdate = window.mbBrowser?.onUpdateAvailable?.((notice) => {
    updateNotice.value = notice
  }) ?? null
  void window.mbBrowser?.getUpdateNotice?.().then((notice) => {
    if (notice)
      updateNotice.value = notice
  }).catch(() => {})
  unsubscribeUpgradeRequired = window.mbBrowser?.onUpgradeRequired?.((notice) => {
    upgradeRequired.value = notice
  }) ?? null
  void window.mbBrowser?.getUpgradeRequired?.().then((notice) => {
    if (notice)
      upgradeRequired.value = notice
  }).catch(() => {})
  await consumeSettingsQuery()
})

onUnmounted(() => {
  unsubscribeInboxOpen?.()
  unsubscribeInboxOpen = null
  unsubscribeInboxUnread?.()
  unsubscribeInboxUnread = null
  unsubscribeNetworkRetry?.()
  unsubscribeNetworkRetry = null
  unsubscribeUpdate?.()
  unsubscribeUpdate = null
  unsubscribeUpgradeRequired?.()
  unsubscribeUpgradeRequired = null
  clearNetworkRetry()
})

watch(
  () => auth.loggedIn,
  (loggedIn) => {
    if (loggedIn) {
      void inbox.refreshUnread()
    }
    else {
      inbox.setUnreadCount(0)
      inboxOpen.value = false
      // 抽屉不随登录页卸载；不关掉的话下次登录后它会直接盖在首页上
      settingsOpen.value = false
      // 会话被清空（登出、切换服务器、会话过期）时，触发它的组件可能已随 v-if 卸载，
      // 由这里统一回到登录页。回跳只带路径：查询串里的 settings=1 会在登录后又把抽屉打开
      if (!route.meta.public)
        void router.replace({ name: 'login', query: { redirect: route.path } })
    }
  },
)

watch(
  () => route.query.settings,
  () => {
    void consumeSettingsQuery()
  },
)

async function handleThemeClick(event: MouseEvent) {
  const nextMode = isDark.value ? 'light' : 'dark'
  // 等 View Transition 完成后再写远端，避免 setTheme 抢在截帧前改 DOM
  await toggleWithTransition(event)
  if (auth.loggedIn)
    void patchUserPreferencesRemote({ themeMode: nextMode }, { applyLocal: false })
}
</script>

<template>
  <div class="mb-page flex min-h-screen flex-col text-panel-text">
    <header class="mb-header shrink-0">
      <div class="mb-header-inner">
        <div class="mb-brand">
          <span class="mb-brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
              <rect x="8.5" y="4" width="11.5" height="11.5" rx="2.4" opacity="0.5" />
              <rect x="4" y="8.5" width="11.5" height="11.5" rx="2.4" />
            </svg>
          </span>
          <span class="mb-brand-text">
            <h1 class="mb-header-title">
              {{ t('app.title') }}
            </h1>
            <p v-if="route.name !== 'login'" class="mb-header-sub">
              {{ t('app.subtitle') }}
            </p>
          </span>
        </div>

        <div class="mb-header-actions">
          <button
            v-if="auth.loggedIn"
            type="button"
            class="mb-icon-btn relative"
            :title="t('nav.inbox')"
            :aria-label="t('nav.inbox')"
            data-testid="inbox-button"
            @click="inboxOpen = true"
          >
            <span class="i-carbon-email size-4" aria-hidden="true" />
            <span
              v-if="inbox.unreadCount > 0"
              class="mb-badge-danger absolute -right-0.5 -top-0.5 min-w-4 rounded-full px-1 text-center text-[10px] leading-4"
              data-testid="inbox-unread-badge"
            >
              {{ inboxBadge }}
            </span>
          </button>
          <button
            type="button"
            class="mb-icon-btn"
            :title="isDark ? t('nav.themeLight') : t('nav.themeDark')"
            :aria-label="isDark ? t('nav.themeLight') : t('nav.themeDark')"
            @click="handleThemeClick($event)"
          >
            <span
              :class="isDark ? 'i-carbon-sun' : 'i-carbon-moon'"
              class="size-4"
              aria-hidden="true"
            />
          </button>

          <UserAvatarMenu
            v-if="auth.loggedIn"
            @open-settings="settingsOpen = true"
          />
        </div>
      </div>
    </header>

    <main class="mb-main">
      <div
        class="mb-main-inner"
        :class="{ 'mb-main-inner--login': route.name === 'login' }"
      >
        <div
          v-if="networkRetry"
          class="mb-alert mb-alert--warn mb-3"
          role="status"
          aria-live="polite"
          data-testid="network-retry-notice"
        >
          {{ t('network.retrying', { attempt: networkRetry.attempt, max: networkRetry.maxAttempts }) }}
        </div>
        <div
          v-if="upgradeRequired"
          class="mb-alert mb-alert--warn mb-update-notice mb-3"
          role="alert"
          data-testid="upgrade-required-notice"
        >
          <span class="mb-update-notice__text">
            {{ t('update.required', { current: upgradeRequired.currentVersion }) }}
          </span>
          <button
            v-if="upgradeRequired.canDownload"
            type="button"
            class="mb-btn mb-btn--primary mb-btn--sm"
            data-testid="upgrade-required-download"
            @click="openLatestRelease"
          >
            {{ t('update.download') }}
          </button>
        </div>
        <div
          v-if="updateNotice && !upgradeRequired"
          class="mb-alert mb-alert--info mb-update-notice mb-3"
          role="status"
          data-testid="update-notice"
        >
          <span class="mb-update-notice__text">
            {{ t('update.available', { version: updateNotice.version, current: updateNotice.currentVersion }) }}
          </span>
          <button
            type="button"
            class="mb-btn mb-btn--primary mb-btn--sm"
            data-testid="update-download"
            @click="openUpdateDownload"
          >
            {{ t('update.download') }}
          </button>
          <button
            type="button"
            class="mb-btn mb-btn--ghost mb-btn--sm"
            data-testid="update-dismiss"
            @click="dismissUpdate"
          >
            {{ t('update.dismiss') }}
          </button>
        </div>
        <RouterView />
      </div>
    </main>

    <SettingsDrawer
      v-if="auth.loggedIn"
      v-model:open="settingsOpen"
    />

    <InboxDialog
      v-if="auth.loggedIn"
      v-model:open="inboxOpen"
    />

    <LegacyLocalePrompt
      :visible="legacyLocalePromptVisible"
      @follow-system="handleFollowSystem"
      @keep-chinese="handleKeepChinese"
    />
  </div>
</template>
