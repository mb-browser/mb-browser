<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { GeoLookupTemplateInput, GeoLookupTemplateUpdateInput, GeoLookupTemplate } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbGeoTemplates' })

const templates = ref<GeoLookupTemplate[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
const { t } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const form = ref({
  id: '',
  name: '',
  url: '',
  method: 'GET',
  isDefault: false,
  headersJson: '{}',
  fieldMapJson: '{"ip":"ip","timezone":"timezone","countryCode":"country","city":"city"}',
  localeMapJson: '{"US":"en-US","HK":"zh-HK"}',
  responseDataPath: '',
  successCodePath: '',
  successCodeValue: '',
})

function resetForm() {
  editingId.value = null
  form.value = {
    id: '',
    name: '',
    url: '',
    method: 'GET',
    isDefault: false,
    headersJson: '{}',
    fieldMapJson: '{"ip":"ip","timezone":"timezone","countryCode":"country","city":"city"}',
    localeMapJson: '{"US":"en-US","HK":"zh-HK"}',
    responseDataPath: '',
    successCodePath: '',
    successCodeValue: '',
  }
}

function parseJsonField(raw: string, label: string): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    // JSON.parse 的英文 SyntaxError 不直接展示，避免主文案混入英文。
    throw new Error(t('mbbrowser.geoTemplates.jsonErrors.invalidJson', { label }))
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(t('mbbrowser.geoTemplates.jsonErrors.mustObject', { label }))
  return parsed as Record<string, string>
}

async function fetchTemplates() {
  loading.value = true
  try {
    templates.value = await (await getMbApi()).listAdminGeoLookupTemplates()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.geoTemplates.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  resetForm()
  dialogVisible.value = true
}

function openEdit(row: GeoLookupTemplate) {
  editingId.value = row.id
  form.value = {
    id: row.id,
    name: row.name,
    url: row.url,
    method: row.method,
    isDefault: row.isDefault,
    headersJson: JSON.stringify(row.headers ?? {}, null, 2),
    fieldMapJson: JSON.stringify(row.fieldMap, null, 2),
    localeMapJson: JSON.stringify(row.localeMap ?? {}, null, 2),
    responseDataPath: row.responseDataPath ?? '',
    successCodePath: row.successCodePath ?? '',
    successCodeValue: row.successCodeValue ?? '',
  }
  dialogVisible.value = true
}

async function saveTemplate() {
  // 本地 JSON 校验单独处理：错误文案已本地化，不能落进 API 兜底文案。
  let fieldMap: Record<string, string>
  let localeMap: Record<string, string>
  let headers: Record<string, string>
  try {
    fieldMap = parseJsonField(form.value.fieldMapJson, t('mbbrowser.geoTemplates.jsonErrors.fieldMap'))
    localeMap = parseJsonField(form.value.localeMapJson, t('mbbrowser.geoTemplates.jsonErrors.localeMap'))
    headers = parseJsonField(form.value.headersJson, t('mbbrowser.geoTemplates.jsonErrors.headers'))
  }
  catch (e) {
    // 这里只会有 parseJsonField 抛出的本地化文案
    ElMessage.error(e instanceof Error ? e.message : t('mbbrowser.geoTemplates.saveFailed'))
    return
  }

  saving.value = true
  try {
    const api = await getMbApi()
    if (editingId.value) {
      const payload: GeoLookupTemplateUpdateInput = {
        name: form.value.name.trim(),
        url: form.value.url.trim(),
        method: form.value.method,
        isDefault: form.value.isDefault,
        headers,
        fieldMap,
        localeMap,
        responseDataPath: form.value.responseDataPath.trim() || null,
        successCodePath: form.value.successCodePath.trim() || null,
        successCodeValue: form.value.successCodeValue.trim() || null,
      }
      await api.updateAdminGeoLookupTemplate(editingId.value, payload)
      ElMessage.success(t('mbbrowser.geoTemplates.updated'))
    }
    else {
      const payload: GeoLookupTemplateInput = {
        id: form.value.id.trim() || undefined,
        name: form.value.name.trim(),
        url: form.value.url.trim(),
        method: form.value.method,
        isDefault: form.value.isDefault,
        headers,
        fieldMap,
        localeMap,
        responseDataPath: form.value.responseDataPath.trim() || null,
        successCodePath: form.value.successCodePath.trim() || null,
        successCodeValue: form.value.successCodeValue.trim() || null,
      }
      await api.createAdminGeoLookupTemplate(payload)
      ElMessage.success(t('mbbrowser.geoTemplates.created'))
    }
    dialogVisible.value = false
    await fetchTemplates()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.geoTemplates.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

async function removeTemplate(row: GeoLookupTemplate) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.geoTemplates.deleteConfirm', { name: row.name }),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
  }
  catch {
    // 已取消
    return
  }
  // 确认与 API 调用分开，API 失败要有错误提示
  try {
    await (await getMbApi()).deleteAdminGeoLookupTemplate(row.id)
    ElMessage.success(t('mbbrowser.common.deleted'))
    await fetchTemplates()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

onMounted(() => {
  void fetchTemplates()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.geoTemplates.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.geoTemplates.description') }}
        </p>
      </div>
      <el-button type="primary" @click="openCreate">
        {{ t('mbbrowser.geoTemplates.addTemplate') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="templates" border stripe>
      <el-table-column prop="name" :label="t('mbbrowser.geoTemplates.table.name')" min-width="160" />
      <el-table-column prop="id" :label="t('mbbrowser.geoTemplates.table.id')" min-width="180">
        <template #default="{ row }">
          <span class="font-mono text-xs">{{ row.id }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="url" :label="t('mbbrowser.geoTemplates.table.url')" min-width="220" />
      <el-table-column prop="method" :label="t('mbbrowser.geoTemplates.table.method')" width="90" />
      <el-table-column :label="t('mbbrowser.geoTemplates.table.default')" width="90">
        <template #default="{ row }">
          <el-tag v-if="row.isDefault" type="success" size="small">
            {{ t('mbbrowser.common.yes') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="160" fixed="right">
        <template #default="scope">
          <el-button link type="primary" @click="openEdit(scope.row as GeoLookupTemplate)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button
            link
            type="danger"
            :disabled="(scope.row as GeoLookupTemplate).isDefault"
            @click="removeTemplate(scope.row as GeoLookupTemplate)"
          >
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.geoTemplates.dialog.editTitle') : t('mbbrowser.geoTemplates.dialog.addTitle')"
      width="640px"
    >
      <el-form label-width="130px">
        <el-form-item v-if="!editingId" :label="t('mbbrowser.geoTemplates.dialog.id')">
          <el-input v-model="form.id" :placeholder="t('mbbrowser.geoTemplates.dialog.idPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.name')" required>
          <el-input v-model="form.name" :placeholder="t('mbbrowser.geoTemplates.dialog.namePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.url')" required>
          <el-input v-model="form.url" :placeholder="t('mbbrowser.geoTemplates.dialog.urlPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.method')">
          <el-select v-model="form.method" style="width: 120px">
            <el-option label="GET" value="GET" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.default')">
          <el-switch v-model="form.isDefault" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.headersJson')">
          <el-input v-model="form.headersJson" type="textarea" :rows="3" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.fieldMapJson')" required>
          <el-input v-model="form.fieldMapJson" type="textarea" :rows="4" />
          <p class="mt-1 text-xs text-gray-500">
            {{ t('mbbrowser.geoTemplates.dialog.fieldMapHint') }}
          </p>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.responseDataPath')">
          <el-input
            v-model="form.responseDataPath"
            :placeholder="t('mbbrowser.geoTemplates.dialog.responseDataPathPlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.successCodePath')">
          <el-input
            v-model="form.successCodePath"
            :placeholder="t('mbbrowser.geoTemplates.dialog.successCodePathPlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.successCodeValue')">
          <el-input
            v-model="form.successCodeValue"
            :placeholder="t('mbbrowser.geoTemplates.dialog.successCodeValuePlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.geoTemplates.dialog.localeMapJson')">
          <el-input v-model="form.localeMapJson" type="textarea" :rows="4" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveTemplate">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
