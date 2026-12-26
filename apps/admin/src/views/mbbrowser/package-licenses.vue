<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage, ElMessageBox } from 'element-plus'
import type {
  PackageLicenseActivationSummary,
  PackageLicenseLaunchSummary,
  PackageLicenseSummary,
} from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'

defineOptions({ name: 'MbPackageLicenses' })

const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

const licenses = ref<PackageLicenseSummary[]>([])
/** 服务端不返回总数；取满即视为可能被截断。 */
const LIST_LIMIT = 200
const truncated = computed(() => licenses.value.length >= LIST_LIMIT)
const loading = ref(false)
const browserFilter = ref('')
const statusFilter = ref<'' | PackageLicenseSummary['status']>('')
const actingId = ref<string | null>(null)

const activationVisible = ref(false)
const launchVisible = ref(false)
const activationTarget = ref<PackageLicenseSummary | null>(null)
const launchTarget = ref<PackageLicenseSummary | null>(null)
const activations = ref<PackageLicenseActivationSummary[]>([])
const launches = ref<PackageLicenseLaunchSummary[]>([])
const detailLoading = ref(false)

const filtered = computed(() => {
  if (!statusFilter.value)
    return licenses.value
  return licenses.value.filter(license => license.status === statusFilter.value)
})

const totalRemaining = computed(() =>
  licenses.value.reduce((sum, license) => sum + (license.remainingLaunches ?? 0), 0),
)

function asLicense(row: unknown): PackageLicenseSummary {
  return row as PackageLicenseSummary
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

function statusLabel(status: PackageLicenseSummary['status']): string {
  const key = `mbbrowser.packageLicenses.status.${status}` as const
  return te(key) ? t(key) : status
}

function statusTagType(status: PackageLicenseSummary['status']): 'success' | 'warning' | 'info' | 'danger' {
  if (status === 'active')
    return 'success'
  if (status === 'exhausted')
    return 'warning'
  if (status === 'revoked')
    return 'danger'
  return 'info'
}

function launchText(license: PackageLicenseSummary): string {
  return license.maxLaunches === null
    ? `${license.launchCount} / ∞`
    : `${license.launchCount} / ${license.maxLaunches}`
}

async function fetchData(): Promise<void> {
  loading.value = true
  try {
    licenses.value = await (await getMbApi()).listAdminPackageLicenses(
      browserFilter.value.trim() || undefined,
      LIST_LIMIT,
    )
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.packageLicenses.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

async function openActivations(license: PackageLicenseSummary): Promise<void> {
  activationTarget.value = license
  activations.value = []
  activationVisible.value = true
  detailLoading.value = true
  try {
    activations.value = await (await getMbApi()).listAdminPackageLicenseActivations(license.id)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.packageLicenses.loadFailed'))
  }
  finally {
    detailLoading.value = false
  }
}

async function openLaunches(license: PackageLicenseSummary): Promise<void> {
  launchTarget.value = license
  launches.value = []
  launchVisible.value = true
  detailLoading.value = true
  try {
    launches.value = await (await getMbApi()).listAdminPackageLicenseLaunches(license.id)
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.packageLicenses.loadFailed'))
  }
  finally {
    detailLoading.value = false
  }
}

async function revoke(license: PackageLicenseSummary): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.packageLicenses.revokeConfirm', { packageId: license.packageId }),
      t('mbbrowser.packageLicenses.revoke'),
      { type: 'warning' },
    )
  }
  catch {
    return
  }
  actingId.value = license.id
  try {
    await (await getMbApi()).revokeAdminPackageLicense(license.id, {})
    ElMessage.success(t('mbbrowser.packageLicenses.revoked'))
    await fetchData()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    actingId.value = null
  }
}

async function resetMachine(license: PackageLicenseSummary): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.packageLicenses.resetMachineConfirm', { packageId: license.packageId }),
      t('mbbrowser.packageLicenses.resetMachine'),
      { type: 'warning' },
    )
  }
  catch {
    return
  }
  actingId.value = license.id
  try {
    const result = await (await getMbApi()).resetAdminPackageLicenseMachine(license.id, {})
    ElMessage.success(t('mbbrowser.packageLicenses.resetMachineDone', { count: result.revoked }))
    await fetchData()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.saveFailed'))
  }
  finally {
    actingId.value = null
  }
}

onMounted(() => {
  void fetchData()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4">
      <h2 class="text-lg font-semibold">
        {{ t('mbbrowser.packageLicenses.title') }}
      </h2>
      <p class="text-sm text-gray-500">
        {{ t('mbbrowser.packageLicenses.description') }}
      </p>
    </div>

    <div class="mb-4 flex flex-wrap items-center gap-3">
      <el-input
        v-model="browserFilter"
        clearable
        :placeholder="t('mbbrowser.packageLicenses.browserFilter')"
        style="width: 280px"
        data-testid="admin-package-license-browser"
        @keydown.enter="fetchData"
      />
      <el-select v-model="statusFilter" style="width: 150px">
        <el-option value="" :label="t('mbbrowser.packageLicenses.allStatuses')" />
        <el-option value="active" :label="statusLabel('active')" />
        <el-option value="exhausted" :label="statusLabel('exhausted')" />
        <el-option value="expired" :label="statusLabel('expired')" />
        <el-option value="revoked" :label="statusLabel('revoked')" />
      </el-select>
      <el-button :loading="loading" @click="fetchData">
        {{ t('mbbrowser.common.refresh') }}
      </el-button>
      <span class="text-sm text-gray-500">
        {{ t('mbbrowser.packageLicenses.summary', { total: licenses.length, remaining: totalRemaining }) }}
      </span>
    </div>

    <el-table v-loading="loading" :data="filtered" border data-testid="admin-package-license-table">
      <el-table-column prop="packageId" :label="t('mbbrowser.packageLicenses.packageId')" min-width="200" show-overflow-tooltip />
      <el-table-column prop="browserId" :label="t('mbbrowser.packageLicenses.browserId')" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">
          {{ row.browserId ?? t('mbbrowser.common.emDash') }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.status')" width="110">
        <template #default="{ row }">
          <el-tag :type="statusTagType(row.status)">
            {{ statusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="mode" :label="t('mbbrowser.packageLicenses.mode')" width="90" />
      <el-table-column :label="t('mbbrowser.packageLicenses.launches')" width="120">
        <template #default="{ row }">
          {{ launchText(asLicense(row)) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.packageLicenses.expiresAt')" min-width="160">
        <template #default="{ row }">
          {{ formatDateValue(row.expiresAt) }}
        </template>
      </el-table-column>
      <el-table-column prop="activationCount" :label="t('mbbrowser.packageLicenses.activations')" width="90" />
      <el-table-column :label="t('mbbrowser.packageLicenses.lastLaunchAt')" min-width="160">
        <template #default="{ row }">
          {{ formatDateValue(row.lastLaunchAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="300" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openActivations(asLicense(row))">
            {{ t('mbbrowser.packageLicenses.viewActivations') }}
          </el-button>
          <el-button link type="primary" @click="openLaunches(asLicense(row))">
            {{ t('mbbrowser.packageLicenses.viewLaunches') }}
          </el-button>
          <el-button
            link
            type="warning"
            :disabled="row.status === 'revoked'"
            :loading="actingId === row.id"
            @click="resetMachine(asLicense(row))"
          >
            {{ t('mbbrowser.packageLicenses.resetMachine') }}
          </el-button>
          <el-button
            link
            type="danger"
            :disabled="row.status === 'revoked'"
            :loading="actingId === row.id"
            @click="revoke(asLicense(row))"
          >
            {{ t('mbbrowser.packageLicenses.revoke') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>
    <p v-if="truncated" class="mt-2 text-xs text-gray-500" data-testid="list-truncated-hint">
      {{ t('mbbrowser.common.truncatedHint', { count: LIST_LIMIT }) }}
    </p>

    <el-dialog
      v-model="activationVisible"
      :title="t('mbbrowser.packageLicenses.activationsTitle', { packageId: activationTarget?.packageId ?? '' })"
      width="760px"
    >
      <el-table v-loading="detailLoading" :data="activations" border>
        <el-table-column prop="machineLabel" :label="t('mbbrowser.packageLicenses.machineLabel')" min-width="140" />
        <el-table-column prop="machineHash" :label="t('mbbrowser.packageLicenses.machineHash')" min-width="180" show-overflow-tooltip />
        <el-table-column :label="t('mbbrowser.common.status')" width="100">
          <template #default="{ row }">
            <el-tag :type="row.status === 'active' ? 'success' : 'info'">
              {{ row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('mbbrowser.packageLicenses.firstSeenAt')" min-width="160">
          <template #default="{ row }">
            {{ formatDateValue(row.firstSeenAt) }}
          </template>
        </el-table-column>
        <el-table-column :label="t('mbbrowser.packageLicenses.lastSeenAt')" min-width="160">
          <template #default="{ row }">
            {{ formatDateValue(row.lastSeenAt) }}
          </template>
        </el-table-column>
      </el-table>
    </el-dialog>

    <el-dialog
      v-model="launchVisible"
      :title="t('mbbrowser.packageLicenses.launchesTitle', { packageId: launchTarget?.packageId ?? '' })"
      width="820px"
    >
      <el-table v-loading="detailLoading" :data="launches" border>
        <el-table-column prop="launchesGranted" :label="t('mbbrowser.packageLicenses.granted')" width="90" />
        <el-table-column prop="launchCountAfter" :label="t('mbbrowser.packageLicenses.countAfter')" width="100" />
        <el-table-column :label="t('mbbrowser.packageLicenses.issuedAt')" min-width="160">
          <template #default="{ row }">
            {{ formatDateValue(row.issuedAt) }}
          </template>
        </el-table-column>
        <el-table-column :label="t('mbbrowser.packageLicenses.leaseExpiresAt')" min-width="160">
          <template #default="{ row }">
            {{ formatDateValue(row.expiresAt) }}
          </template>
        </el-table-column>
        <el-table-column prop="ip" :label="t('mbbrowser.packageLicenses.ip')" width="140" />
      </el-table>
    </el-dialog>
  </div>
</template>