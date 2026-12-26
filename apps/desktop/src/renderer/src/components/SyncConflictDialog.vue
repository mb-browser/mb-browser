<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDialogA11y } from '../composables/useDialogA11y'

const props = defineProps<{
  visible: boolean
  browserName: string
  localVersion: string | null
  headVersion: string
  changedFiles: number
  uploadBytes: number
  busy?: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  'choice': [choice: 'cloud' | 'local' | 'fork']
}>()

const { t } = useI18n()
const dialogRoot = ref<HTMLElement | null>(null)

const dialogVisible = computed({
  get: () => props.visible,
  set: value => emit('update:visible', value),
})

function pick(choice: 'cloud' | 'local' | 'fork'): void {
  if (props.busy)
    return
  emit('choice', choice)
}

function close(): void {
  if (props.busy)
    return
  dialogVisible.value = false
}

useDialogA11y(dialogVisible, dialogRoot, close)

const uploadSize = computed(() => {
  if (props.uploadBytes < 1024)
    return `${props.uploadBytes} B`
  if (props.uploadBytes < 1024 * 1024)
    return `${(props.uploadBytes / 1024).toFixed(1)} KB`
  return `${(props.uploadBytes / 1024 / 1024).toFixed(1)} MB`
})

const changedText = computed(() => t('sync.conflict.changed', {
  count: props.changedFiles,
  size: uploadSize.value,
}, props.changedFiles))

function shortVersion(value: string | null): string {
  if (!value)
    return t('sync.conflict.localVersionUnknown')
  if (value.length <= 18)
    return value
  return `${value.slice(0, 8)}…${value.slice(-8)}`
}
</script>

<template>
  <Teleport to="body">
    <div v-if="dialogVisible" class="mb-overlay" @click.self="close">
      <div
        ref="dialogRoot"
        class="mb-modal mb-modal--md"
        role="dialog"
        aria-modal="true"
        :aria-label="t('sync.conflict.title', { name: browserName })"
        data-testid="sync-conflict-dialog"
        @click.stop
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title">
              {{ t('sync.conflict.title', { name: browserName }) }}
            </h2>
            <p class="mb-modal-sub">
              {{ t('sync.conflict.body') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('sync.conflict.cancel')"
            :title="t('sync.conflict.cancel')"
            :disabled="busy"
            @click="close"
          >
            <i class="i-carbon-close" aria-hidden="true" />
          </button>
        </header>

        <div class="mb-modal-body">
          <div class="mb-form">
            <dl class="mb-kv">
              <dt>{{ t('sync.conflict.localVersion') }}</dt>
              <dd class="font-mono" :title="localVersion ?? ''">
                {{ shortVersion(localVersion) }}
              </dd>
              <dt>{{ t('sync.conflict.cloudVersion') }}</dt>
              <dd class="font-mono" :title="headVersion">
                {{ shortVersion(headVersion) }}
              </dd>
              <dt>{{ t('sync.conflict.changedLabel') }}</dt>
              <dd>{{ changedText }}</dd>
            </dl>

            <div class="mb-choice-list">
              <button
                type="button"
                class="mb-choice"
                :disabled="busy"
                data-testid="sync-conflict-keep-cloud"
                @click="pick('cloud')"
              >
                <span class="mb-choice-title">{{ t('sync.conflict.keepCloud') }}</span>
                <span class="mb-choice-desc">{{ t('sync.conflict.keepCloudHint') }}</span>
              </button>
              <button
                type="button"
                class="mb-choice"
                :disabled="busy"
                data-testid="sync-conflict-keep-local"
                @click="pick('local')"
              >
                <span class="mb-choice-title">{{ t('sync.conflict.keepLocal') }}</span>
                <span class="mb-choice-desc">{{ t('sync.conflict.keepLocalHint') }}</span>
              </button>
              <button
                type="button"
                class="mb-choice mb-choice--primary"
                :disabled="busy"
                data-testid="sync-conflict-fork"
                @click="pick('fork')"
              >
                <span class="mb-choice-title">{{ t('sync.conflict.fork') }}</span>
                <span class="mb-choice-desc">{{ t('sync.conflict.forkHint') }}</span>
              </button>
            </div>
          </div>
        </div>

        <footer class="mb-modal-foot justify-end">
          <button type="button" class="mb-btn" :disabled="busy" @click="close">
            {{ t('sync.conflict.cancel') }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
