<script setup lang="ts">
import { computed, ref } from 'vue'
import { onClickOutside } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { describeTrialExpiry } from '../utils/trial-expiry'
import ConfirmDialog from './ConfirmDialog.vue'

const emit = defineEmits<{
  openSettings: []
}>()

const auth = useAuthStore()
const router = useRouter()
const { t } = useI18n()

const open = ref(false)
// 有运行中 Browser 时登出需确认「先停止并同步」
const logoutConfirmVisible = ref(false)
// 停止过程中同步失败——登出已中止，由用户选择重试或跳过同步
const logoutSyncFailedVisible = ref(false)
const loggingOut = ref(false)
const logoutError = ref<string | null>(null)
const rootRef = ref<HTMLElement | null>(null)

const initial = computed(() => {
  const name = auth.displayName?.trim() || 'U'
  return name.charAt(0).toUpperCase()
})

// 每次打开菜单重新计算，「剩余不足 2 天」随时间推移生效
const trialExpiry = computed(() => {
  if (!open.value)
    return null
  return describeTrialExpiry(auth.trialExpiresAt)
})

onClickOutside(rootRef, () => {
  open.value = false
})

function toggle(): void {
  open.value = !open.value
}

function openSettings(): void {
  open.value = false
  emit('openSettings')
}

async function handleLogout(): Promise<void> {
  open.value = false
  logoutError.value = null
  if (await auth.logout() === 'instances_running') {
    logoutConfirmVisible.value = true
    return
  }
  await router.push({ name: 'login' })
}

async function stopAllAndLogout(options?: { skipSync?: boolean }): Promise<void> {
  loggingOut.value = true
  logoutError.value = null
  try {
    const outcome = await auth.logout({ stopInstances: true, skipSync: options?.skipSync })
    if (outcome === 'sync_failed') {
      logoutSyncFailedVisible.value = true
      return
    }
    if (outcome === 'instances_running') {
      // 仍有 Browser 未能停止：留在当前页，由列表上的错误提示处理
      logoutError.value = t('auth.logoutStopFailed')
      return
    }
    await router.push({ name: 'login' })
  }
  catch (e) {
    logoutError.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    loggingOut.value = false
  }
}
</script>

<template>
  <div ref="rootRef" class="mb-user-menu">
    <button
      type="button"
      class="mb-avatar-btn"
      data-testid="user-avatar-button"
      :aria-expanded="open"
      aria-haspopup="menu"
      :title="auth.displayName"
      @click="toggle"
    >
      <span class="mb-avatar" aria-hidden="true">
        {{ initial }}
      </span>
    </button>

    <div
      v-show="open"
      class="mb-user-dropdown"
      role="menu"
    >
      <div class="mb-user-dropdown-head">
        <span class="mb-avatar mb-avatar--lg" aria-hidden="true">
          {{ initial }}
        </span>
        <div class="min-w-0">
          <p class="truncate text-sm font-medium text-panel-text">
            {{ auth.displayName }}
          </p>
          <p class="truncate text-xs text-panel-muted">
            {{ t('settings.account') }}
          </p>
          <p
            v-if="trialExpiry"
            class="truncate text-xs"
            :class="trialExpiry.soon ? 'mb-user-trial--soon' : 'text-panel-muted'"
            data-testid="user-trial-expiry"
          >
            {{ t('auth.trialUntil', { date: trialExpiry.date }) }}
          </p>
        </div>
      </div>
      <div class="mb-user-dropdown-sep" />
      <button
        type="button"
        class="mb-user-dropdown-item"
        role="menuitem"
        data-testid="user-settings"
        @click="openSettings"
      >
        <span class="i-carbon-settings size-4" aria-hidden="true" />
        {{ t('nav.settings') }}
      </button>
      <div class="mb-user-dropdown-sep" />
      <button
        type="button"
        class="mb-user-dropdown-item"
        role="menuitem"
        data-testid="user-logout"
        @click="handleLogout"
      >
        <span class="i-carbon-logout size-4" aria-hidden="true" />
        {{ t('nav.signOut') }}
      </button>
    </div>
    <p v-if="loggingOut || logoutError" class="mb-user-logout-status text-xs text-panel-muted" data-testid="logout-status" role="status">
      {{ loggingOut ? t('auth.loggingOutStopping') : logoutError }}
    </p>
    <ConfirmDialog
      v-model:visible="logoutConfirmVisible"
      :title="t('auth.logoutRunningTitle')"
      :body="t('auth.logoutRunningBody')"
      :confirm-label="t('auth.logoutRunningConfirm')"
      @confirm="stopAllAndLogout()"
    />
    <ConfirmDialog
      v-model:visible="logoutSyncFailedVisible"
      :title="t('auth.logoutSyncFailedTitle')"
      :body="t('auth.logoutSyncFailedBody')"
      :confirm-label="t('auth.logoutSkipSync')"
      :secondary-label="t('auth.logoutRetrySync')"
      danger
      @confirm="stopAllAndLogout({ skipSync: true })"
      @secondary="stopAllAndLogout()"
    />
  </div>
</template>
