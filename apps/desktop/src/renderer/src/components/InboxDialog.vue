<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminMessageKind, UserInboxMessage } from '@mb-browser/shared'
import { useInboxStore } from '../stores/inbox'
import { useDialogA11y } from '../composables/useDialogA11y'
import { formatDateTime } from '../utils/datetime'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const store = useInboxStore()
const { t } = useI18n()
const error = ref<string | null>(null)
const dialogRoot = ref<HTMLElement | null>(null)

const dialogOpen = computed(() => props.open)

function close(): void {
  emit('update:open', false)
}

useDialogA11y(dialogOpen, dialogRoot, close)

function kindLabel(kind: AdminMessageKind): string {
  const keys: Record<AdminMessageKind, string> = {
    delete: 'home.message.kindDelete',
    edit: 'home.message.kindEdit',
    assign: 'home.message.kindAssign',
    other: 'home.message.kindOther',
  }
  return t(keys[kind])
}

function statusLabel(status: UserInboxMessage['status']): string {
  return t(`inbox.status.${status}` as const)
}

function formatTime(iso: string | null): string {
  if (!iso)
    return t('inbox.emDash')
  return formatDateTime(iso)
}

async function loadInbox(): Promise<void> {
  error.value = null
  try {
    await store.load()
    await store.markRead()
  }
  catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

watch(
  () => props.open,
  (open) => {
    if (open)
      void loadInbox()
  },
)
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="mb-overlay"
      @click.self="close"
    >
      <div
        ref="dialogRoot"
        class="mb-modal mb-modal--lg"
        role="dialog"
        aria-modal="true"
        :aria-label="t('inbox.title')"
        data-testid="user-inbox-dialog"
      >
        <header class="mb-modal-head">
          <div class="mb-modal-head-main">
            <h2 class="mb-modal-title flex items-center gap-2">
              {{ t('inbox.title') }}
              <span v-if="store.messages.length" class="mb-section-badge mb-section-badge--muted">
                {{ store.messages.length }}
              </span>
            </h2>
            <p class="mb-modal-sub">
              {{ t('inbox.hint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            :aria-label="t('inbox.refresh')"
            :title="t('inbox.refresh')"
            :disabled="store.loading"
            data-testid="inbox-refresh"
            @click="loadInbox"
          >
            <i class="i-carbon-renew" :class="{ 'animate-spin': store.loading }" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="mb-icon-btn mb-icon-btn--sm"
            data-testid="inbox-close"
            :aria-label="t('browser.dialog.close')"
            :title="t('browser.dialog.close')"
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

            <div v-if="store.loading && !store.messages.length" class="mb-empty" role="status">
              <span class="mb-empty-icon">
                <i class="i-carbon-renew animate-spin" aria-hidden="true" />
              </span>
              <p class="mb-empty-title">
                {{ t('inbox.loading') }}
              </p>
            </div>

            <div v-else-if="!store.messages.length" class="mb-empty">
              <span class="mb-empty-icon">
                <!-- carbon 图标集没有 inbox：用 email（收件箱语义）避免 unocss 运行期取图失败 -->
                <i class="i-carbon-email" aria-hidden="true" />
              </span>
              <p class="mb-empty-title">
                {{ t('inbox.empty') }}
              </p>
            </div>

            <ul v-else class="mb-message-list">
              <li
                v-for="message in store.messages"
                :key="message.id"
                class="mb-message"
                :class="{ 'mb-message--unread': message.unread }"
                :data-testid="`inbox-message-${message.id}`"
              >
                <div class="mb-message-head">
                  <span class="mb-tag">{{ kindLabel(message.kind) }}</span>
                  <span class="mb-message-browser" :title="message.browserName">
                    {{ message.browserName }}
                  </span>
                  <span v-if="message.unread" class="mb-status mb-status--accent">
                    {{ t('inbox.newReply') }}
                  </span>
                  <span class="mb-message-time">
                    {{ t('inbox.sentAt', { time: formatTime(message.createdAt) }) }}
                  </span>
                </div>

                <p class="mb-message-body">
                  {{ message.body }}
                </p>

                <div class="mb-message-reply">
                  <p class="mb-message-reply-label">
                    <i class="i-carbon-reply" aria-hidden="true" />
                    {{ t('inbox.replyFromAdmin') }}
                  </p>
                  <p v-if="message.replyBody" class="mb-message-reply-body">
                    {{ message.replyBody }}
                  </p>
                  <p v-else class="mb-message-reply-meta">
                    {{ t('inbox.noReply') }}
                  </p>
                  <p v-if="message.repliedAt" class="mb-message-reply-meta">
                    {{ t('inbox.repliedAt', { time: formatTime(message.repliedAt) }) }}
                  </p>
                </div>

                <div class="mb-message-foot">
                  <span class="mb-message-status" :class="`mb-message-status--${message.status}`">
                    <span class="mb-message-status-dot" aria-hidden="true" />
                    {{ statusLabel(message.status) }}
                  </span>
                </div>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>