<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CloudflareAccountInput, CloudflareAccountPublic } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbCloudflare' })

const accounts = ref<CloudflareAccountPublic[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
const { t, te } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const form = ref<CloudflareAccountInput>({
  name: '',
  accountId: '',
  r2Bucket: '',
  r2Endpoint: '',
  r2Prefix: 'browsers/',
  accessKeyId: '',
  secretAccessKey: '',
  isDefault: false,
  useWorkerProxy: false,
  status: 'active',
})

function resetForm() {
  editingId.value = null
  form.value = {
    name: '',
    accountId: '',
    r2Bucket: '',
    r2Endpoint: '',
    r2Prefix: 'browsers/',
    accessKeyId: '',
    secretAccessKey: '',
    isDefault: false,
    useWorkerProxy: false,
    status: 'active',
  }
}

async function fetchAccounts() {
  loading.value = true
  try {
    accounts.value = await (await getMbApi()).listCloudflareAccounts()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.cloudflare.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  resetForm()
  dialogVisible.value = true
}

function openEdit(row: CloudflareAccountPublic) {
  editingId.value = row.id
  form.value = {
    name: row.name,
    accountId: row.accountId,
    r2Bucket: row.r2Bucket,
    r2Endpoint: row.r2Endpoint ?? '',
    r2Prefix: row.r2Prefix,
    isDefault: row.isDefault,
    useWorkerProxy: row.useWorkerProxy,
    status: row.status,
  }
  dialogVisible.value = true
}

async function saveAccount() {
  saving.value = true
  try {
    const api = await getMbApi()
    const payload = { ...form.value }
    if (editingId.value) {
      if (!payload.accessKeyId)
        delete payload.accessKeyId
      if (!payload.secretAccessKey)
        delete payload.secretAccessKey
      await api.updateCloudflareAccount(editingId.value, payload)
      ElMessage.success(t('mbbrowser.cloudflare.updated'))
    }
    else {
      if (!payload.name || !payload.accountId || !payload.r2Bucket) {
        ElMessage.warning(t('mbbrowser.common.requiredFields'))
        return
      }
      await api.createCloudflareAccount(payload)
      ElMessage.success(t('mbbrowser.cloudflare.created'))
    }
    dialogVisible.value = false
    await fetchAccounts()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

function statusLabel(status: 'active' | 'disabled' | string): string {
  const key = `mbbrowser.cloudflare.statuses.${status}` as const
  return te(key) ? t(key) : status
}

async function removeAccount(row: CloudflareAccountPublic) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.cloudflare.deleteConfirm', { name: row.name }),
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
    await (await getMbApi()).deleteCloudflareAccount(row.id)
    ElMessage.success(t('mbbrowser.common.deleted'))
    await fetchAccounts()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

onMounted(() => {
  void fetchAccounts()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.cloudflare.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.cloudflare.description') }}
        </p>
      </div>
      <el-button type="primary" @click="openCreate">
        {{ t('mbbrowser.cloudflare.addAccount') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="accounts" border stripe>
      <el-table-column prop="name" :label="t('mbbrowser.cloudflare.table.name')" min-width="140" />
      <el-table-column prop="accountId" :label="t('mbbrowser.cloudflare.table.accountId')" min-width="160" />
      <el-table-column prop="r2Bucket" :label="t('mbbrowser.cloudflare.table.bucket')" min-width="160" />
      <el-table-column prop="r2Prefix" :label="t('mbbrowser.cloudflare.table.prefix')" width="120" />
      <el-table-column :label="t('mbbrowser.cloudflare.table.default')" width="90">
        <template #default="{ row }">
          <el-tag v-if="row.isDefault" type="success" size="small">
            {{ t('mbbrowser.common.yes') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.cloudflare.table.mode')" width="130">
        <template #default="{ row }">
          <el-tag :type="row.useWorkerProxy ? 'warning' : 'primary'" size="small">
            {{ row.useWorkerProxy ? t('mbbrowser.cloudflare.mode.workerProxy') : t('mbbrowser.cloudflare.mode.directR2') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.cloudflare.table.status')" width="100">
        <template #default="{ row }">
          <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small">
            {{ statusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="160" fixed="right">
        <template #default="scope">
          <el-button link type="primary" @click="openEdit(scope.row as CloudflareAccountPublic)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button link type="danger" @click="removeAccount(scope.row as CloudflareAccountPublic)">
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.cloudflare.dialog.editTitle') : t('mbbrowser.cloudflare.dialog.addTitle')"
      width="560px"
    >
      <el-form label-width="140px">
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.name')" required>
          <el-input v-model="form.name" :placeholder="t('mbbrowser.cloudflare.dialog.namePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.accountId')" required>
          <el-input v-model="form.accountId" :placeholder="t('mbbrowser.cloudflare.dialog.accountIdPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.r2Bucket')" required>
          <el-input v-model="form.r2Bucket" :placeholder="t('mbbrowser.cloudflare.dialog.r2BucketPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.r2Endpoint')">
          <el-input v-model="form.r2Endpoint" :placeholder="t('mbbrowser.cloudflare.dialog.r2EndpointPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.r2Prefix')">
          <el-input v-model="form.r2Prefix" :placeholder="t('mbbrowser.cloudflare.dialog.r2PrefixPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.accessKeyId')">
          <el-input v-model="form.accessKeyId" :placeholder="t('mbbrowser.cloudflare.dialog.accessKeyIdPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.secretAccessKey')">
          <el-input v-model="form.secretAccessKey" type="password" show-password :placeholder="t('mbbrowser.cloudflare.dialog.secretAccessKeyPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.default')">
          <el-switch v-model="form.isDefault" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.cloudflare.dialog.workerProxy')">
          <el-switch v-model="form.useWorkerProxy" />
          <span class="ml-2 text-xs text-gray-500">{{ t('mbbrowser.cloudflare.dialog.workerProxyHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.common.status')">
          <el-select v-model="form.status" style="width: 120px">
            <el-option :label="t('mbbrowser.cloudflare.statuses.active')" value="active" />
            <el-option :label="t('mbbrowser.cloudflare.statuses.disabled')" value="disabled" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveAccount">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
