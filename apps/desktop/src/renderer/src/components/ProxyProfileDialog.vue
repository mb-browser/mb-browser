<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  ProxyCoreProfileConfig,
  ProxyEndpointProfileConfig,
  ProxyProfileConfig,
  ProxyProfileKind,
  ProxyProfileSummary,
} from '@mb-browser/shared'
import { parseProxyLink } from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { useDialogA11y } from '../composables/useDialogA11y'

/**
 * 用户自己的私有代理档案（ADR-021 修订）：新建 / 编辑。
 * 只有本人与 Admin 能看到、绑定；团队档案仍在 Admin 后台维护。
 */
const props = defineProps<{
  visible: boolean
  /** null = 新建 */
  profileId: string | null
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  saved: [profile: ProxyProfileSummary]
}>()

const store = useBrowserStore()
const { t } = useI18n()

const dialogRoot = ref<HTMLElement | null>(null)
const loading = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)
/** 编辑由 YAML / 节点导入的 core 档案时没有链接可回显：链接留空 = 节点不变。 */
const existingNodeOnly = ref(false)

const form = reactive({
  name: '',
  kind: 'core' as ProxyProfileKind,
  link: '',
  server: '',
  username: '',
  password: '',
  bypass: '',
})

const editing = computed(() => props.profileId !== null)

function reset(): void {
  Object.assign(form, { name: '', kind: 'core', link: '', server: '', username: '', password: '', bypass: '' })
  existingNodeOnly.value = false
  error.value = null
  saving.value = false
}

function close(): void {
  if (saving.value)
    return
  emit('update:visible', false)
}

useDialogA11y(computed(() => props.visible), dialogRoot, close)

watch(
  () => props.visible,
  async (open) => {
    if (!open)
      return
    reset()
    if (!props.profileId)
      return
    loading.value = true
    try {
      const detail = await store.getProxyProfile(props.profileId)
      form.name = detail.name
      form.kind = detail.kind
      if (detail.kind === 'endpoint') {
        const cfg = detail.config as ProxyEndpointProfileConfig
        form.server = cfg.server
        form.username = cfg.username ?? ''
        form.password = cfg.password ?? ''
        form.bypass = cfg.bypass ?? ''
      }
      else {
        const cfg = detail.config as ProxyCoreProfileConfig
        form.link = cfg.link ?? ''
        existingNodeOnly.value = !cfg.link
      }
    }
    catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    }
    finally {
      loading.value = false
    }
  },
)

/** 链接实时识别：协议名或错误原因。 */
const linkState = computed<{ protocol: string } | { error: string } | null>(() => {
  const link = form.link.trim()
  if (!link)
    return null
  try {
    return { protocol: parseProxyLink(link).protocol }
  }
  catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
})

function buildConfig(): ProxyProfileConfig | undefined | string {
  if (form.kind === 'core') {
    const link = form.link.trim()
    if (!link)
      return editing.value && existingNodeOnly.value ? undefined : t('proxyProfileDialog.linkRequired')
    if (!linkState.value || 'error' in linkState.value)
      return t('proxyProfileDialog.linkInvalid', { reason: linkState.value && 'error' in linkState.value ? linkState.value.error : '' })
    return { protocol: linkState.value.protocol as ProxyCoreProfileConfig['protocol'], link }
  }
  const server = form.server.trim()
  if (!server)
    return t('proxyProfileDialog.serverRequired')
  return {
    server,
    username: form.username.trim() || null,
    password: form.password || null,
    bypass: form.bypass.trim() || null,
  }
}

async function submit(): Promise<void> {
  if (saving.value || loading.value)
    return
  const name = form.name.trim()
  if (!name) {
    error.value = t('proxyProfileDialog.nameRequired')
    return
  }
  const config = buildConfig()
  if (typeof config === 'string') {
    error.value = config
    return
  }
  saving.value = true
  error.value = null
  try {
    const saved = props.profileId
      ? await store.updateProxyProfile(props.profileId, config ? { name, config } : { name })
      : await store.createProxyProfile({ name, kind: form.kind, config: config!, scope: 'private' })
    emit('saved', saved)
    emit('update:visible', false)
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      class="mb-overlay"
      @click.self="close"
    >
      <div
        ref="dialogRoot"
        class="mb-modal mb-modal--md"
        role="dialog"
        aria-modal="true"
        :aria-label="editing ? t('proxyProfileDialog.editTitle') : t('proxyProfileDialog.createTitle')"
        data-testid="proxy-profile-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ editing ? t('proxyProfileDialog.editTitle') : t('proxyProfileDialog.createTitle') }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('proxyProfileDialog.hint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            :disabled="saving"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <p v-if="error" class="mb-alert mb-alert--danger" role="alert" data-testid="proxy-profile-dialog-error">
              {{ error }}
            </p>

            <label class="mb-field">
              <span class="mb-field-label">{{ t('proxyProfileDialog.name') }}</span>
              <input
                v-model="form.name"
                type="text"
                maxlength="100"
                class="mb-input"
                data-autofocus
                data-testid="proxy-profile-dialog-name"
                :disabled="saving || loading"
              >
            </label>

            <label class="mb-field">
              <span class="mb-field-label">{{ t('proxyProfileDialog.kind') }}</span>
              <select
                v-model="form.kind"
                class="mb-input"
                data-testid="proxy-profile-dialog-kind"
                :disabled="saving || loading || editing"
              >
                <option value="core">{{ t('proxyProfileDialog.kindCore') }}</option>
                <option value="endpoint">{{ t('proxyProfileDialog.kindEndpoint') }}</option>
              </select>
            </label>

            <template v-if="form.kind === 'core'">
              <label class="mb-field">
                <span class="mb-field-label">{{ t('proxyProfileDialog.link') }}</span>
                <textarea
                  v-model="form.link"
                  rows="3"
                  class="mb-input mb-textarea mb-mono"
                  spellcheck="false"
                  :placeholder="existingNodeOnly ? t('proxyProfileDialog.linkKeepNode') : t('proxyProfileDialog.linkPlaceholder')"
                  data-testid="proxy-profile-dialog-link"
                  :disabled="saving || loading"
                />
                <span v-if="linkState && 'protocol' in linkState" class="mb-field-hint" data-testid="proxy-profile-dialog-protocol">
                  {{ t('proxyProfileDialog.detected', { protocol: linkState.protocol }) }}
                </span>
                <span v-else-if="linkState && 'error' in linkState" class="mb-field-hint text-panel-danger">
                  {{ linkState.error }}
                </span>
                <span v-else class="mb-field-hint">{{ t('proxyProfileDialog.linkHint') }}</span>
              </label>
            </template>

            <template v-else>
              <label class="mb-field">
                <span class="mb-field-label">{{ t('browser.config.proxyServer') }}</span>
                <input
                  v-model="form.server"
                  type="text"
                  class="mb-input"
                  :placeholder="t('browser.config.proxyServerPlaceholder')"
                  data-testid="proxy-profile-dialog-server"
                  :disabled="saving || loading"
                >
              </label>
              <div class="mb-field-grid mb-field-grid--2">
                <label class="mb-field">
                  <span class="mb-field-label">{{ t('browser.config.proxyUsername') }}</span>
                  <input v-model="form.username" type="text" class="mb-input" autocomplete="off" :disabled="saving || loading">
                </label>
                <label class="mb-field">
                  <span class="mb-field-label">{{ t('browser.config.proxyPassword') }}</span>
                  <input v-model="form.password" type="password" class="mb-input" autocomplete="new-password" :disabled="saving || loading">
                </label>
              </div>
              <label class="mb-field">
                <span class="mb-field-label">{{ t('browser.config.proxyBypass') }}</span>
                <input
                  v-model="form.bypass"
                  type="text"
                  class="mb-input"
                  :placeholder="t('browser.config.proxyBypassPlaceholder')"
                  :disabled="saving || loading"
                >
              </label>
              <span class="mb-field-hint">{{ t('proxyProfileDialog.endpointHint') }}</span>
            </template>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button type="button" class="mb-btn" :disabled="saving" @click="close">
            {{ t('browser.dialog.cancel') }}
          </button>
          <button
            type="button"
            class="mb-btn mb-btn--primary"
            :disabled="saving || loading"
            data-testid="proxy-profile-dialog-submit"
            @click="submit"
          >
            {{ saving ? t('proxyProfileDialog.saving') : t('proxyProfileDialog.save') }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
