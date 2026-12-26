<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDialogA11y } from '../composables/useDialogA11y'

const props = defineProps<{
  visible: boolean
  browserId: string
  browserName: string
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  exported: []
}>()

const { t } = useI18n()

const dialogRoot = ref<HTMLElement | null>(null)

const dialogVisible = computed({
  get: () => props.visible,
  set: value => emit('update:visible', value),
})

const maxLaunches = ref('10')
const expiresDate = ref('')
const bindMode = ref<'single' | 'none'>('single')
const note = ref('')
const exporting = ref(false)
const dialogError = ref<string | null>(null)
const successPath = ref<string | null>(null)
const successWarnings = ref<string[]>([])

function close(): void {
  if (exporting.value)
    return
  dialogVisible.value = false
}

useDialogA11y(dialogVisible, dialogRoot, close)

/** 用本地日期拼 YYYY-MM-DD：toISOString() 是 UTC，东八区凌晨会得到前一天。 */
function localDateString(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function defaultExpiry(): string {
  const date = new Date()
  date.setFullYear(date.getFullYear() + 1)
  return localDateString(date)
}

/** 所选日期按**本地**当天结束换算成 ISO（不能拼 UTC 23:59，否则西半球会提前过期）。 */
function localEndOfDayIso(value: string): string | null {
  const [y, m, d] = value.split('-').map(Number)
  if (!y || !m || !d)
    return null
  return new Date(y, m - 1, d, 23, 59, 59, 999).toISOString()
}

/** 日期输入框的下限：今天（本地日期）。 */
const minExpiryDate = ref(localDateString(new Date()))

function resetForm(): void {
  maxLaunches.value = '10'
  expiresDate.value = defaultExpiry()
  minExpiryDate.value = localDateString(new Date())
  bindMode.value = 'single'
  note.value = ''
  exporting.value = false
  dialogError.value = null
  successPath.value = null
  successWarnings.value = []
}

watch(
  () => props.visible,
  (open) => {
    if (open)
      resetForm()
  },
)

async function submitExport(): Promise<void> {
  dialogError.value = null
  successPath.value = null
  successWarnings.value = []

  const parsedMax = maxLaunches.value.trim() ? Number.parseInt(maxLaunches.value, 10) : null
  if (parsedMax !== null && (!Number.isFinite(parsedMax) || parsedMax <= 0)) {
    dialogError.value = t('packageExport.maxLaunchesInvalid')
    return
  }
  const expiresAt = expiresDate.value
    ? localEndOfDayIso(expiresDate.value)
    : null
  // 填了日期却解析不出、或手动键入了已过去的日期：报错，不能静默当成「不过期」或交给服务端 400
  if (expiresDate.value && (!expiresAt || Date.parse(expiresAt) <= Date.now())) {
    dialogError.value = t('packageExport.expiresAtInvalid')
    return
  }
  if (parsedMax === null && !expiresAt) {
    dialogError.value = t('packageExport.limitRequired')
    return
  }

  exporting.value = true
  try {
    const response = await window.mbBrowser.exportPackage(props.browserId, {
      maxLaunches: parsedMax,
      expiresAt,
      mode: 'strict',
      bindMode: bindMode.value,
      note: note.value.trim() || null,
    })
    if (!response.ok) {
      // 许可已签发但撤销失败——提示去 Admin 吊销
      const orphaned = response.error.orphanedLicenseId
      throw new Error(orphaned
        ? `${response.error.message}\n${t('packageExport.licenseOrphaned', { id: orphaned })}`
        : response.error.message)
    }
    if (response.data.canceled) {
      dialogVisible.value = false
      return
    }
    successPath.value = response.data.packageRoot
    successWarnings.value = response.data.warnings
    emit('exported')
  }
  catch (err) {
    dialogError.value = err instanceof Error ? err.message : t('packageExport.failed')
  }
  finally {
    exporting.value = false
  }
}

async function revealPackage(): Promise<void> {
  const target = successPath.value
  if (!target)
    return
  dialogError.value = null
  try {
    await window.mbBrowser.showItemInFolder(target)
  }
  catch (err) {
    dialogError.value = err instanceof Error ? err.message : t('packageExport.revealFailed')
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
        :aria-label="t('packageExport.title', { name: browserName })"
        data-testid="browser-export-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('packageExport.title', { name: browserName }) }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('packageExport.hint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            :disabled="exporting"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <p v-if="dialogError" class="mb-alert mb-alert--danger whitespace-pre-line" role="alert">
              {{ dialogError }}
            </p>

            <template v-if="!successPath">
              <section class="mb-section">
                <header class="mb-section-head">
                  <div class="mb-section-head-main">
                    <h3 class="mb-section-title">
                      <i class="i-carbon-time" aria-hidden="true" />
                      {{ t('packageExport.limitsTitle') }}
                    </h3>
                    <p class="mb-section-desc">
                      {{ t('packageExport.limitsHint') }}
                    </p>
                  </div>
                </header>

                <div class="mb-section-body">
                  <div class="mb-field-grid mb-field-grid--2">
                    <label class="mb-field">
                      <span class="mb-field-label">{{ t('packageExport.maxLaunches') }}</span>
                      <input
                        v-model="maxLaunches"
                        type="number"
                        min="1"
                        class="mb-input"
                        data-testid="browser-export-max-launches"
                        data-autofocus
                        :disabled="exporting"
                        :placeholder="t('packageExport.maxLaunchesPlaceholder')"
                      >
                      <span class="mb-field-hint">{{ t('packageExport.maxLaunchesHint') }}</span>
                    </label>

                    <label class="mb-field">
                      <span class="mb-field-label">{{ t('packageExport.expiresAt') }}</span>
                      <input
                        v-model="expiresDate"
                        type="date"
                        :min="minExpiryDate"
                        class="mb-input"
                        data-testid="browser-export-expires-at"
                        :disabled="exporting"
                      >
                      <span class="mb-field-hint">{{ t('packageExport.expiresAtHint') }}</span>
                    </label>
                  </div>
                </div>
              </section>

              <section class="mb-section">
                <header class="mb-section-head">
                  <div class="mb-section-head-main">
                    <h3 class="mb-section-title">
                      <i class="i-carbon-settings-adjust" aria-hidden="true" />
                      {{ t('packageExport.optionsTitle') }}
                    </h3>
                  </div>
                </header>

                <div class="mb-section-body">
                  <label class="mb-field">
                    <span class="mb-field-label">{{ t('packageExport.bindMode') }}</span>
                    <select
                      v-model="bindMode"
                      class="mb-input"
                      data-testid="browser-export-bind-mode"
                      :disabled="exporting"
                    >
                      <option value="single">{{ t('packageExport.bindSingle') }}</option>
                      <option value="none">{{ t('packageExport.bindNone') }}</option>
                    </select>
                  </label>

                  <label class="mb-field mt-3">
                    <span class="mb-field-label">{{ t('packageExport.note') }}</span>
                    <input
                      v-model="note"
                      type="text"
                      class="mb-input"
                      data-testid="browser-export-note"
                      :disabled="exporting"
                      :placeholder="t('packageExport.notePlaceholder')"
                    >
                  </label>
                </div>
              </section>
            </template>

            <div v-else class="mb-empty" role="status" aria-live="polite">
              <span class="mb-empty-icon">
                <i class="i-carbon-checkmark-filled" aria-hidden="true" />
              </span>
              <p class="mb-empty-title">
                {{ t('packageExport.success') }}
              </p>
              <p class="mb-path mt-2" data-testid="browser-export-path">
                {{ successPath }}
              </p>
              <button
                type="button"
                class="mb-btn mb-btn--sm mt-3"
                data-testid="browser-export-reveal"
                @click="revealPackage"
              >
                <i class="i-carbon-folder-open" aria-hidden="true" />
                {{ t('packageExport.reveal') }}
              </button>
              <p v-if="successWarnings.length" class="mb-alert mb-alert--warn mt-3">
                {{ successWarnings.join(' ') }}
              </p>
              <p class="mb-field-hint mt-3">
                {{ t('packageExport.nextStep') }}
              </p>
            </div>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <template v-if="successPath">
            <button
              type="button"
              class="mb-btn mb-btn--primary"
              @click="close"
            >
              {{ t('browser.dialog.close') }}
            </button>
          </template>
          <template v-else>
            <button
              type="button"
              class="mb-btn"
              :disabled="exporting"
              @click="close"
            >
              {{ t('browser.dialog.cancel') }}
            </button>
            <button
              type="button"
              data-testid="browser-export-submit"
              class="mb-btn mb-btn--primary"
              :disabled="exporting"
              @click="submitExport"
            >
              {{ exporting ? t('packageExport.exporting') : t('packageExport.submit') }}
            </button>
          </template>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
