<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Browser, BrowserPlatform } from '@mb-browser/shared'
import { BROWSER_PLATFORMS } from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { useDialogA11y } from '../composables/useDialogA11y'

const props = defineProps<{
  visible: boolean
  browserId: string
  browserName: string
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  cloned: [browser: Browser]
}>()

const store = useBrowserStore()
const { t } = useI18n()

const name = ref('')
const targetPlatform = ref<BrowserPlatform>('darwin')
const dialogError = ref<string | null>(null)
const dialogRoot = ref<HTMLElement | null>(null)

const dialogVisible = computed({
  get: () => props.visible,
  set: value => emit('update:visible', value),
})

const inputClass = 'mb-input'

const platformOptions: { value: BrowserPlatform, labelKey: string }[] = [
  { value: 'darwin', labelKey: 'browser.clone.platformMac' },
  { value: 'linux', labelKey: 'browser.clone.platformLinux' },
  { value: 'win32', labelKey: 'browser.clone.platformWin' },
]

function defaultPlatform(): BrowserPlatform {
  const ua = navigator.userAgent
  if (/Linux/i.test(ua) && !/Android/i.test(ua))
    return 'linux'
  if (/Windows/i.test(ua))
    return 'win32'
  return 'darwin'
}

function close(): void {
  if (store.cloning)
    return
  dialogVisible.value = false
}

useDialogA11y(dialogVisible, dialogRoot, close)

function resetForm(): void {
  name.value = t('browser.clone.defaultName', { name: props.browserName })
  targetPlatform.value = defaultPlatform()
  dialogError.value = null
}

watch(
  () => props.visible,
  (open) => {
    if (open)
      resetForm()
  },
)

async function submitClone(): Promise<void> {
  if (store.cloning)
    return
  dialogError.value = null
  try {
    const trimmed = name.value.trim()
    const platform = BROWSER_PLATFORMS.includes(targetPlatform.value)
      ? targetPlatform.value
      : defaultPlatform()
    const browser = await store.cloneBrowser(
      props.browserId,
      trimmed || undefined,
      platform,
    )
    emit('cloned', browser)
    dialogVisible.value = false
  }
  catch (err) {
    dialogError.value = err instanceof Error ? err.message : t('browser.clone.failed')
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
        :aria-label="t('browser.clone.title', { name: browserName })"
        data-testid="browser-clone-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('browser.clone.title', { name: browserName }) }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('browser.clone.hint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            :disabled="store.cloning"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <label class="mb-field">
              <span class="mb-field-label">{{ t('browser.clone.name') }}</span>
              <input
                v-model="name"
                type="text"
                :class="inputClass"
                :placeholder="t('browser.clone.namePlaceholder')"
                data-autofocus
                :disabled="store.cloning"
                @keydown.enter.prevent="submitClone"
              >
            </label>

            <label class="mb-field">
              <span class="mb-field-label">{{ t('browser.clone.targetPlatform') }}</span>
              <select
                v-model="targetPlatform"
                class="mb-input"
                data-testid="browser-clone-platform"
                :disabled="store.cloning"
              >
                <option
                  v-for="opt in platformOptions"
                  :key="opt.value"
                  :value="opt.value"
                >
                  {{ t(opt.labelKey) }}
                </option>
              </select>
              <span class="mb-field-hint">{{ t('browser.clone.platformHint') }}</span>
            </label>

            <p v-if="dialogError" class="mb-alert mb-alert--danger" role="alert">
              {{ dialogError }}
            </p>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button
            type="button"
            class="mb-btn"
            :disabled="store.cloning"
            @click="close"
          >
            {{ t('browser.dialog.cancel') }}
          </button>
          <button
            type="button"
            data-testid="browser-clone-submit"
            class="mb-btn mb-btn--primary"
            :disabled="store.cloning"
            @click="submitClone"
          >
            {{ store.cloning ? t('browser.clone.cloning') : t('home.clone') }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>