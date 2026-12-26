<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Browser, BrowserShareSummary } from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { useDialogA11y } from '../composables/useDialogA11y'
import { formatDateTime } from '../utils/datetime'

const props = defineProps<{
  visible: boolean
  browser: Browser | null
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  changed: []
}>()

const store = useBrowserStore()
const { t } = useI18n()

const shares = ref<BrowserShareSummary[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const shareUsername = ref('')
const transferUsername = ref('')
const pendingTransfer = ref<string | null>(null)
const dialogRoot = ref<HTMLElement | null>(null)

function close(): void {
  if (busy.value)
    return
  emit('update:visible', false)
}

useDialogA11y(computed(() => props.visible), dialogRoot, close)

function formatTime(iso: string): string {
  return formatDateTime(iso)
}

function reset(): void {
  shares.value = []
  loading.value = false
  busy.value = false
  error.value = null
  shareUsername.value = ''
  transferUsername.value = ''
  pendingTransfer.value = null
}

async function loadShares(): Promise<void> {
  if (!props.browser)
    return
  loading.value = true
  error.value = null
  try {
    shares.value = await store.listBrowserShares(props.browser.id)
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    loading.value = false
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open) {
      reset()
      void loadShares()
    }
  },
)

async function submitShare(): Promise<void> {
  const browser = props.browser
  const username = shareUsername.value.trim()
  if (!browser || !username || busy.value)
    return
  busy.value = true
  error.value = null
  try {
    await store.shareBrowser(browser.id, username)
    shareUsername.value = ''
    await loadShares()
    emit('changed')
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    busy.value = false
  }
}

async function revoke(userId: string): Promise<void> {
  const browser = props.browser
  if (!browser || busy.value)
    return
  busy.value = true
  error.value = null
  try {
    await store.unshareBrowser(browser.id, userId)
    await loadShares()
    emit('changed')
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    busy.value = false
  }
}

function requestTransfer(): void {
  const username = transferUsername.value.trim()
  if (!username)
    return
  pendingTransfer.value = username
}

async function confirmTransfer(): Promise<void> {
  const browser = props.browser
  const username = pendingTransfer.value
  if (!browser || !username || busy.value)
    return
  busy.value = true
  error.value = null
  try {
    await store.transferBrowser(browser.id, username)
    emit('changed')
    emit('update:visible', false)
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    busy.value = false
    pendingTransfer.value = null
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
        class="mb-modal mb-modal--content"
        role="dialog"
        aria-modal="true"
        :aria-label="t('home.sharing.title', { name: browser?.name ?? '' })"
        data-testid="browser-sharing-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('home.sharing.title', { name: browser?.name ?? '' }) }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('home.sharing.exactUsernameHint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <p v-if="browser" class="mb-field-hint" style="margin: 0">
              {{ t('home.sharing.owner', { owner: browser.ownerUsername ?? t('home.poolBadge') }) }}
            </p>

            <p v-if="error" class="mb-alert mb-alert--danger">
              {{ error }}
            </p>

            <section class="mb-section">
              <header class="mb-section-head">
                <div class="mb-section-head-main">
                  <h3 class="mb-section-title">
                    <i class="i-carbon-user-multiple" aria-hidden="true" />
                    {{ t('home.sharing.shareTitle') }}
                    <span v-if="shares.length" class="mb-section-badge mb-section-badge--muted">
                      {{ shares.length }}
                    </span>
                  </h3>
                </div>
              </header>

              <div class="mb-section-body">
                <div class="flex gap-2">
                  <input
                    v-model="shareUsername"
                    type="text"
                    class="mb-input flex-1"
                    :placeholder="t('home.sharing.usernamePlaceholder')"
                    data-testid="browser-share-username"
                    data-autofocus
                    :disabled="busy"
                    @keyup.enter="submitShare"
                  >
                  <button
                    type="button"
                    class="mb-btn mb-btn--primary"
                    :disabled="busy || !shareUsername.trim()"
                    data-testid="browser-share-submit"
                    @click="submitShare"
                  >
                    {{ t('home.sharing.shareAction') }}
                  </button>
                </div>

                <div v-if="shares.length" class="mb-list mt-3">
                  <div
                    v-for="share in shares"
                    :key="share.userId"
                    class="mb-list-item"
                  >
                    <div class="mb-list-main">
                      <p class="mb-list-title">
                        {{ share.username }}
                      </p>
                      <p class="mb-list-meta">
                        {{ t('home.sharing.sharedAt', { time: formatTime(share.createdAt) }) }}
                      </p>
                    </div>
                    <button
                      type="button"
                      class="mb-btn mb-btn--sm mb-btn--danger"
                      :disabled="busy"
                      @click="revoke(share.userId)"
                    >
                      {{ t('home.sharing.revoke') }}
                    </button>
                  </div>
                </div>
                <p v-else-if="!loading" class="mb-field-hint mt-3">
                  {{ t('home.sharing.noShares') }}
                </p>
              </div>
            </section>

            <!-- 转交所有权不可逆：收进危险区，默认折叠，避免和「分享」同权重误点 -->
            <details class="mb-disclosure mb-section--danger">
              <summary>
                <i class="i-carbon-chevron-right mb-disclosure-chevron" aria-hidden="true" />
                <span class="flex-1">{{ t('home.sharing.transferTitle') }}</span>
                <span class="mb-section-badge mb-section-badge--muted">
                  {{ t('home.sharing.transferIrreversible') }}
                </span>
              </summary>

              <div class="mb-disclosure-body">
                <p class="mb-field-hint" style="margin: 0">
                  {{ t('home.sharing.transferHint') }}
                </p>
                <div class="flex gap-2">
                  <input
                    v-model="transferUsername"
                    type="text"
                    class="mb-input flex-1"
                    :placeholder="t('home.sharing.usernamePlaceholder')"
                    data-testid="browser-transfer-username"
                    :disabled="busy"
                    @keyup.enter="requestTransfer"
                  >
                  <button
                    type="button"
                    class="mb-btn mb-btn--danger"
                    :disabled="busy || !transferUsername.trim()"
                    data-testid="browser-transfer-submit"
                    @click="requestTransfer"
                  >
                    {{ t('home.sharing.transferAction') }}
                  </button>
                </div>

                <div v-if="pendingTransfer" class="mb-alert mb-alert--warn">
                  <p>{{ t('home.sharing.transferConfirm', { username: pendingTransfer }) }}</p>
                  <div class="mt-2 flex justify-end gap-2">
                    <button
                      type="button"
                      class="mb-btn mb-btn--sm"
                      :disabled="busy"
                      @click="pendingTransfer = null"
                    >
                      {{ t('browser.dialog.cancel') }}
                    </button>
                    <button
                      type="button"
                      class="mb-btn mb-btn--sm mb-btn--danger"
                      :disabled="busy"
                      @click="confirmTransfer"
                    >
                      {{ t('home.sharing.transferConfirmAction') }}
                    </button>
                  </div>
                </div>
              </div>
            </details>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button
            type="button"
            class="mb-btn"
            :disabled="busy"
            @click="close"
          >
            {{ t('browser.dialog.close') }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
