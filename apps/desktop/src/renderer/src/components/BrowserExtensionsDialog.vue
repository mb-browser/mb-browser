<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Browser, BrowserExtensionRiskFlag, BrowserExtensionSummary } from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { useDialogA11y } from '../composables/useDialogA11y'
import { formatDateTime } from '../utils/datetime'

/** 移除后留给用户的反悔窗口；到点才真正调用删除接口。 */
const UNDO_WINDOW_MS = 5000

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

const extensions = ref<BrowserExtensionSummary[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const pendingFile = ref<File | null>(null)
const dialogRoot = ref<HTMLElement | null>(null)

/**
 * 待落库的单条移除：行先从列表消失，计时结束后才真正删除；
 * 同一时刻只保留一条待移除项，新的移除会先把上一条立刻提交。
 */
interface PendingRemoval {
  ext: BrowserExtensionSummary
  index: number
  timer: number
}
const pendingRemoval = ref<PendingRemoval | null>(null)
const undoRemaining = ref(0)
let undoTick: number | undefined

const canManage = () => props.browser?.capabilities.manage === true

function close(): void {
  if (busy.value)
    return
  // 关闭弹窗即视作确认移除，不再保留撤销窗口
  if (pendingRemoval.value)
    void commitPendingRemoval()
  emit('update:visible', false)
}

useDialogA11y(computed(() => props.visible), dialogRoot, close)

function formatTime(iso: string): string {
  return formatDateTime(iso)
}

function formatSize(bytes: number): string {
  if (bytes < 1024)
    return `${bytes} B`
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function riskLabel(flag: BrowserExtensionRiskFlag): string {
  return t(`home.extensions.risk.${flag}`)
}

function permissionSummary(ext: BrowserExtensionSummary): string {
  const items = [...ext.permissions, ...ext.hostPermissions, ...ext.contentScriptMatches]
  return [...new Set(items)].slice(0, 8).join(', ')
}

function reset(): void {
  stopUndoTimers()
  pendingRemoval.value = null
  undoRemaining.value = 0
  extensions.value = []
  loading.value = false
  busy.value = false
  error.value = null
  pendingFile.value = null
}

async function load(): Promise<void> {
  if (!props.browser)
    return
  loading.value = true
  error.value = null
  try {
    extensions.value = await store.listBrowserExtensions(props.browser.id)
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
      void load()
    }
  },
)

function pickFile(): void {
  fileInput.value?.click()
}

function onFileSelected(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  pendingFile.value = file
  input.value = ''
}

async function submitUpload(): Promise<void> {
  const browser = props.browser
  const file = pendingFile.value
  if (!browser || !file || busy.value || !canManage())
    return
  busy.value = true
  error.value = null
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    await store.uploadBrowserExtension(browser.id, bytes)
    pendingFile.value = null
    await load()
    emit('changed')
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    busy.value = false
  }
}

function stopUndoTimers(): void {
  if (pendingRemoval.value)
    window.clearTimeout(pendingRemoval.value.timer)
  if (undoTick !== undefined) {
    window.clearInterval(undoTick)
    undoTick = undefined
  }
}

/** 提交待移除项；teardown 时（离开页面/卸载）只发请求不动 UI 状态。 */
async function commitPendingRemoval(teardown = false): Promise<void> {
  const pending = pendingRemoval.value
  if (!pending)
    return
  stopUndoTimers()
  pendingRemoval.value = null
  undoRemaining.value = 0

  const browser = props.browser
  if (!browser)
    return
  try {
    await store.deleteBrowserExtension(browser.id, pending.ext.id)
    if (!teardown)
      emit('changed')
  }
  catch (e) {
    if (teardown)
      return
    // 删除失败：把这一行放回原位，并说明原因
    const next = [...extensions.value]
    next.splice(Math.min(pending.index, next.length), 0, pending.ext)
    extensions.value = next
    error.value = e instanceof Error ? e.message : String(e)
  }
}

function remove(ext: BrowserExtensionSummary): void {
  const browser = props.browser
  if (!browser || !canManage())
    return
  // 上一条待移除项先落库，保证「撤销」永远只指向最近一次移除
  if (pendingRemoval.value)
    void commitPendingRemoval()

  const index = extensions.value.findIndex(item => item.id === ext.id)
  if (index < 0)
    return
  extensions.value = extensions.value.filter(item => item.id !== ext.id)
  error.value = null

  const timer = window.setTimeout(() => {
    void commitPendingRemoval()
  }, UNDO_WINDOW_MS)
  pendingRemoval.value = { ext, index, timer }
  undoRemaining.value = Math.ceil(UNDO_WINDOW_MS / 1000)
  undoTick = window.setInterval(() => {
    undoRemaining.value = Math.max(0, undoRemaining.value - 1)
  }, 1000)
}

function undoRemove(): void {
  const pending = pendingRemoval.value
  if (!pending)
    return
  stopUndoTimers()
  pendingRemoval.value = null
  undoRemaining.value = 0
  const next = [...extensions.value]
  next.splice(Math.min(pending.index, next.length), 0, pending.ext)
  extensions.value = next
}

// 页面卸载（关窗/刷新）时不让待移除项丢失
function handlePageHide(): void {
  void commitPendingRemoval(true)
}

onMounted(() => window.addEventListener('pagehide', handlePageHide))
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', handlePageHide)
  void commitPendingRemoval(true)
})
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
        :aria-label="t('home.extensions.title', { name: browser?.name ?? '' })"
        data-testid="browser-extensions-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('home.extensions.title', { name: browser?.name ?? '' }) }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('home.extensions.hint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            data-testid="extensions-close"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <p v-if="error" class="mb-alert mb-alert--danger" role="alert" data-testid="extensions-error">
              {{ error }}
            </p>

            <!-- 上传是主操作：放最上面，不埋到长列表之后 -->
            <section class="mb-section">
              <header class="mb-section-head">
                <div class="mb-section-head-main">
                  <h3 class="mb-section-title">
                    <i class="i-carbon-add-alt" aria-hidden="true" />
                    {{ t('home.extensions.uploadTitle') }}
                  </h3>
                  <p class="mb-section-desc">
                    {{ t('home.extensions.uploadHint') }}
                  </p>
                </div>
              </header>

              <div class="mb-section-body">
                <input
                  ref="fileInput"
                  type="file"
                  accept=".zip,application/zip"
                  class="hidden"
                  data-testid="extension-file-input"
                  @change="onFileSelected"
                >
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="mb-btn"
                    :disabled="busy || !canManage()"
                    data-testid="extension-pick-file"
                    @click="pickFile"
                  >
                    <i class="i-carbon-document-add" aria-hidden="true" />
                    <span class="max-w-[16rem] truncate">
                      {{ pendingFile ? pendingFile.name : t('home.extensions.selectFile') }}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="mb-btn mb-btn--primary"
                    :disabled="busy || !canManage() || !pendingFile"
                    data-testid="extension-upload-submit"
                    @click="submitUpload"
                  >
                    {{ busy ? t('home.extensions.uploading') : t('home.extensions.uploadAction') }}
                  </button>
                </div>

                <p class="mb-alert mb-alert--warn mt-3" data-testid="extension-trust-hint">
                  {{ t('home.extensions.trustHint') }}
                </p>
              </div>
            </section>

            <section class="mb-section">
              <header class="mb-section-head">
                <div class="mb-section-head-main">
                  <h3 class="mb-section-title">
                    <i class="i-carbon-catalog" aria-hidden="true" />
                    {{ t('home.extensions.listTitle') }}
                    <span v-if="extensions.length" class="mb-section-badge mb-section-badge--muted">
                      {{ extensions.length }}
                    </span>
                  </h3>
                </div>
              </header>

              <div class="mb-section-body">
                <!-- 移除不立刻落库：给 5 秒撤销窗口，倒计时结束才真正删除 -->
                <div
                  v-if="pendingRemoval"
                  :key="pendingRemoval.ext.id"
                  class="mb-undo mb-3"
                  role="status"
                  aria-live="polite"
                  data-testid="extension-undo-bar"
                >
                  <i class="i-carbon-trash-can" aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate">
                    {{ t('home.extensions.removed', { name: pendingRemoval.ext.name }) }}
                  </span>
                  <span class="mb-undo-count" data-testid="extension-undo-countdown">
                    {{ t('home.extensions.undoCountdown', { seconds: undoRemaining }) }}
                  </span>
                  <button
                    type="button"
                    class="mb-btn mb-btn--sm"
                    data-testid="extension-undo"
                    @click="undoRemove"
                  >
                    {{ t('home.extensions.undo') }}
                  </button>
                </div>

                <div v-if="extensions.length" class="mb-list">
                  <div
                    v-for="ext in extensions"
                    :key="ext.id"
                    class="mb-list-item items-start"
                    :data-testid="`extension-row-${ext.id}`"
                  >
                    <div class="mb-list-main">
                      <p class="mb-list-title truncate">
                        {{ ext.name }}
                        <span class="text-panel-muted">v{{ ext.version }}</span>
                      </p>
                      <p class="mb-list-meta">
                        {{ t('home.extensions.meta', {
                          id: ext.chromiumExtensionId,
                          size: formatSize(ext.sizeBytes),
                          time: formatTime(ext.createdAt),
                        }) }}
                      </p>
                      <div v-if="ext.riskFlags.length" class="mt-1.5 flex flex-wrap gap-1">
                        <span
                          v-for="flag in ext.riskFlags"
                          :key="flag"
                          class="mb-tag mb-tag--warn"
                          :data-testid="`extension-risk-${flag}`"
                        ><i class="i-carbon-warning-alt" aria-hidden="true" /> {{ riskLabel(flag) }}</span>
                      </div>
                      <p
                        v-if="permissionSummary(ext)"
                        class="mb-list-meta truncate"
                        :title="permissionSummary(ext)"
                      >
                        {{ permissionSummary(ext) }}
                      </p>
                    </div>
                    <button
                      type="button"
                      class="mb-btn mb-btn--sm mb-btn--danger"
                      :disabled="busy || !canManage()"
                      :data-testid="`extension-delete-${ext.id}`"
                      @click="remove(ext)"
                    >
                      {{ t('home.extensions.delete') }}
                    </button>
                  </div>
                </div>
                <p v-else-if="!loading" class="mb-field-hint" data-testid="extensions-empty">
                  {{ t('home.extensions.empty') }}
                </p>
              </div>
            </section>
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