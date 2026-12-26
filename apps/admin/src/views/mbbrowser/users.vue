<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminUserInput, AdminUserPublic, UserRole, UserStatus } from '@mb-browser/shared'
import { checkPasswordPolicy, PASSWORD_MIN_LENGTH } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbUsers' })

const users = ref<AdminUserPublic[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const form = ref<AdminUserInput>({
  username: '',
  password: '',
  nickname: '',
  role: 'user',
  status: 'active',
})

function resetForm() {
  editingId.value = null
  form.value = {
    username: '',
    password: '',
    nickname: '',
    role: 'user',
    status: 'active',
  }
}

async function fetchUsers() {
  loading.value = true
  try {
    users.value = await (await getMbApi()).listUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.users.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  resetForm()
  dialogVisible.value = true
}

function openEdit(row: AdminUserPublic) {
  editingId.value = row.id
  form.value = {
    username: row.username,
    nickname: row.nickname ?? '',
    role: row.role,
    status: row.status,
    password: '',
  }
  dialogVisible.value = true
}

async function saveUser() {
  const password = form.value.password ?? ''
  if (!editingId.value && (!form.value.username.trim() || !password)) {
    ElMessage.warning(t('mbbrowser.users.requiredUserPass'))
    return
  }
  // 与服务端共用 shared 的口令规则；编辑时留空 = 不改口令。不 trim，提交的就是输入的原值
  if (password) {
    const violation = checkPasswordPolicy(password)
    if (violation) {
      ElMessage.warning(t(`mbbrowser.passwordPolicy.${violation}`, { min: PASSWORD_MIN_LENGTH }))
      return
    }
  }
  saving.value = true
  try {
    const api = await getMbApi()
    if (editingId.value) {
      const payload = {
        username: form.value.username,
        nickname: form.value.nickname || null,
        role: form.value.role,
        status: form.value.status,
        ...(password ? { password } : {}),
      }
      await api.updateUser(editingId.value, payload)
      ElMessage.success(t('mbbrowser.users.updated'))
    }
    else {
      await api.createUser({
        username: form.value.username.trim(),
        password,
        nickname: form.value.nickname?.trim() || undefined,
        role: form.value.role,
        status: form.value.status,
      })
      ElMessage.success(t('mbbrowser.users.created'))
    }
    dialogVisible.value = false
    await fetchUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

async function toggleStatus(row: AdminUserPublic) {
  const nextStatus: UserStatus = row.status === 'active' ? 'disabled' : 'active'
  const action = nextStatus === 'disabled' ? t('mbbrowser.users.actions.disable') : t('mbbrowser.users.actions.enable')
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.users.toggleConfirm', { action, username: row.username }),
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
    await (await getMbApi()).updateUser(row.id, { status: nextStatus })
    ElMessage.success(t('mbbrowser.users.toggled', { action }))
    await fetchUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
}

async function removeUser(row: AdminUserPublic) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.users.deleteConfirm', { username: row.username }),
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
    await (await getMbApi()).deleteUser(row.id)
    ElMessage.success(t('mbbrowser.users.deleted'))
    await fetchUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

function roleLabel(role: UserRole): string {
  return role === 'admin' ? t('mbbrowser.users.roles.admin') : t('mbbrowser.users.roles.user')
}

function statusLabel(status: UserStatus | string): string {
  const key = `mbbrowser.users.statuses.${status}` as const
  return te(key) ? t(key) : status
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

onMounted(() => {
  void fetchUsers()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.users.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.users.description') }}
        </p>
      </div>
      <div class="flex gap-2">
        <el-button @click="fetchUsers">
          {{ t('mbbrowser.common.refresh') }}
        </el-button>
        <el-button type="primary" @click="openCreate">
          {{ t('mbbrowser.users.addUser') }}
        </el-button>
      </div>
    </div>

    <el-table v-loading="loading" :data="users" stripe border>
      <el-table-column prop="username" :label="t('mbbrowser.users.table.username')" min-width="140" />
      <el-table-column prop="nickname" :label="t('mbbrowser.users.table.nickname')" min-width="140">
        <template #default="{ row }">
          {{ row.nickname || t('mbbrowser.common.emDash') }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.users.table.role')" width="110">
        <template #default="{ row }">
          <el-tag :type="row.role === 'admin' ? 'danger' : 'info'" size="small">
            {{ roleLabel(row.role) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.users.table.status')" width="110">
        <template #default="{ row }">
          <el-tag :type="row.status === 'active' ? 'success' : 'warning'" size="small">
            {{ statusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.users.table.created')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as AdminUserPublic).createdAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="220" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row as AdminUserPublic)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button
            link
            :type="row.status === 'active' ? 'warning' : 'success'"
            @click="toggleStatus(row as AdminUserPublic)"
          >
            {{ row.status === 'active' ? t('mbbrowser.users.actions.disableLabel') : t('mbbrowser.users.actions.enableLabel') }}
          </el-button>
          <el-button link type="danger" @click="removeUser(row as AdminUserPublic)">
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.users.dialog.editTitle') : t('mbbrowser.users.dialog.addTitle')"
      width="460px"
    >
      <el-form label-width="100px">
        <el-form-item :label="t('mbbrowser.users.dialog.username')" required>
          <el-input v-model="form.username" autocomplete="off" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.users.dialog.password')" :required="!editingId">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            :placeholder="editingId ? t('mbbrowser.users.dialog.passwordPlaceholder') : ''"
            autocomplete="new-password"
          />
          <p class="mt-1 text-xs text-gray-500">
            {{ t('mbbrowser.passwordPolicy.hint', { min: PASSWORD_MIN_LENGTH }) }}
          </p>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.users.dialog.nickname')">
          <el-input v-model="form.nickname" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.users.dialog.role')">
          <el-select v-model="form.role" class="w-full">
            <el-option :label="t('mbbrowser.users.roles.admin')" value="admin" />
            <el-option :label="t('mbbrowser.users.roles.user')" value="user" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.users.dialog.status')">
          <el-select v-model="form.status" class="w-full">
            <el-option :label="t('mbbrowser.users.statuses.active')" value="active" />
            <el-option :label="t('mbbrowser.users.statuses.disabled')" value="disabled" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveUser">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
