<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminMessageKind, Browser } from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { useDialogA11y } from '../composables/useDialogA11y'

const MAX_BODY_LENGTH = 2000

const props = defineProps<{
  visible: boolean
  browser: Browser | null
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  sent: []
}>()

const store = useBrowserStore()
const { t } = useI18n()

const kind = ref<AdminMessageKind>('edit')
const body = ref('')
const sending = ref(false)
const error = ref<string | null>(null)
const dialogRoot = ref<HTMLElement | null>(null)

function close(): void {
  if (sending.value)
    return
  emit('update:visible', false)
}

useDialogA11y(computed(() => props.visible), dialogRoot, close)

watch(
  () => props.visible,
  (open) => {
    if (open) {
      kind.value = 'edit'
      body.value = ''
      sending.value = false
      error.value = null
    }
  },
)

async function submit(): Promise<void> {
  const browser = props.browser
  const text = body.value.trim()
  if (!browser || !text || sending.value)
    return
  sending.value = true
  error.value = null
  try {
    await store.messageAdmin(browser.id, { kind: kind.value, body: text })
    emit('sent')
    emit('update:visible', false)
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  finally {
    sending.value = false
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
        :aria-label="t('home.message.title', { name: browser?.name ?? '' })"
        data-testid="browser-message-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('home.message.title', { name: browser?.name ?? '' }) }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('home.message.hint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
            :disabled="sending"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <p v-if="error" class="mb-alert mb-alert--danger" role="alert">
              {{ error }}
            </p>

            <label class="mb-field">
              <span class="mb-field-label">{{ t('home.message.kind') }}</span>
              <select
                v-model="kind"
                class="mb-input"
                data-testid="browser-message-kind"
                :disabled="sending"
              >
                <option value="edit">{{ t('home.message.kindEdit') }}</option>
                <option value="delete">{{ t('home.message.kindDelete') }}</option>
                <option value="assign">{{ t('home.message.kindAssign') }}</option>
                <option value="other">{{ t('home.message.kindOther') }}</option>
              </select>
            </label>

            <label class="mb-field">
              <span class="mb-field-label-row">
                <span class="mb-field-label">{{ t('home.message.body') }}</span>
                <span class="mb-counter">{{ body.length }} / {{ MAX_BODY_LENGTH }}</span>
              </span>
              <textarea
                v-model="body"
                rows="5"
                :maxlength="MAX_BODY_LENGTH"
                class="mb-input mb-textarea"
                :placeholder="t('home.message.bodyPlaceholder')"
                data-testid="browser-message-body"
                data-autofocus
                :disabled="sending"
                @keydown.ctrl.enter.prevent="submit"
              />
              <span class="mb-field-hint">{{ t('home.message.submitHint') }}</span>
            </label>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button
            type="button"
            class="mb-btn"
            :disabled="sending"
            @click="close"
          >
            {{ t('browser.dialog.cancel') }}
          </button>
          <button
            type="button"
            class="mb-btn mb-btn--primary"
            :disabled="sending || !body.trim()"
            data-testid="browser-message-submit"
            @click="submit"
          >
            {{ sending ? t('home.message.sending') : t('home.message.send') }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>