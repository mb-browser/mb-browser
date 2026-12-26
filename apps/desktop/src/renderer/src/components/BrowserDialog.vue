<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Browser } from '@mb-browser/shared'
import BrowserConfigPanel from './BrowserConfigPanel.vue'
import BrowserMetadataPanel from './BrowserMetadataPanel.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { useDialogA11y } from '../composables/useDialogA11y'
import { useBrowserStore } from '../stores/browser'

const props = defineProps<{
  visible: boolean
  mode: 'create' | 'edit'
  browserId?: string | null
  browserName?: string
  disabled?: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  saved: [browser?: Browser]
}>()

const store = useBrowserStore()
const { t } = useI18n()

const activeTab = ref<'config' | 'metadata'>('config')
const name = ref('')
const nameError = ref<string | null>(null)
const saving = ref(false)
const dialogError = ref<string | null>(null)
const dialogRoot = ref<HTMLElement | null>(null)
/** 创建已成功但配置未保存时保留 ID，重试不得再次创建。 */
const createdBrowserId = ref<string | null>(null)
const deletingIncomplete = ref(false)
/** 需要二次确认的动作：关闭未完成的创建 / 删除未完成的 Browser（用应用内 ConfirmDialog，不再用 window.confirm） */
const pendingConfirm = ref<'close-partial' | 'delete-partial' | null>(null)
const configDirty = ref(false)
const metadataDirty = ref(false)
const configPanelRef = ref<InstanceType<typeof BrowserConfigPanel> | null>(null)
const metadataPanelRef = ref<InstanceType<typeof BrowserMetadataPanel> | null>(null)

const title = computed(() =>
  props.mode === 'create'
    ? t('browser.dialog.createTitle')
    : t('browser.dialog.editTitle', { name: props.browserName ?? props.browserId ?? '' }),
)

const subtitle = computed(() =>
  props.mode === 'create'
    ? t('browser.dialog.subCreate')
    : t('browser.dialog.subEdit'),
)

const inputClass = 'mb-input'

function close(): void {
  if (createdBrowserId.value) {
    pendingConfirm.value = 'close-partial'
    return
  }
  emit('update:visible', false)
}

/** 确认框打开期间暂停主弹窗的焦点陷阱，避免两层弹窗抢 Tab / Esc */
useDialogA11y(computed(() => props.visible && !pendingConfirm.value), dialogRoot, close)

function onConfirmVisible(open: boolean): void {
  if (!open)
    pendingConfirm.value = null
}

function handleConfirmAction(): void {
  const action = pendingConfirm.value
  if (action === 'close-partial')
    emit('update:visible', false)
  else if (action === 'delete-partial')
    void deleteIncomplete()
}

/**
 * 弹窗高度跟随当前 tab 的内容：配置 tab 长到上限后由 body 滚动，
 * 元数据 tab 短就收回来，不留大片空白；切换时带高度过渡。
 * 上下限直接读 CSS（.mb-modal--form 的 min-height / max-height），
 * 不在 JS 里重复写死 rem 像素值（根字号是 14px 不是 16px）。
 */
const bodyRef = ref<HTMLElement | null>(null)
const formRef = ref<HTMLElement | null>(null)
let formResizeObserver: ResizeObserver | null = null

function fitModalHeight(animate: boolean): void {
  const modal = dialogRoot.value
  const body = bodyRef.value
  if (!modal || !body)
    return
  const modalStyle = window.getComputedStyle(modal)
  const cssMax = Number.parseFloat(modalStyle.maxHeight)
  const cssMin = Number.parseFloat(modalStyle.minHeight)
  const maxHeight = Number.isFinite(cssMax) ? cssMax : window.innerHeight * 0.88
  const minHeight = Number.isFinite(cssMin) ? cssMin : 0
  const bodyStyle = window.getComputedStyle(body)
  const bodyPadding = Number.parseFloat(bodyStyle.paddingTop) + Number.parseFloat(bodyStyle.paddingBottom)
  // 内容高度取 .mb-form 自身高度（scrollHeight 会被当前偏高的 body 撑大，无法收缩）
  const contentHeight = (formRef.value?.offsetHeight ?? 0) + bodyPadding
  // 头部 + tabs + footer 的固定开销
  const chrome = modal.offsetHeight - body.offsetHeight
  const target = Math.round(Math.min(maxHeight, Math.max(minHeight, chrome + contentHeight)))
  if (Math.abs(modal.getBoundingClientRect().height - target) < 1)
    return
  if (animate) {
    modal.style.height = `${target}px`
    return
  }
  modal.classList.add('mb-modal--instant')
  modal.style.height = `${target}px`
  void modal.offsetHeight
  modal.classList.remove('mb-modal--instant')
}

function observeFormHeight(): void {
  formResizeObserver?.disconnect()
  formResizeObserver = null
  if (!formRef.value)
    return
  // 字段增减（错误提示、折叠展开、异步加载完面板）都会改变内容高度
  formResizeObserver = new ResizeObserver(() => fitModalHeight(true))
  formResizeObserver.observe(formRef.value)
}

function handleWindowResize(): void {
  fitModalHeight(false)
}

function syncModalHeight(): void {
  if (!props.visible)
    return
  void nextTick(() => {
    observeFormHeight()
    fitModalHeight(false)
  })
}

watch(
  () => props.visible,
  (open) => {
    if (open) {
      resetForm()
      if (props.mode === 'edit')
        name.value = props.browserName ?? ''
    }
    else {
      formResizeObserver?.disconnect()
      formResizeObserver = null
    }
    syncModalHeight()
  },
)

watch(activeTab, () => {
  void nextTick(() => {
    // 切 tab 后回到顶部，避免顺着上一个 tab 的滚动位置落在半截
    if (bodyRef.value)
      bodyRef.value.scrollTop = 0
    fitModalHeight(true)
  })
})

onMounted(() => {
  window.addEventListener('resize', handleWindowResize)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleWindowResize)
  formResizeObserver?.disconnect()
  formResizeObserver = null
})

function resetForm(): void {
  activeTab.value = 'config'
  name.value = ''
  nameError.value = null
  dialogError.value = null
  saving.value = false
  createdBrowserId.value = null
  deletingIncomplete.value = false
  pendingConfirm.value = null
  configDirty.value = false
  metadataDirty.value = false
}

watch(name, () => {
  if (nameError.value)
    nameError.value = null
})

async function handleSave(): Promise<void> {
  dialogError.value = null

  if (props.mode === 'create' && !createdBrowserId.value) {
    const trimmed = name.value.trim()
    if (!trimmed) {
      nameError.value = t('browser.dialog.nameRequired')
      activeTab.value = 'config'
      return
    }
  }

  // 配置面板自带前置校验（如视口尺寸），先拦一次再取 payload
  const invalid = configPanelRef.value?.validate?.()
  if (invalid) {
    dialogError.value = invalid
    activeTab.value = 'config'
    return
  }

  const configPayload = configPanelRef.value?.buildPayload()
  const metadataPayload = metadataPanelRef.value?.buildPayload()
  if (!configPayload || !metadataPayload) {
    dialogError.value = t('browser.dialog.formNotReady')
    return
  }

  saving.value = true
  try {
    let browserId = createdBrowserId.value ?? props.browserId ?? null

    if (props.mode === 'create' && !browserId) {
      const trimmed = name.value.trim()
      const created = await window.mbBrowser.createBrowser(trimmed)
      browserId = created.id
      createdBrowserId.value = created.id
      // 创建成功后先让列表可见；即使后续配置失败，用户也能看到这个半成品。
      await store.refresh({ clearError: false, silent: true })
    }

    if (!browserId || !window.mbBrowser)
      throw new Error(t('browser.dialog.saveFailed'))

    await window.mbBrowser.updateBrowserConfig(browserId, configPayload)
    await window.mbBrowser.updateBrowserMetadata(browserId, metadataPayload)

    createdBrowserId.value = null
    await store.refresh({ clearError: false, silent: true })
    const saved = store.browsers.find(b => b.id === browserId)
    emit('saved', saved)
    close()
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    dialogError.value = createdBrowserId.value
      ? `${t('browser.dialog.partialCreated')} ${message}`
      : message
    if (createdBrowserId.value)
      await store.refresh({ clearError: false, silent: true }).catch(() => {})
  }
  finally {
    saving.value = false
  }
}

function askDeleteIncomplete(): void {
  if (!createdBrowserId.value || deletingIncomplete.value)
    return
  pendingConfirm.value = 'delete-partial'
}

async function deleteIncomplete(): Promise<void> {
  const browserId = createdBrowserId.value
  if (!browserId || deletingIncomplete.value)
    return
  deletingIncomplete.value = true
  try {
    const result = await window.mbBrowser.deleteBrowser(browserId)
    if (!result.ok) {
      dialogError.value = result.error.message
      return
    }
    createdBrowserId.value = null
    await store.refresh({ clearError: false, silent: true })
    emit('update:visible', false)
  }
  catch (err) {
    dialogError.value = err instanceof Error ? err.message : String(err)
  }
  finally {
    deletingIncomplete.value = false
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
        class="mb-modal mb-modal--form"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        :data-testid="mode === 'create' ? 'browser-create-dialog' : 'browser-edit-dialog'"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ title }}
            </h2>
            <p class="mb-modal-sub">
              {{ subtitle }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            data-testid="browser-dialog-close"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-tabbar">
          <div class="mb-tabs" role="tablist" :aria-label="title">
            <button
              type="button"
              role="tab"
              data-testid="browser-tab-config"
              class="mb-tab"
              :aria-selected="activeTab === 'config'"
              @click="activeTab = 'config'"
            >
              {{ t('browser.tabs.config') }}
              <span
                v-if="mode === 'edit' && configDirty"
                class="mb-tab-dot"
                :title="t('browser.dialog.unsaved')"
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              role="tab"
              data-testid="browser-tab-metadata"
              class="mb-tab"
              :aria-selected="activeTab === 'metadata'"
              @click="activeTab = 'metadata'"
            >
              {{ t('browser.tabs.metadata') }}
              <span
                v-if="mode === 'edit' && metadataDirty"
                class="mb-tab-dot"
                :title="t('browser.dialog.unsaved')"
                aria-hidden="true"
              />
            </button>
          </div>
        </div>

        <div ref="bodyRef" class="mb-modal-body">
          <div ref="formRef" class="mb-form">
            <label v-if="mode === 'create'" class="mb-field">
              <span class="mb-field-label">
                {{ t('browser.dialog.name') }}
                <span class="mb-field-req" aria-hidden="true">*</span>
              </span>
              <input
                v-model="name"
                type="text"
                data-testid="browser-create-name"
                data-autofocus
                :placeholder="t('browser.dialog.namePlaceholder')"
                :class="inputClass"
                required
                aria-required="true"
                :aria-invalid="Boolean(nameError)"
                :disabled="!!createdBrowserId"
              >
              <span v-if="nameError" class="mb-field-error" role="alert">
                {{ nameError }}
              </span>
            </label>

            <BrowserConfigPanel
              v-show="activeTab === 'config'"
              ref="configPanelRef"
              :browser-id="mode === 'edit' ? (browserId ?? null) : null"
              :disabled="disabled"
              :show-audit="false"
              embedded
              @dirty="configDirty = $event"
            />
            <BrowserMetadataPanel
              v-show="activeTab === 'metadata'"
              ref="metadataPanelRef"
              :browser-id="mode === 'edit' ? (browserId ?? null) : null"
              :disabled="disabled"
              :show-audit="false"
              embedded
              @dirty="metadataDirty = $event"
            />

            <p v-if="dialogError" class="mb-alert mb-alert--danger" data-testid="browser-dialog-error">
              {{ dialogError }}
            </p>
            <p v-if="createdBrowserId" class="mb-alert mb-alert--warn" data-testid="browser-dialog-partial">
              {{ t('browser.dialog.partialHint') }}
            </p>
          </div>
        </div>

        <footer class="mb-modal-foot">
          <button
            v-if="createdBrowserId"
            type="button"
            class="mb-btn mb-btn--sm mb-btn--danger mr-auto"
            data-testid="browser-dialog-delete-partial"
            :disabled="saving || deletingIncomplete"
            @click="askDeleteIncomplete"
          >
            {{ t('browser.dialog.deletePartial') }}
          </button>
          <button
            type="button"
            class="mb-btn"
            :disabled="saving || deletingIncomplete"
            @click="close"
          >
            {{ t('browser.dialog.cancel') }}
          </button>
          <button
            type="button"
            data-testid="browser-dialog-save"
            class="mb-btn mb-btn--primary"
            :disabled="saving || deletingIncomplete || disabled"
            @click="handleSave"
          >
            {{ saving
              ? t('browser.dialog.saving')
              : createdBrowserId
                ? t('browser.dialog.retrySave')
                : t('browser.dialog.save') }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 二次确认：与其余弹窗同一套 ConfirmDialog（暗色 / 键盘焦点 / 测试钩子一致） -->
    <ConfirmDialog
      :visible="pendingConfirm === 'close-partial'"
      :title="t('browser.dialog.partialCloseTitle')"
      :body="t('browser.dialog.partialCloseConfirm')"
      :confirm-label="t('browser.dialog.partialCloseAction')"
      :cancel-label="t('browser.dialog.cancel')"
      @update:visible="onConfirmVisible"
      @confirm="handleConfirmAction"
    />
    <ConfirmDialog
      :visible="pendingConfirm === 'delete-partial'"
      :title="t('browser.dialog.partialDeleteTitle')"
      :body="t('browser.dialog.partialDeleteConfirm')"
      :confirm-label="t('browser.dialog.partialDeleteAction')"
      :cancel-label="t('browser.dialog.cancel')"
      danger
      @update:visible="onConfirmVisible"
      @confirm="handleConfirmAction"
    />
  </Teleport>
</template>
