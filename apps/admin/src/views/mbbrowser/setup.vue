<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AuthSettings, HealthCheckItem, SetupStatusResponse, SnapshotSettings, TrialSettings } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { getTrialSettingsApi, updateTrialSettingsApi } from '@/api/admin-users'
import { useApiErrorMessage } from '@/utils/api-error'
import {
  findInvalidTrialField,
  TRIAL_FIELD_LIMITS,
  trialFormToInput,
  type TrialSettingsForm,
  trialSettingsToForm,
} from '@/utils/trial-settings'
import { ElMessage } from 'element-plus'

defineOptions({ name: 'MbSetup' })

const status = ref<SetupStatusResponse | null>(null)
const authSettings = ref<AuthSettings | null>(null)
const snapshotSettings = ref<SnapshotSettings | null>(null)
const loading = ref(false)
const savingAuth = ref(false)
const savingSnapshot = ref(false)
const ttlHours = ref(2)
// 会话绝对上限（天）；refresh 滑动续期不超过登录时间 + 该值
const sessionMaxDays = ref(30)
const snapshotMaxCount = ref(20)
const backupLastAt = ref<string | null>(null)
const backupLastOk = ref<boolean | null>(null)
const runningBackup = ref(false)
const { t, te } = useI18n()
const apiErrorMessage = useApiErrorMessage()

// ADR-023：试用账号配额
const trialSettings = ref<TrialSettings | null>(null)
const trialForm = ref<TrialSettingsForm | null>(null)
const savingTrial = ref(false)

const ttlHint = computed(() => {
  const max = authSettings.value?.maxTokenTtlSeconds ?? 86_400
  return t('mbbrowser.setup.token.ttlHint', { maxHours: Math.floor(max / 3600) })
})

const snapshotHint = computed(() => {
  const min = snapshotSettings.value?.minSnapshotMaxCount ?? 5
  const max = snapshotSettings.value?.maxSnapshotMaxCount ?? 100
  return t('mbbrowser.setup.snapshot.hint', { min, max })
})

const backupSummary = computed(() => {
  if (!backupLastAt.value)
    return t('mbbrowser.setup.backup.never')
  const okLabel = backupLastOk.value === true
    ? t('mbbrowser.setup.backup.ok')
    : backupLastOk.value === false
      ? t('mbbrowser.setup.backup.failed')
      : t('mbbrowser.common.emDash')
  return t('mbbrowser.setup.backup.summary', { at: backupLastAt.value, ok: okLabel })
})

/** 不阻塞 ready 的检查项：Worker proxy 可用、备份新鲜度由 Setup 单独提示。 */
const OPTIONAL_CHECK_IDS = new Set(['r2_direct', 'd1_backup'])
const failedChecks = computed(() => (status.value?.checks ?? []).filter(item => !item.ok))
const failedOptionalChecks = computed(() =>
  failedChecks.value.filter(item => OPTIONAL_CHECK_IDS.has(item.id)),
)

const alertTitle = computed(() => {
  if (!status.value)
    return ''
  if (!status.value.ready)
    return t('mbbrowser.setup.alertIncomplete')
  if (failedOptionalChecks.value.length === 1)
    return t('mbbrowser.setup.alertReadyWithOne')
  if (failedOptionalChecks.value.length > 1)
    return t('mbbrowser.setup.alertReadyWithWarnings', { count: failedOptionalChecks.value.length })
  return t('mbbrowser.setup.alertReady')
})

const alertType = computed<'success' | 'warning' | 'error'>(() => {
  if (!status.value || !status.value.ready)
    return 'error'
  return failedOptionalChecks.value.length > 0 ? 'warning' : 'success'
})

function checkTagType(row: Partial<HealthCheckItem>): 'success' | 'warning' | 'danger' {
  if (row.ok)
    return 'success'
  return OPTIONAL_CHECK_IDS.has(row.id ?? '') ? 'warning' : 'danger'
}

function checkTagLabel(row: Partial<HealthCheckItem>): string {
  if (row.ok)
    return t('mbbrowser.setup.table.ok')
  return OPTIONAL_CHECK_IDS.has(row.id ?? '')
    ? t('mbbrowser.setup.table.pending')
    : t('mbbrowser.setup.table.fail')
}

function checkLabel(row: Partial<HealthCheckItem>): string {
  const key = `mbbrowser.setup.checkLabels.${row.id ?? ''}`
  return te(key) ? t(key) : (row.label ?? row.id ?? '')
}

function checkMessage(row: Partial<HealthCheckItem>): string {
  if (row.messageCode) {
    const key = `mbbrowser.setup.checkMessages.${row.messageCode}`
    if (te(key))
      return t(key, row.messageParams ?? {})
  }
  return row.message ?? t('mbbrowser.common.emDash')
}

/** 原始英文/错误详情只作为 hover 技术信息，不替代本地化主文案。 */
function checkDetail(row: Partial<HealthCheckItem>): string | undefined {
  if (!row.message)
    return undefined
  const localized = checkMessage(row)
  return localized === row.message ? undefined : row.message
}

async function fetchStatus() {
  loading.value = true
  try {
    const api = await getMbApi()
    const [setupStatus, settings, snapshot, backup] = await Promise.all([
      api.getSetupStatus(),
      api.getAuthSettings(),
      api.getSnapshotSettings(),
      api.getD1BackupStatus(),
    ])
    status.value = setupStatus
    authSettings.value = settings
    ttlHours.value = Math.round((settings.tokenTtlSeconds / 3600) * 100) / 100
    if (settings.sessionMaxAgeSeconds)
      sessionMaxDays.value = Math.round(settings.sessionMaxAgeSeconds / 86400)
    snapshotSettings.value = snapshot
    snapshotMaxCount.value = snapshot.snapshotMaxCount
    backupLastAt.value = backup.lastAt
    backupLastOk.value = backup.lastOk
  }
  catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('mbbrowser.setup.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

async function saveAuthSettings() {
  if (!authSettings.value)
    return
  savingAuth.value = true
  try {
    const tokenTtlSeconds = Math.round(ttlHours.value * 3600)
    const api = await getMbApi()
    authSettings.value = await api.updateAuthSettings({
      tokenTtlSeconds,
      sessionMaxAgeSeconds: Math.round(sessionMaxDays.value) * 86400,
    })
    ttlHours.value = Math.round((authSettings.value.tokenTtlSeconds / 3600) * 100) / 100
    if (authSettings.value.sessionMaxAgeSeconds)
      sessionMaxDays.value = Math.round(authSettings.value.sessionMaxAgeSeconds / 86400)
    ElMessage.success(t('mbbrowser.setup.saved'))
  }
  catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('mbbrowser.setup.saveFailed'))
  }
  finally {
    savingAuth.value = false
  }
}

async function saveSnapshotSettings() {
  savingSnapshot.value = true
  try {
    const api = await getMbApi()
    snapshotSettings.value = await api.updateSnapshotSettings({
      snapshotMaxCount: snapshotMaxCount.value,
    })
    snapshotMaxCount.value = snapshotSettings.value.snapshotMaxCount
    ElMessage.success(t('mbbrowser.setup.snapshot.saved'))
  }
  catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('mbbrowser.setup.snapshot.saveFailed'))
  }
  finally {
    savingSnapshot.value = false
  }
}

async function runBackupNow() {
  runningBackup.value = true
  try {
    const api = await getMbApi()
    const result = await api.runD1Backup()
    ElMessage.success(t('mbbrowser.setup.backup.ran', { prefix: result.prefix }))
    await fetchStatus()
  }
  catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('mbbrowser.setup.backup.runFailed'))
  }
  finally {
    runningBackup.value = false
  }
}

async function fetchTrialSettings() {
  try {
    const settings = await getTrialSettingsApi()
    trialSettings.value = settings
    trialForm.value = trialSettingsToForm(settings)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.setup.trial.loadFailed'))
  }
}

async function saveTrialSettings() {
  if (!trialForm.value)
    return
  const invalid = findInvalidTrialField(trialForm.value)
  if (invalid) {
    ElMessage.warning(t('mbbrowser.setup.trial.invalid', {
      ...TRIAL_FIELD_LIMITS[invalid],
      field: t(`mbbrowser.setup.trial.${invalid}`),
    }))
    return
  }
  savingTrial.value = true
  try {
    const settings = await updateTrialSettingsApi(trialFormToInput(trialForm.value, trialSettings.value))
    trialSettings.value = settings
    trialForm.value = trialSettingsToForm(settings)
    ElMessage.success(t('mbbrowser.setup.trial.saved'))
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.setup.trial.saveFailed'))
  }
  finally {
    savingTrial.value = false
  }
}

function refreshAll() {
  void fetchStatus()
  void fetchTrialSettings()
}

onMounted(refreshAll)
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.setup.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.setup.description') }}
        </p>
      </div>
      <el-button :loading="loading" @click="refreshAll">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
    </div>

    <el-alert
      v-if="status"
      :title="alertTitle"
      :type="alertType"
      :closable="false"
      class="mb-4"
      show-icon
    />

    <el-table v-loading="loading" :data="status?.checks ?? []" stripe border>
      <el-table-column :label="t('mbbrowser.setup.table.status')" width="120">
        <template #default="{ row }">
          <el-tag :type="checkTagType(row)" size="small">
            {{ checkTagLabel(row) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.setup.table.check')" min-width="220">
        <template #default="{ row }">
          {{ checkLabel(row) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.setup.table.details')" min-width="320">
        <template #default="{ row }">
          <span class="text-sm text-gray-600" :title="checkDetail(row)">{{ checkMessage(row) }}</span>
        </template>
      </el-table-column>
    </el-table>

    <div class="mt-6 rounded border border-gray-200 p-4">
      <div class="mb-3 flex items-center justify-between">
        <div>
          <h3 class="text-base font-semibold">
            {{ t('mbbrowser.setup.backup.title') }}
          </h3>
          <p class="text-sm text-gray-500">
            {{ t('mbbrowser.setup.backup.description') }}
          </p>
        </div>
        <el-button type="primary" :loading="runningBackup" @click="runBackupNow">
          {{ t('mbbrowser.setup.backup.runNow') }}
        </el-button>
      </div>
      <p class="text-sm text-gray-600">
        <span class="font-medium">{{ t('mbbrowser.setup.backup.lastLabel') }}</span>
        {{ backupSummary }}
      </p>
    </div>

    <div class="mt-6 rounded border border-gray-200 p-4">
      <div class="mb-3 flex items-center justify-between">
        <div>
          <h3 class="text-base font-semibold">
            {{ t('mbbrowser.setup.token.title') }}
          </h3>
          <p class="text-sm text-gray-500">
            {{ ttlHint }}
          </p>
        </div>
        <el-button type="primary" :loading="savingAuth" @click="saveAuthSettings">
          {{ t('mbbrowser.setup.token.save') }}
        </el-button>
      </div>
      <el-form label-width="160px" class="max-w-xl">
        <el-form-item :label="t('mbbrowser.setup.token.tokenLifetime')">
          <el-input-number
            v-model="ttlHours"
            :min="0.083"
            :max="24"
            :step="0.5"
            :precision="2"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.token.sessionMaxAge')">
          <el-input-number
            v-model="sessionMaxDays"
            data-testid="setup-session-max-days"
            :min="1"
            :max="365"
            :step="1"
            :precision="0"
          />
          <span class="ml-2 text-xs text-gray-500">{{ t('mbbrowser.setup.token.sessionMaxAgeHint') }}</span>
        </el-form-item>
        <el-form-item v-if="authSettings" :label="t('mbbrowser.setup.token.currentTtl')">
          <span class="text-sm text-gray-600">{{ t('mbbrowser.setup.token.currentTtlSeconds', { seconds: authSettings.tokenTtlSeconds }) }}</span>
        </el-form-item>
      </el-form>
    </div>

    <div class="mt-6 rounded border border-gray-200 p-4">
      <div class="mb-3 flex items-center justify-between">
        <div>
          <h3 class="text-base font-semibold">
            {{ t('mbbrowser.setup.snapshot.title') }}
          </h3>
          <p class="text-sm text-gray-500">
            {{ snapshotHint }}
          </p>
        </div>
        <el-button type="primary" :loading="savingSnapshot" @click="saveSnapshotSettings">
          {{ t('mbbrowser.setup.snapshot.save') }}
        </el-button>
      </div>
      <el-form label-width="220px" class="max-w-xl">
        <el-form-item :label="t('mbbrowser.setup.snapshot.maxCount')">
          <el-input-number
            v-model="snapshotMaxCount"
            :min="snapshotSettings?.minSnapshotMaxCount ?? 5"
            :max="snapshotSettings?.maxSnapshotMaxCount ?? 100"
            :step="1"
            :precision="0"
          />
        </el-form-item>
      </el-form>
    </div>

    <div class="mt-6 rounded border border-gray-200 p-4" data-testid="setup-trial-settings">
      <div class="mb-3 flex items-center justify-between">
        <div>
          <h3 class="text-base font-semibold">
            {{ t('mbbrowser.setup.trial.title') }}
          </h3>
          <p class="text-sm text-gray-500">
            {{ t('mbbrowser.setup.trial.description') }}
          </p>
        </div>
        <el-button
          type="primary"
          :loading="savingTrial"
          :disabled="!trialForm"
          data-testid="setup-trial-save"
          @click="saveTrialSettings"
        >
          {{ t('mbbrowser.setup.trial.save') }}
        </el-button>
      </div>
      <el-form v-if="trialForm" label-width="220px" class="max-w-2xl">
        <el-form-item :label="t('mbbrowser.setup.trial.maxBrowsers')">
          <el-input-number
            v-model="trialForm.maxBrowsers"
            data-testid="setup-trial-max-browsers"
            :min="TRIAL_FIELD_LIMITS.maxBrowsers.min"
            :max="TRIAL_FIELD_LIMITS.maxBrowsers.max"
            :step="1"
            :precision="0"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.trial.maxStorageMiB')">
          <el-input-number
            v-model="trialForm.maxStorageMiB"
            data-testid="setup-trial-max-storage"
            :min="TRIAL_FIELD_LIMITS.maxStorageMiB.min"
            :max="TRIAL_FIELD_LIMITS.maxStorageMiB.max"
            :step="50"
            :precision="0"
          />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.trial.durationDays')">
          <el-input-number
            v-model="trialForm.durationDays"
            data-testid="setup-trial-duration-days"
            :min="TRIAL_FIELD_LIMITS.durationDays.min"
            :max="TRIAL_FIELD_LIMITS.durationDays.max"
            :step="1"
            :precision="0"
          />
          <span class="ml-2 text-xs text-gray-500">{{ t('mbbrowser.setup.trial.durationDaysHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.trial.allowPackageExport')">
          <el-switch v-model="trialForm.allowPackageExport" data-testid="setup-trial-allow-package-export" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.trial.allowProxyProfiles')">
          <el-switch v-model="trialForm.allowProxyProfiles" data-testid="setup-trial-allow-proxy-profiles" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.trial.maxPending')">
          <el-input-number
            v-model="trialForm.maxPending"
            data-testid="setup-trial-max-pending"
            :min="TRIAL_FIELD_LIMITS.maxPending.min"
            :max="TRIAL_FIELD_LIMITS.maxPending.max"
            :step="1"
            :precision="0"
          />
          <span class="ml-2 text-xs text-gray-500">{{ t('mbbrowser.setup.trial.maxPendingHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('mbbrowser.setup.trial.minGithubAccountAgeDays')">
          <el-input-number
            v-model="trialForm.minGithubAccountAgeDays"
            data-testid="setup-trial-min-github-age"
            :min="TRIAL_FIELD_LIMITS.minGithubAccountAgeDays.min"
            :max="TRIAL_FIELD_LIMITS.minGithubAccountAgeDays.max"
            :step="1"
            :precision="0"
          />
          <span class="ml-2 text-xs text-gray-500">{{ t('mbbrowser.setup.trial.minGithubAccountAgeDaysHint') }}</span>
        </el-form-item>
      </el-form>
    </div>

    <div class="mt-6 rounded border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
      <p class="mb-2 font-medium">
        {{ t('mbbrowser.setup.nextSteps.title') }}
      </p>
      <ul class="list-disc space-y-1 pl-5">
        <li>{{ t('mbbrowser.setup.nextSteps.d1', { cmd: 'pnpm migrate:local / pnpm migrate:remote' }) }}</li>
        <li>{{ t('mbbrowser.setup.nextSteps.cloudflare') }}</li>
        <li>{{ t('mbbrowser.setup.nextSteps.secrets', { doc: 'docs/deployment.md' }) }}</li>
        <li>{{ t('mbbrowser.setup.nextSteps.directR2', { cmd: 'pnpm test:r2' }) }}</li>
      </ul>
    </div>
  </div>
</template>
