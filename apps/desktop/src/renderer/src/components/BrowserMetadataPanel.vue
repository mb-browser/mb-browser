<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  BrowserGroupSummary,
  BrowserMetadataAuditEntry,
  BrowserMetadataPublic,
  BrowserTagSummary,
  UpdateBrowserMetadataInput,
} from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { useTheme } from '../composables/useTheme'
import { deriveTagTextColor } from '../utils/color'
import { formatDateTime } from '../utils/datetime'

const props = defineProps<{
  browserId?: string | null
  disabled?: boolean
  showAudit?: boolean
  embedded?: boolean
}>()

const emit = defineEmits<{
  /** 表单是否与加载时的快照不同，供弹窗在 tab 上标脏点 */
  dirty: [value: boolean]
}>()

const store = useBrowserStore()
const { isDark } = useTheme()
const { t } = useI18n()

/** 标签色点：和首页 chip 同一套派生，纯白 / 浅黄这类颜色不会在卡片上消失 */
function tagDotStyle(color: string): Record<string, string> {
  return { backgroundColor: deriveTagTextColor(color, isDark.value) ?? color }
}

const loading = ref(false)
const saving = ref(false)
const auditLoading = ref(false)
const panelError = ref<string | null>(null)
const saveMessage = ref<string | null>(null)
const loaded = ref<BrowserMetadataPublic | null>(null)
const auditEntries = ref<BrowserMetadataAuditEntry[]>([])
const tagOptions = ref<BrowserTagSummary[]>([])
const groupOptions = ref<BrowserGroupSummary[]>([])
const notes = ref('')
const selectedTagIds = ref<string[]>([])
const selectedGroupId = ref<string | null>(null)
const dirty = ref(false)

const inputClass = 'mb-input'

const selectedCount = computed(() => selectedTagIds.value.length)

function metadataSnapshot(): string {
  return JSON.stringify([notes.value, selectedTagIds.value, selectedGroupId.value])
}

let baselineSnapshot = metadataSnapshot()

function syncDirty(): void {
  const next = metadataSnapshot() !== baselineSnapshot
  if (next === dirty.value)
    return
  dirty.value = next
  emit('dirty', next)
}

function markClean(): void {
  baselineSnapshot = metadataSnapshot()
  if (dirty.value) {
    dirty.value = false
    emit('dirty', false)
  }
}

function buildPayload(): UpdateBrowserMetadataInput {
  return {
    notes: notes.value.trim() || null,
    tagIds: [...selectedTagIds.value],
    groupId: selectedGroupId.value,
  }
}

async function loadOptions(): Promise<void> {
  if (!window.mbBrowser?.listBrowserTags || !window.mbBrowser.listBrowserGroups)
    return
  try {
    const [tags, groups] = await Promise.all([
      window.mbBrowser.listBrowserTags(),
      window.mbBrowser.listBrowserGroups(),
    ])
    tagOptions.value = tags
    groupOptions.value = groups
  }
  catch {
    tagOptions.value = []
    groupOptions.value = []
  }
}

function resetForm(): void {
  loaded.value = null
  auditEntries.value = []
  notes.value = ''
  selectedTagIds.value = []
  selectedGroupId.value = null
  markClean()
}

async function loadPanel(): Promise<void> {
  panelError.value = null
  saveMessage.value = null
  loading.value = true
  auditLoading.value = props.showAudit !== false

  try {
    await loadOptions()
    if (!props.browserId) {
      resetForm()
      return
    }
    if (!window.mbBrowser?.getBrowserMetadata)
      return

    const requests: Promise<unknown>[] = [
      window.mbBrowser.getBrowserMetadata(props.browserId),
    ]
    if (props.showAudit !== false)
      requests.push(window.mbBrowser.listBrowserMetadataAudit(props.browserId, 20))

    const results = await Promise.all(requests)
    const metadata = results[0] as BrowserMetadataPublic
    loaded.value = metadata
    notes.value = metadata.notes ?? ''
    selectedTagIds.value = metadata.tags.map(tag => tag.id)
    selectedGroupId.value = metadata.groupId
    if (props.showAudit !== false)
      auditEntries.value = results[1] as BrowserMetadataAuditEntry[]
    markClean()
  }
  catch (err) {
    panelError.value = err instanceof Error ? err.message : String(err)
  }
  finally {
    loading.value = false
    auditLoading.value = false
  }
}

async function saveMetadata(): Promise<void> {
  if (!window.mbBrowser?.updateBrowserMetadata || props.disabled || !props.browserId)
    return

  saving.value = true
  panelError.value = null
  saveMessage.value = null

  try {
    const updated = await window.mbBrowser.updateBrowserMetadata(props.browserId, buildPayload())
    loaded.value = updated
    notes.value = updated.notes ?? ''
    selectedTagIds.value = updated.tags.map(tag => tag.id)
    selectedGroupId.value = updated.groupId
    saveMessage.value = t('browser.metadata.saved', { time: formatTime(updated.updatedAt) })
    if (props.showAudit !== false)
      auditEntries.value = await window.mbBrowser.listBrowserMetadataAudit(props.browserId, 20)
    markClean()
    await store.refresh({ clearError: false, silent: true })
  }
  catch (err) {
    panelError.value = err instanceof Error ? err.message : String(err)
    throw err
  }
  finally {
    saving.value = false
  }
}

function toggleTag(tagId: string): void {
  if (props.disabled)
    return
  const index = selectedTagIds.value.indexOf(tagId)
  if (index >= 0)
    selectedTagIds.value = selectedTagIds.value.filter(id => id !== tagId)
  else
    selectedTagIds.value = [...selectedTagIds.value, tagId]
}

function formatTime(iso: string): string {
  return formatDateTime(iso)
}

watch([notes, selectedTagIds, selectedGroupId], syncDirty, { deep: true })

watch(
  () => props.browserId,
  () => {
    void loadPanel()
  },
  { immediate: true },
)

defineExpose({
  buildPayload,
  saveMetadata,
})
</script>

<template>
  <div class="mb-form" :data-testid="`browser-metadata-${browserId}`">
    <p v-if="disabled" class="mb-alert mb-alert--warn text-xs">
      {{ t('browser.metadata.stopBeforeEdit') }}
    </p>

    <p v-if="loading" class="mb-field-hint">
      {{ t('browser.metadata.loading') }}
    </p>

    <template v-else>
      <p v-if="panelError" class="mb-alert mb-alert--danger text-xs">
        {{ panelError }}
      </p>
      <p v-if="saveMessage" class="mb-alert mb-alert--success text-xs">
        {{ saveMessage }}
      </p>

      <!-- 备注 -->
      <section class="mb-section">
        <header class="mb-section-head">
          <div class="mb-section-head-main">
            <h3 class="mb-section-title">
              <i class="i-carbon-document" aria-hidden="true" />
              {{ t('browser.metadata.notes') }}
            </h3>
            <p class="mb-section-desc">
              {{ t('browser.metadata.notesHint') }}
            </p>
          </div>
          <span class="mb-counter">
            {{ t('browser.metadata.notesCounter', { count: notes.length }) }}
          </span>
        </header>

        <div class="mb-section-body">
          <label class="mb-field">
            <textarea
              v-model="notes"
              rows="4"
              :placeholder="t('browser.metadata.notesPlaceholder')"
              :class="[inputClass, 'mb-textarea']"
              :disabled="disabled"
              :aria-label="t('browser.metadata.notes')"
            />
          </label>
        </div>
      </section>

      <!-- 归属：分组 + 标签 -->
      <section class="mb-section">
        <header class="mb-section-head">
          <div class="mb-section-head-main">
            <h3 class="mb-section-title">
              <i class="i-carbon-categories" aria-hidden="true" />
              {{ t('browser.metadata.classify') }}
            </h3>
            <p class="mb-section-desc">
              {{ t('browser.metadata.classifyHint') }}
            </p>
          </div>
        </header>

        <div class="mb-section-body">
          <label class="mb-field">
            <span class="mb-field-label-row">
              <span class="mb-field-label">{{ t('browser.metadata.group') }}</span>
            </span>
            <select
              v-model="selectedGroupId"
              :class="inputClass"
              :disabled="disabled"
            >
              <option :value="null">
                {{ t('browser.metadata.noGroup') }}
              </option>
              <option v-for="group in groupOptions" :key="group.id" :value="group.id">
                {{ group.name }}
              </option>
            </select>
            <span v-if="!groupOptions.length" class="mb-field-hint">
              {{ t('browser.metadata.noGroups') }}
            </span>
          </label>

          <div class="mb-field">
            <div class="mb-field-label-row">
              <span class="mb-field-label">{{ t('browser.metadata.tags') }}</span>
              <span v-if="selectedCount" class="mb-counter">
                {{ t('browser.metadata.selectedCount', { count: selectedCount }) }}
              </span>
            </div>

            <div v-if="tagOptions.length" class="mb-chip-group">
              <button
                v-for="tag in tagOptions"
                :key="tag.id"
                type="button"
                class="mb-chip"
                :aria-pressed="selectedTagIds.includes(tag.id)"
                :disabled="disabled"
                @click="toggleTag(tag.id)"
              >
                <i class="i-carbon-checkmark mb-chip-check" aria-hidden="true" />
                <span
                  v-if="tag.color"
                  class="mb-chip-dot"
                  :style="tagDotStyle(tag.color)"
                  aria-hidden="true"
                />
                {{ tag.label }}
              </button>
            </div>
            <p v-else class="mb-field-hint">
              {{ t('browser.metadata.noTags') }}
            </p>
          </div>
        </div>
      </section>

      <div v-if="!embedded" class="flex items-center gap-3">
        <button
          type="button"
          data-testid="browser-metadata-save"
          class="mb-btn mb-btn--primary"
          :disabled="disabled || saving || !browserId"
          @click="saveMetadata"
        >
          {{ saving ? t('browser.metadata.saving') : t('browser.metadata.save') }}
        </button>
        <span v-if="loaded" class="mb-counter">
          {{ t('browser.metadata.updated', { time: formatTime(loaded.updatedAt) }) }}
        </span>
      </div>

      <div v-if="showAudit !== false" class="border-t border-panel-border pt-3">
        <h3 class="mb-2 text-[11px] font-medium uppercase tracking-wider text-panel-muted">
          {{ t('browser.metadata.auditTitle') }}
        </h3>
        <p v-if="auditLoading" class="mb-field-hint">
          {{ t('browser.metadata.loadingAudit') }}
        </p>
        <ul v-else-if="auditEntries.length" class="space-y-2">
          <li
            v-for="entry in auditEntries"
            :key="entry.id"
            class="rounded border border-panel-border/60 px-3 py-2 text-xs"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-panel-muted">
                {{ formatTime(entry.createdAt) }}
                · {{ entry.username }}
                <template v-if="entry.client">
                  · {{ entry.client }}
                </template>
              </span>
              <span class="font-mono text-panel-muted">
                {{ entry.changedFields.join(', ') }}
              </span>
            </div>
          </li>
        </ul>
        <p v-else class="mb-field-hint">
          {{ t('browser.metadata.noAudit') }}
        </p>
      </div>
    </template>
  </div>
</template>
