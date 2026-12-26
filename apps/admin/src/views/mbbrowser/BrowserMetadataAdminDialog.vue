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
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage } from 'element-plus'

const props = defineProps<{
  browserId: string
  browserName: string
  visible: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  saved: []
}>()

const dialogVisible = computed({
  get: () => props.visible,
  set: value => emit('update:visible', value),
})

const activeTab = ref('metadata')
const loading = ref(false)
const saving = ref(false)
const auditLoading = ref(false)
const loaded = ref<BrowserMetadataPublic | null>(null)
const auditEntries = ref<BrowserMetadataAuditEntry[]>([])
const tagOptions = ref<BrowserTagSummary[]>([])
const groupOptions = ref<BrowserGroupSummary[]>([])
const notes = ref('')
const selectedTagIds = ref<string[]>([])
const selectedGroupId = ref<string | null>(null)
const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

/** 审计 changedFields 的键 -> 现有字段文案键 */
const AUDIT_FIELD_KEYS: Record<string, string> = {
  groupId: 'group',
  groupName: 'group',
}

function changedFieldsLabel(fields: string[]): string {
  if (!fields.length)
    return t('mbbrowser.common.emDash')
  return fields.map((field) => {
    const key = `mbbrowser.browserMetadataDialog.fields.${AUDIT_FIELD_KEYS[field] ?? field}`
    return te(key) ? t(key) : field
  }).join(', ')
}

function formatDateTime(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

async function loadData() {
  loading.value = true
  auditLoading.value = true
  try {
    const api = await getMbApi()
    const [metadata, audit, tags, groups] = await Promise.all([
      api.getBrowserMetadata(props.browserId),
      api.listBrowserMetadataAudit(props.browserId, 100),
      api.listBrowserTags(),
      api.listBrowserGroups(),
    ])
    loaded.value = metadata
    notes.value = metadata.notes ?? ''
    selectedTagIds.value = metadata.tags.map(tag => tag.id)
    selectedGroupId.value = metadata.groupId
    auditEntries.value = audit
    tagOptions.value = tags
    groupOptions.value = groups
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserMetadataDialog.loadFailed'))
  }
  finally {
    loading.value = false
    auditLoading.value = false
  }
}

async function saveMetadata() {
  saving.value = true
  try {
    const payload: UpdateBrowserMetadataInput = {
      notes: notes.value.trim() || null,
      tagIds: [...selectedTagIds.value],
      groupId: selectedGroupId.value,
      client: 'admin',
    }
    const api = await getMbApi()
    const updated = await api.updateBrowserMetadata(props.browserId, payload)
    loaded.value = updated
    notes.value = updated.notes ?? ''
    selectedTagIds.value = updated.tags.map(tag => tag.id)
    selectedGroupId.value = updated.groupId
    auditEntries.value = await api.listBrowserMetadataAudit(props.browserId, 100)
    ElMessage.success(t('mbbrowser.browserMetadataDialog.saved'))
    emit('saved')
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.browserMetadataDialog.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open)
      void loadData()
  },
)
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="t('mbbrowser.browserMetadataDialog.title', { name: browserName })"
    width="640px"
  >
    <el-tabs v-model="activeTab">
      <el-tab-pane :label="t('mbbrowser.browserMetadataDialog.tabs.metadata')" name="metadata">
        <div v-loading="loading">
          <el-form label-width="80px">
            <el-form-item :label="t('mbbrowser.browserMetadataDialog.fields.notes')">
              <el-input
                v-model="notes"
                type="textarea"
                :rows="5"
                :placeholder="t('mbbrowser.browserMetadataDialog.placeholders.notes')"
              />
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserMetadataDialog.fields.group')">
              <el-select
                v-model="selectedGroupId"
                clearable
                filterable
                :placeholder="t('mbbrowser.browserMetadataDialog.placeholders.group')"
                class="w-full"
              >
                <el-option
                  v-for="group in groupOptions"
                  :key="group.id"
                  :label="group.name"
                  :value="group.id"
                />
              </el-select>
            </el-form-item>
            <el-form-item :label="t('mbbrowser.browserMetadataDialog.fields.tags')">
              <el-select
                v-model="selectedTagIds"
                multiple
                filterable
                :placeholder="t('mbbrowser.browserMetadataDialog.placeholders.tags')"
                class="w-full"
              >
                <el-option
                  v-for="tag in tagOptions"
                  :key="tag.id"
                  :label="tag.label"
                  :value="tag.id"
                >
                  <span class="flex items-center gap-2">
                    <span
                      v-if="tag.color"
                      class="inline-block h-3 w-3 rounded-full"
                      :style="{ backgroundColor: tag.color }"
                    />
                    {{ tag.label }}
                    <span class="text-xs text-gray-400">({{ tag.slug }})</span>
                  </span>
                </el-option>
              </el-select>
            </el-form-item>
          </el-form>
          <div class="flex items-center justify-between">
            <span v-if="loaded" class="text-xs text-gray-500">
              {{ t('mbbrowser.browserMetadataDialog.updatedAt', { time: formatDateTime(loaded.updatedAt) }) }}
            </span>
            <el-button type="primary" :loading="saving" @click="saveMetadata">
              {{ t('mbbrowser.common.save') }}
            </el-button>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane :label="t('mbbrowser.browserMetadataDialog.tabs.audit')" name="audit">
        <el-table v-loading="auditLoading" :data="auditEntries" stripe max-height="420">
          <el-table-column :label="t('mbbrowser.browserMetadataDialog.audit.time')" min-width="170">
            <template #default="{ row }">
              {{ formatDateTime(row.createdAt) }}
            </template>
          </el-table-column>
          <el-table-column prop="username" :label="t('mbbrowser.browserMetadataDialog.audit.user')" width="120" />
          <el-table-column :label="t('mbbrowser.browserMetadataDialog.audit.changed')" min-width="140">
            <template #default="{ row }">
              {{ changedFieldsLabel(row.changedFields) }}
            </template>
          </el-table-column>
          <el-table-column prop="client" :label="t('mbbrowser.browserMetadataDialog.audit.client')" width="90" />
          <el-table-column prop="instanceId" :label="t('mbbrowser.browserMetadataDialog.audit.instance')" min-width="160">
            <template #default="{ row }">
              <span class="font-mono text-xs">{{ row.instanceId ?? t('mbbrowser.common.emDash') }}</span>
            </template>
          </el-table-column>
        </el-table>
        <p v-if="!auditLoading && auditEntries.length === 0" class="mt-3 text-sm text-gray-500">
          {{ t('mbbrowser.browserMetadataDialog.audit.empty') }}
        </p>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
</template>
