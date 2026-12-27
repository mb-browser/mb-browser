<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { checkServerUrl, sameServerUrl } from '@mb-browser/shared'
import type { ServerProbeResult } from '../../../preload/index'
import { AuthIpcError, useAuthStore } from '../stores/auth'

/**
 * ADR-025 §7：查看与切换连接的服务器。登录页与设置面板共用。
 * 流程：填写 → 检查（主进程请求 /health 确认是本产品服务端）→ 确认切换（清空本机会话）。
 */
const emit = defineEmits<{ switched: [] }>()

const auth = useAuthStore()
const { t } = useI18n()

const editing = ref(false)
const input = ref('')
const probing = ref(false)
const switching = ref(false)
const probe = ref<ServerProbeResult | null>(null)
const errorText = ref<string | null>(null)

const busy = computed(() => probing.value || switching.value)
const server = computed(() => auth.server)

/** 输入时即时提示格式问题；可达性要等「检查」。 */
const formatError = computed(() => {
  if (!input.value.trim())
    return null
  const checked = checkServerUrl(input.value)
  return checked.ok ? null : t(`server.error.${checked.reason}`)
})

const unchanged = computed(() => Boolean(probe.value && server.value && sameServerUrl(probe.value.url, server.value.current)))

function serverErrorMessage(err: unknown): string {
  if (err instanceof AuthIpcError) {
    const code = err.info.code
    if (code === 'instances_running')
      return t('server.error.instancesRunning')
    if (code.startsWith('server_')) {
      const reason = code.slice('server_'.length)
      const key = `server.error.${reason}`
      const text = t(key)
      if (text !== key)
        return reason === 'unreachable' ? `${text} (${err.info.message})` : text
    }
    return t('server.error.unknown', { message: err.info.message })
  }
  return t('server.error.unknown', { message: err instanceof Error ? err.message : String(err) })
}

function startEditing(): void {
  editing.value = true
  input.value = server.value?.custom ? server.value.current : ''
  probe.value = null
  errorText.value = null
}

function cancelEditing(): void {
  editing.value = false
  probe.value = null
  errorText.value = null
}

function handleInput(): void {
  // 改了地址，之前的检查结果作废
  probe.value = null
  errorText.value = null
}

async function handleProbe(): Promise<void> {
  if (formatError.value || !input.value.trim())
    return
  probing.value = true
  errorText.value = null
  probe.value = null
  try {
    probe.value = await auth.probeServer(input.value)
    input.value = probe.value.url
  }
  catch (err) {
    errorText.value = serverErrorMessage(err)
  }
  finally {
    probing.value = false
  }
}

async function doSwitch(url: string | null): Promise<void> {
  switching.value = true
  errorText.value = null
  try {
    await auth.switchServer(url)
    editing.value = false
    probe.value = null
    emit('switched')
  }
  catch (err) {
    errorText.value = serverErrorMessage(err)
  }
  finally {
    switching.value = false
  }
}

function handleConfirm(): void {
  if (probe.value)
    void doSwitch(probe.value.url)
}

function handleResetDefault(): void {
  void doSwitch(null)
}

onMounted(() => {
  if (!auth.server)
    void auth.loadServerInfo()
})
</script>

<template>
  <div class="mb-stack" data-testid="server-address">
    <div class="flex items-center justify-between gap-2">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <code class="truncate text-sm text-panel-text" data-testid="server-address-current">{{ server?.current ?? '…' }}</code>
          <span v-if="server" class="mb-badge" data-testid="server-address-kind">
            {{ server.custom ? t('server.custom') : t('server.builtIn') }}
          </span>
        </div>
      </div>
      <button
        v-if="!editing"
        type="button"
        class="mb-btn mb-btn--sm"
        data-testid="server-address-edit"
        :disabled="busy"
        @click="startEditing"
      >
        {{ t('server.change') }}
      </button>
    </div>

    <template v-if="editing">
      <div class="mb-field">
        <label class="mb-label" for="server-address-input">{{ t('server.address') }}</label>
        <input
          id="server-address-input"
          v-model="input"
          type="url"
          inputmode="url"
          autocomplete="url"
          spellcheck="false"
          class="mb-input"
          :placeholder="t('server.placeholder')"
          data-testid="server-address-input"
          @input="handleInput"
          @keydown.enter.prevent="handleProbe"
        >
        <p v-if="formatError" class="mt-1 text-xs text-panel-danger" data-testid="server-address-format-error">
          {{ formatError }}
        </p>
        <p v-else class="mt-1 text-xs text-panel-muted">
          {{ t('server.hint') }}
        </p>
      </div>

      <div v-if="probe" class="mb-stack" data-testid="server-address-probe">
        <p class="mb-alert mb-alert--success" role="status">
          {{ t('server.probeOk', { version: probe.version }) }}
          <template v-if="probe.status !== 'healthy'">
            {{ t(`server.status.${probe.status}`) }}
          </template>
        </p>
        <p v-if="probe.insecure" class="mb-alert mb-alert--warn" data-testid="server-address-insecure">
          {{ t('server.insecureWarning') }}
        </p>
        <p v-if="unchanged" class="text-xs text-panel-muted">
          {{ t('server.unchanged') }}
        </p>
        <p v-else-if="auth.loggedIn" class="text-xs text-panel-muted">
          {{ t('server.switchSignsOut') }}
        </p>
      </div>

      <p v-if="errorText" class="mb-alert mb-alert--danger" role="alert" data-testid="server-address-error">
        {{ errorText }}
      </p>

      <div class="flex flex-wrap items-center gap-2">
        <button
          v-if="!probe || unchanged"
          type="button"
          class="mb-btn mb-btn--sm mb-btn--primary"
          data-testid="server-address-probe-btn"
          :disabled="busy || !input.trim() || Boolean(formatError) || unchanged"
          @click="handleProbe"
        >
          {{ probing ? t('server.probing') : t('server.probe') }}
        </button>
        <button
          v-else
          type="button"
          class="mb-btn mb-btn--sm mb-btn--primary"
          data-testid="server-address-confirm"
          :disabled="busy"
          @click="handleConfirm"
        >
          {{ switching ? t('server.switching') : t('server.confirm') }}
        </button>
        <button
          v-if="server?.custom"
          type="button"
          class="mb-btn mb-btn--sm"
          data-testid="server-address-reset"
          :disabled="busy"
          @click="handleResetDefault"
        >
          {{ t('server.resetDefault') }}
        </button>
        <button
          type="button"
          class="mb-btn mb-btn--sm"
          data-testid="server-address-cancel"
          :disabled="busy"
          @click="cancelEditing"
        >
          {{ t('server.cancel') }}
        </button>
      </div>
    </template>
  </div>
</template>
