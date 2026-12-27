<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { isPasswordLoginEnabled } from '@mb-browser/shared'
import { useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useSettingsStore } from '../stores/settings'
import { syncPreferencesAfterLogin } from '../composables/useUserPreferences'
import ServerAddressField from '../components/ServerAddressField.vue'

const auth = useAuthStore()
const settings = useSettingsStore()
const router = useRouter()
const route = useRoute()
const { t } = useI18n()

const username = ref('')
const password = ref('')

function handleLocaleChange(event: Event): void {
  const next = (event.target as HTMLSelectElement).value
  if (next !== 'zh' && next !== 'en')
    return
  void settings.setLocale(next)
}

// 托管试用版构建时设 VITE_PASSWORD_LOGIN=false：只开放 GitHub 登录（账号需管理员审核）
const passwordLogin = isPasswordLoginEnabled(import.meta.env.VITE_PASSWORD_LOGIN)

const githubProvider = computed(() => auth.oauthProviders.find(p => p.id === 'github'))
const busy = computed(() => auth.loading || auth.oauthPending)
const providersLoading = ref(true)

async function loadProviders() {
  providersLoading.value = true
  try {
    await auth.loadOAuthProviders()
  }
  finally {
    providersLoading.value = false
  }
}

onMounted(async () => {
  if (!auth.hydrated)
    await auth.hydrate()
  if (auth.username)
    username.value = auth.username
  void auth.loadServerInfo()
  void loadProviders()
})

/** 换了服务器：登录方式按新服务器重新拉取。 */
function handleServerSwitched(): void {
  password.value = ''
  void loadProviders()
}

async function finishLogin() {
  await syncPreferencesAfterLogin()
  const redirect = typeof route.query.redirect === 'string' ? route.query.redirect : '/'
  await router.replace(redirect)
}

async function handleSubmit() {
  try {
    await auth.login({
      username: username.value,
      password: password.value,
    })
    await finishLogin()
  }
  catch {
    // 错误通过 auth.error 展示
  }
}

async function handleGithubLogin() {
  try {
    await auth.loginWithOAuth('github')
    await finishLogin()
  }
  catch {
    // 错误 / 待审批提示通过 auth.error / auth.notice 展示
  }
}

function handleCancelOAuth() {
  void auth.cancelOAuthLogin()
}
</script>

<template>
  <div class="mb-login-shell flex-1">
    <div class="mb-login-card">
      <div class="mb-login-head">
        <h2 class="mb-login-title">
          {{ t('auth.signIn') }}
        </h2>
        <p class="mb-login-sub">
          {{ t('app.subtitle') }}
        </p>
      </div>

      <form v-if="passwordLogin" class="mb-login-form" @submit.prevent="handleSubmit">
        <div class="mb-field">
          <label class="mb-label" for="login-username">{{ t('auth.username') }}</label>
          <input
            id="login-username"
            v-model="username"
            type="text"
            required
            autocomplete="username"
            class="mb-input"
          >
        </div>

        <div class="mb-field">
          <label class="mb-label" for="login-password">{{ t('auth.password') }}</label>
          <input
            id="login-password"
            v-model="password"
            type="password"
            required
            autocomplete="current-password"
            class="mb-input"
          >
        </div>

        <p
          v-if="auth.notice"
          class="mb-alert mb-alert--info mb-login-error"
          data-testid="login-notice"
          role="status"
          aria-live="polite"
        >
          {{ auth.notice }}
        </p>

        <p
          v-if="auth.error"
          class="mb-alert mb-alert--danger mb-login-error"
          data-testid="login-error"
          role="alert"
          aria-live="polite"
        >
          {{ auth.error }}
        </p>

        <button
          type="submit"
          class="mb-btn mb-btn--primary mb-btn--block mb-login-submit"
          :disabled="busy"
        >
          {{ auth.loading ? t('auth.signingIn') : t('auth.signIn') }}
        </button>
      </form>

      <!-- GitHub-only：没有表单，提示与错误放在 GitHub 按钮上方 -->
      <template v-if="!passwordLogin">
        <p
          v-if="auth.notice"
          class="mb-alert mb-alert--info mb-login-error"
          data-testid="login-notice"
          role="status"
          aria-live="polite"
        >
          {{ auth.notice }}
        </p>

        <p
          v-if="auth.error"
          class="mb-alert mb-alert--danger mb-login-error"
          data-testid="login-error"
          role="alert"
          aria-live="polite"
        >
          {{ auth.error }}
        </p>
      </template>

      <div v-if="githubProvider" class="mb-login-oauth" :class="{ 'mb-login-oauth--only': !passwordLogin }" data-testid="login-oauth">
        <div v-if="auth.oauthPending" class="mb-login-oauth-pending" data-testid="login-oauth-pending" role="status" aria-live="polite">
          <p class="text-sm text-panel-muted">
            {{ t('auth.oauthWaiting') }}
          </p>
          <button
            type="button"
            class="mb-btn mb-btn--block"
            data-testid="login-oauth-cancel"
            @click="handleCancelOAuth"
          >
            {{ t('auth.oauthCancel') }}
          </button>
        </div>
        <button
          v-else
          type="button"
          class="mb-btn mb-btn--block"
          :class="{ 'mb-btn--primary': !passwordLogin }"
          data-testid="login-github"
          :disabled="busy"
          @click="handleGithubLogin"
        >
          {{ t('auth.signInWithGithub') }}
        </button>
        <p v-if="!passwordLogin" class="mb-login-hint text-xs text-panel-muted" data-testid="login-review-hint">
          {{ t('auth.reviewHint') }}
        </p>
      </div>

      <!-- GitHub-only 构建拿不到登录方式时（网络或服务端未配置），给出重试，避免空白卡片 -->
      <div v-else-if="!passwordLogin" class="mb-login-oauth mb-login-oauth--only" data-testid="login-oauth-unavailable">
        <p class="text-sm text-panel-muted" role="status" aria-live="polite">
          {{ providersLoading ? t('auth.oauthLoading') : t('auth.oauthUnavailable') }}
        </p>
        <button
          v-if="!providersLoading"
          type="button"
          class="mb-btn mb-btn--block"
          data-testid="login-oauth-retry"
          @click="loadProviders"
        >
          {{ t('auth.oauthRetry') }}
        </button>
      </div>

      <div class="mb-login-server" data-testid="login-server">
        <span class="text-xs text-panel-muted">{{ t('server.loginLabel') }}</span>
        <ServerAddressField @switched="handleServerSwitched" />
      </div>

      <div class="mb-login-foot">
        <span class="text-xs text-panel-muted">{{ t('settings.language') }}</span>
        <select
          :value="settings.locale"
          class="mb-select mb-select--sm mb-login-locale-select"
          data-testid="login-locale"
          :aria-label="t('settings.language')"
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
    </div>
  </div>
</template>
