<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { StorageTargetInput, StorageTargetPublic, StorageUploadMode } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbStorage' })

const targets = ref<StorageTargetPublic[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
/** 编辑时：该目标是否已存有密钥（密钥不回显，留空表示不修改）。 */
const editingHasCredentials = ref(false)
const { t, te } = useI18n()
const apiErrorMessage = useApiErrorMessage()

function emptyForm(): Required<Omit<StorageTargetInput, 'endpoint'>> & { endpoint: string } {
  return {
    name: '',
    bucket: '',
    endpoint: '',
    region: 'auto',
    prefix: 'browsers/',
    uploadMode: 'proxy',
    accessKeyId: '',
    secretAccessKey: '',
    isDefault: false,
    status: 'active',
  }
}

const form = ref(emptyForm())
const isDirect = computed(() => form.value.uploadMode === 'direct')

function resetForm() {
  editingId.value = null
  editingHasCredentials.value = false
  form.value = emptyForm()
}

async function fetchTargets() {
  loading.value = true
  try {
    targets.value = await (await getMbApi()).listStorageTargets()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.storage.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  resetForm()
  dialogVisible.value = true
}

function openEdit(row: StorageTargetPublic) {
  editingId.value = row.id
  editingHasCredentials.value = row.hasCredentials
  form.value = {
    ...emptyForm(),
    name: row.name,
    bucket: row.bucket,
    endpoint: row.endpoint ?? '',
    region: row.region,
    prefix: row.prefix,
    uploadMode: row.uploadMode,
    isDefault: row.isDefault,
    status: row.status,
  }
  dialogVisible.value = true
}

async function saveTarget() {
  const payload: Partial<StorageTargetInput> = { ...form.value, endpoint: form.value.endpoint.trim() || null }
  // 留空的密钥表示「不修改」（新建时即不设置）
  if (!payload.accessKeyId)
    delete payload.accessKeyId
  if (!payload.secretAccessKey)
    delete payload.secretAccessKey
  if (!payload.name || !payload.bucket) {
    ElMessage.warning(t('mbbrowser.common.requiredFields'))
    return
  }
  saving.value = true
  try {
    const api = await getMbApi()
    if (editingId.value) {
      await api.updateStorageTarget(editingId.value, payload)
      ElMessage.success(t('mbbrowser.storage.updated'))
    }
    else {
      await api.createStorageTarget(payload as StorageTargetInput)
      ElMessage.success(t('mbbrowser.storage.created'))
    }
    dialogVisible.value = false
    await fetchTargets()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

function statusLabel(status: 'active' | 'disabled' | string): string {
  const key = `mbbrowser.storage.statuses.${status}` as const
  return te(key) ? t(key) : status
}

function modeLabel(mode: StorageUploadMode): string {
  return mode === 'direct' ? t('mbbrowser.storage.mode.direct') : t('mbbrowser.storage.mode.proxy')
}

async function removeTarget(row: StorageTargetPublic) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.storage.deleteConfirm', { name: row.name }),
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
    await (await getMbApi()).deleteStorageTarget(row.id)
    ElMessage.success(t('mbbrowser.common.deleted'))
    await fetchTargets()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

onMounted(() => {
  void fetchTargets()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.storage.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.storage.description') }}
        </p>
      </div>
      <el-button type="primary" data-testid="storage-add" @click="openCreate">
        {{ t('mbbrowser.storage.addTarget') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="targets" border stripe>
      <el-table-column prop="name" :label="t('mbbrowser.storage.table.name')" min-width="140" />
      <el-table-column prop="bucket" :label="t('mbbrowser.storage.table.bucket')" min-width="140" />
      <el-table-column prop="prefix" :label="t('mbbrowser.storage.table.prefix')" width="120" />
      <el-table-column :label="t('mbbrowser.storage.table.endpoint')" min-width="200">
        <template #default="{ row }">
          <span class="font-mono text-xs">{{ row.endpoint || '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.storage.table.default')" width="90">
        <template #default="{ row }">
          <el-tag v-if="row.isDefault" type="success" size="small">
            {{ t('mbbrowser.common.yes') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.storage.table.mode')" width="130">
        <template #default="{ row }">
          <el-tag :type="row.uploadMode === 'direct' ? 'primary' : 'info'" size="small">
            {{ modeLabel(row.uploadMode) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.storage.table.status')" width="100">
        <template #default="{ row }">
          <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small">
            {{ statusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="160" fixed="right">
        <template #default="scope">
          <el-button link type="primary" @click="openEdit(scope.row as StorageTargetPublic)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button link type="danger" @click="removeTarget(scope.row as StorageTargetPublic)">
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.storage.dialog.editTitle') : t('mbbrowser.storage.dialog.addTitle')"
      width="580px"
    >
      <el-form label-width="150px">
        <el-form-item :label="t('mbbrowser.storage.dialog.name')" required>
          <el-input v-model="form.name" :placeholder="t('mbbrowser.storage.dialog.namePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.uploadMode')">
          <el-radio-group v-model="form.uploadMode">
            <el-radio value="proxy">
              {{ t('mbbrowser.storage.mode.proxy') }}
            </el-radio>
            <el-radio value="direct">
              {{ t('mbbrowser.storage.mode.direct') }}
            </el-radio>
          </el-radio-group>
          <div class="w-full text-xs text-gray-500">
            {{ isDirect ? t('mbbrowser.storage.dialog.directHint') : t('mbbrowser.storage.dialog.proxyHint') }}
          </div>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.bucket')" required>
          <el-input v-model="form.bucket" :placeholder="t('mbbrowser.storage.dialog.bucketPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.prefix')">
          <el-input v-model="form.prefix" disabled data-testid="storage-prefix" />
          <div class="w-full text-xs text-gray-500">
            {{ t('mbbrowser.storage.dialog.prefixHint') }}
          </div>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.endpoint')" :required="isDirect">
          <el-input v-model="form.endpoint" :placeholder="t('mbbrowser.storage.dialog.endpointPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.region')">
          <el-input v-model="form.region" :placeholder="t('mbbrowser.storage.dialog.regionPlaceholder')" style="width: 200px" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.accessKeyId')" :required="isDirect && !editingHasCredentials">
          <el-input
            v-model="form.accessKeyId"
            :placeholder="editingHasCredentials ? t('mbbrowser.storage.dialog.keepCredentials') : t('mbbrowser.storage.dialog.accessKeyIdPlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.secretAccessKey')" :required="isDirect && !editingHasCredentials">
          <el-input
            v-model="form.secretAccessKey"
            type="password"
            show-password
            :placeholder="editingHasCredentials ? t('mbbrowser.storage.dialog.keepCredentials') : t('mbbrowser.storage.dialog.secretAccessKeyPlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.storage.dialog.default')">
          <el-switch v-model="form.isDefault" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.common.status')">
          <el-select v-model="form.status" style="width: 120px">
            <el-option :label="t('mbbrowser.storage.statuses.active')" value="active" />
            <el-option :label="t('mbbrowser.storage.statuses.disabled')" value="disabled" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveTarget">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
