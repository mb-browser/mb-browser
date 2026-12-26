<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDialogA11y } from '../composables/useDialogA11y'

export interface BrowserActionItem {
  key: string
  label: string
  hint?: string
  danger?: boolean
  disabled?: boolean
}

const props = defineProps<{
  visible: boolean
  title: string
  hint?: string
  actions: BrowserActionItem[]
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  select: [key: string]
}>()

const { t } = useI18n()
const dialogRoot = ref<HTMLElement | null>(null)
const visibleRef = computed(() => props.visible)

function close(): void {
  emit('update:visible', false)
}

useDialogA11y(visibleRef, dialogRoot, close)

function pick(action: BrowserActionItem): void {
  if (action.disabled)
    return
  emit('select', action.key)
}
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="mb-overlay" @click.self="close">
      <div
        ref="dialogRoot"
        class="mb-modal mb-modal--md"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        data-testid="browser-actions-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ title }}
            </h2>
            <p v-if="hint" class="mb-modal-sub">
              {{ hint }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('common.dismiss')"
            :title="t('common.dismiss')"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-choice-list">
            <button
              v-for="action in actions"
              :key="action.key"
              type="button"
              class="mb-choice"
              :class="{ 'mb-choice--danger': action.danger }"
              :data-testid="`browser-action-${action.key}`"
              :disabled="action.disabled"
              @click="pick(action)"
            >
              <span class="mb-choice-title">{{ action.label }}</span>
              <span v-if="action.hint" class="mb-choice-desc">{{ action.hint }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>