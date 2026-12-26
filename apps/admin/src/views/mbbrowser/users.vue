<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminUserInput, AdminUserPublic, AdminUserTrialInput, UserRole, UserStatus } from '@mb-browser/shared'
import { checkPasswordPolicy, PASSWORD_MIN_LENGTH } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { approveUserApi, listAdminUsersApi, rejectUserApi, setUserTrialApi } from '@/api/admin-users'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import {
  githubAvatarUrl,
  githubProfileUrl,
  trialState,
  USER_STATUS_FILTERS,
  userStatusTagType,
} from '@/utils/user-trial'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbUsers' })

const users = ref<AdminUserPublic[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)
// 编辑前的状态：pending 只能经放行 / 拒绝改变，未改动时不提交 status
const editingStatus = ref<UserStatus | null>(null)
const statusFilter = ref<UserStatus | ''>('')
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
  editingStatus.value = null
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
    users.value = await listAdminUsersApi(statusFilter.value || undefined)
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
  editingStatus.value = row.status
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
        ...(form.value.status !== editingStatus.value ? { status: form.value.status } : {}),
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

// ---- ADR-023：待审批放行 / 拒绝 ----
const approveTarget = ref<AdminUserPublic | null>(null)
const approveStartTrial = ref(true)
const approving = ref(false)

function openApprove(row: AdminUserPublic) {
  approveTarget.value = row
  approveStartTrial.value = true
}

async function confirmApprove() {
  if (!approveTarget.value)
    return
  approving.value = true
  try {
    await approveUserApi(approveTarget.value.id, { trial: approveStartTrial.value })
    ElMessage.success(t('mbbrowser.users.approve.done'))
    approveTarget.value = null
    await fetchUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    approving.value = false
  }
}

async function rejectUser(row: AdminUserPublic) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.users.reject.confirm', { username: row.username }),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
  }
  catch {
    // 已取消
    return
  }
  try {
    await rejectUserApi(row.id)
    ElMessage.success(t('mbbrowser.users.reject.done'))
    await fetchUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
}

// ---- ADR-023：试用期延长 / 指定 / 清空 ----
const trialTarget = ref<AdminUserPublic | null>(null)
const trialExtendDays = ref(7)
const trialDate = ref<Date | null>(null)
const savingTrial = ref(false)

function openTrial(row: AdminUserPublic) {
  trialTarget.value = row
  trialExtendDays.value = 7
  trialDate.value = row.trialExpiresAt ? new Date(row.trialExpiresAt) : null
}

async function applyTrial(input: AdminUserTrialInput) {
  if (!trialTarget.value)
    return
  savingTrial.value = true
  try {
    trialTarget.value = await setUserTrialApi(trialTarget.value.id, input)
    trialDate.value = trialTarget.value.trialExpiresAt ? new Date(trialTarget.value.trialExpiresAt) : null
    ElMessage.success(t('mbbrowser.users.trial.updated'))
    await fetchUsers()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    savingTrial.value = false
  }
}

function extendTrial() {
  void applyTrial({ extendDays: trialExtendDays.value })
}

function setTrialDate() {
  if (!trialDate.value) {
    ElMessage.warning(t('mbbrowser.users.trial.dateRequired'))
    return
  }
  void applyTrial({ trialExpiresAt: trialDate.value.toISOString() })
}

async function clearTrial() {
  if (!trialTarget.value)
    return
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.users.trial.clearConfirm', { username: trialTarget.value.username }),
      t('mbbrowser.common.confirm'),
      { type: 'warning' },
    )
  }
  catch {
    // 已取消
    return
  }
  await applyTrial({ trialExpiresAt: null })
}

function statusFilterLabel(value: UserStatus | ''): string {
  return value ? statusLabel(value) : t('mbbrowser.users.filter.all')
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
        <el-select
          v-model="statusFilter"
          class="w-36"
          :aria-label="t('mbbrowser.users.filter.label')"
          data-testid="admin-user-status-filter"
          @change="fetchUsers"
        >
          <el-option
            v-for="value in USER_STATUS_FILTERS"
            :key="value || 'all'"
            :label="statusFilterLabel(value)"
            :value="value"
          />
        </el-select>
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
          <el-tag :type="userStatusTagType(row.status)" size="small" :data-testid="`admin-user-status-${row.status}`">
            {{ statusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.users.table.trial')" min-width="180">
        <template #default="{ row }">
          <template v-if="trialState((row as AdminUserPublic).trialExpiresAt) !== 'none'">
            <span>{{ formatDateValue((row as AdminUserPublic).trialExpiresAt) }}</span>
            <el-tag
              v-if="trialState((row as AdminUserPublic).trialExpiresAt) === 'expired'"
              type="danger"
              size="small"
              class="ml-1"
            >
              {{ t('mbbrowser.users.trialExpired') }}
            </el-tag>
          </template>
          <span v-else class="text-gray-400">{{ t('mbbrowser.common.emDash') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.users.table.identities')" min-width="160">
        <template #default="{ row }">
          <div
            v-for="identity in (row as AdminUserPublic).identities ?? []"
            :key="identity.provider"
            class="flex items-center gap-1"
          >
            <template v-if="identity.provider === 'github' && identity.login">
              <img
                :src="githubAvatarUrl(identity.login)"
                :alt="identity.login"
                class="h-5 w-5 rounded-full"
                referrerpolicy="no-referrer"
              >
              <a
                :href="githubProfileUrl(identity.login)"
                target="_blank"
                rel="noopener noreferrer"
                class="text-blue-600 hover:underline"
              >{{ identity.login }}</a>
            </template>
            <span v-else>{{ identity.provider }}{{ identity.login ? `: ${identity.login}` : '' }}</span>
          </div>
          <span v-if="!(row as AdminUserPublic).identities?.length" class="text-gray-400">{{ t('mbbrowser.common.emDash') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.users.table.created')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as AdminUserPublic).createdAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="300" fixed="right">
        <template #default="{ row }">
          <template v-if="row.status === 'pending'">
            <el-button link type="success" data-testid="admin-user-approve" @click="openApprove(row as AdminUserPublic)">
              {{ t('mbbrowser.users.approve.action') }}
            </el-button>
            <el-button link type="warning" data-testid="admin-user-reject" @click="rejectUser(row as AdminUserPublic)">
              {{ t('mbbrowser.users.reject.action') }}
            </el-button>
          </template>
          <el-button link type="primary" @click="openEdit(row as AdminUserPublic)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <el-button
            v-if="row.status !== 'pending'"
            link
            :type="row.status === 'active' ? 'warning' : 'success'"
            @click="toggleStatus(row as AdminUserPublic)"
          >
            {{ row.status === 'active' ? t('mbbrowser.users.actions.disableLabel') : t('mbbrowser.users.actions.enableLabel') }}
          </el-button>
          <el-button
            v-if="row.status !== 'pending'"
            link
            type="primary"
            data-testid="admin-user-trial"
            @click="openTrial(row as AdminUserPublic)"
          >
            {{ t('mbbrowser.users.trial.action') }}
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
          <el-select v-model="form.status" class="w-full" :disabled="editingStatus === 'pending'">
            <el-option v-if="editingStatus === 'pending'" :label="t('mbbrowser.users.statuses.pending')" value="pending" />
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

    <el-dialog
      :model-value="approveTarget !== null"
      :title="approveTarget ? t('mbbrowser.users.approve.title', { username: approveTarget.username }) : ''"
      width="460px"
      data-testid="admin-user-approve-dialog"
      @update:model-value="value => { if (!value) approveTarget = null }"
    >
      <el-checkbox v-model="approveStartTrial" data-testid="admin-user-approve-trial">
        {{ t('mbbrowser.users.approve.startTrial') }}
      </el-checkbox>
      <p class="mt-2 text-xs text-gray-500">
        {{ t('mbbrowser.users.approve.startTrialHint') }}
      </p>
      <template #footer>
        <el-button @click="approveTarget = null">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="approving" data-testid="admin-user-approve-confirm" @click="confirmApprove">
          {{ t('mbbrowser.users.approve.confirm') }}
        </el-button>
      </template>
    </el-dialog>

    <el-dialog
      :model-value="trialTarget !== null"
      :title="trialTarget ? t('mbbrowser.users.trial.title', { username: trialTarget.username }) : ''"
      width="520px"
      data-testid="admin-user-trial-dialog"
      @update:model-value="value => { if (!value) trialTarget = null }"
    >
      <el-form v-if="trialTarget" label-width="120px">
        <el-form-item :label="t('mbbrowser.users.trial.current')">
          <span v-if="trialState(trialTarget.trialExpiresAt) !== 'none'">
            {{ formatDateValue(trialTarget.trialExpiresAt) }}
            <el-tag v-if="trialState(trialTarget.trialExpiresAt) === 'expired'" type="danger" size="small" class="ml-1">
              {{ t('mbbrowser.users.trialExpired') }}
            </el-tag>
          </span>
          <span v-else class="text-gray-500">{{ t('mbbrowser.users.trialNone') }}</span>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.users.trial.extendDays')">
          <el-input-number
            v-model="trialExtendDays"
            :min="1"
            :max="3650"
            :step="1"
            :precision="0"
            data-testid="admin-user-trial-extend-days"
          />
          <el-button class="ml-2" :loading="savingTrial" data-testid="admin-user-trial-extend" @click="extendTrial">
            {{ t('mbbrowser.users.trial.extend') }}
          </el-button>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.users.trial.setDate')">
          <el-date-picker
            v-model="trialDate"
            type="datetime"
            data-testid="admin-user-trial-date"
          />
          <el-button class="ml-2" :loading="savingTrial" data-testid="admin-user-trial-set-date" @click="setTrialDate">
            {{ t('mbbrowser.users.trial.applyDate') }}
          </el-button>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button
          v-if="trialTarget?.trialExpiresAt"
          type="warning"
          :loading="savingTrial"
          data-testid="admin-user-trial-clear"
          @click="clearTrial"
        >
          {{ t('mbbrowser.users.trial.clear') }}
        </el-button>
        <el-button @click="trialTarget = null">
          {{ t('mbbrowser.common.close') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
