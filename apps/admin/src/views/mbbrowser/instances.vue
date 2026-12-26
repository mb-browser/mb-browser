<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminLockView, BrowserPlatform, Instance, InstanceStatus } from '@mb-browser/shared'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbInstances' })

const instances = ref<Instance[]>([])
/** `GET /api/instances` 的服务端默认条数；不返回总数，取满即视为可能被截断。 */
const LIST_LIMIT = 200
const truncated = computed(() => instances.value.length >= LIST_LIMIT)
const locks = ref<AdminLockView[]>([])
const loading = ref(false)
const releasingBrowserId = ref<string | null>(null)
let timer: ReturnType<typeof setInterval> | undefined
const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()

function formatPlatform(platform: BrowserPlatform | null | undefined): string {
  if (!platform)
    return t('mbbrowser.common.emDash')
  const key = `mbbrowser.instances.platforms.${platform}` as const
  return te(key) ? t(key) : platform
}

function formatStatus(status: InstanceStatus | string | null | undefined): string {
  if (!status)
    return t('mbbrowser.common.emDash')
  const key = `mbbrowser.instances.statuses.${status}` as const
  return te(key) ? t(key) : status
}

function formatDateValue(value: string | null | undefined): string {
  return formatDate(value, locale.value, t('mbbrowser.common.emDash'))
}

async function fetchData() {
  loading.value = true
  try {
    const api = await getMbApi()
    const [instanceList, lockResult] = await Promise.all([
      api.listInstances(),
      api.listAdminLocks(),
    ])
    instances.value = instanceList
    locks.value = lockResult.locks
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.instances.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

// 运维后门——强制释放云端锁（A 端复活后会走冲突/分叉流程）
async function forceRelease(lock: AdminLockView) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.instances.forceReleaseConfirm', {
        name: lock.browserName,
        holder: lock.holderInstanceId,
      }),
      t('mbbrowser.instances.forceRelease'),
      { type: 'warning' },
    )
  }
  catch {
    return
  }

  releasingBrowserId.value = lock.browserId
  try {
    const api = await getMbApi()
    const result = await api.forceReleaseLock(lock.browserId, 'admin instances page')
    if (result.released)
      ElMessage.success(t('mbbrowser.instances.released', { name: lock.browserName }))
    else if (result.holderChanged)
      ElMessage.warning(t('mbbrowser.instances.holderChanged', { name: lock.browserName }))
    else
      ElMessage.warning(t('mbbrowser.instances.noLock'))
    await fetchData()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.instances.releaseFailed'))
  }
  finally {
    releasingBrowserId.value = null
  }
}

onMounted(() => {
  void fetchData()
  timer = setInterval(() => void fetchData(), 10_000)
})

onUnmounted(() => {
  if (timer)
    clearInterval(timer)
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4">
      <el-button @click="fetchData">
        {{ t('mbbrowser.instances.refresh') }}
      </el-button>
      <span class="ml-3 text-sm text-gray-500">{{ t('mbbrowser.instances.autoRefresh') }}</span>
    </div>

    <h2 class="mb-2 text-base font-medium">
      {{ t('mbbrowser.instances.locksTitle') }}
    </h2>
    <el-table
      v-loading="loading"
      :data="locks"
      stripe
      class="mb-6"
      data-testid="admin-locks-table"
    >
      <el-table-column prop="browserName" :label="t('mbbrowser.instances.table.lockBrowser')" min-width="160" />
      <el-table-column prop="holderInstanceId" :label="t('mbbrowser.instances.table.lockHolder')" min-width="260" />
      <el-table-column :label="t('mbbrowser.instances.table.lockMachine')" min-width="140">
        <template #default="{ row }">
          {{ (row as AdminLockView).holderMachineId ?? t('mbbrowser.common.emDash') }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.platform')" min-width="100">
        <template #default="{ row }">
          {{ formatPlatform((row as AdminLockView).holderPlatform as BrowserPlatform | null) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.lockHeartbeat')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as AdminLockView).holderLastHeartbeatAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.lockExpires')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as AdminLockView).expiresAt) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.lockState')" min-width="100">
        <template #default="{ row }">
          <el-tag :type="(row as AdminLockView).stale ? 'danger' : 'success'" size="small">
            {{ (row as AdminLockView).stale ? t('mbbrowser.instances.staleTag') : t('mbbrowser.instances.onlineTag') }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.actions')" width="140" fixed="right">
        <template #default="{ row }">
          <el-button
            size="small"
            type="danger"
            :loading="releasingBrowserId === (row as AdminLockView).browserId"
            data-testid="admin-force-release"
            @click="forceRelease(row as AdminLockView)"
          >
            {{ t('mbbrowser.instances.forceRelease') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <h2 class="mb-2 text-base font-medium">
      {{ t('mbbrowser.instances.instancesTitle') }}
    </h2>
    <el-table v-loading="loading" :data="instances" stripe>
      <el-table-column prop="browserId" :label="t('mbbrowser.instances.table.browserId')" min-width="280" />
      <el-table-column prop="machineId" :label="t('mbbrowser.instances.table.machine')" min-width="160" />
      <el-table-column :label="t('mbbrowser.instances.table.platform')" min-width="120">
        <template #default="{ row }">
          {{ formatPlatform((row as Instance).platform) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.status')" min-width="120">
        <template #default="{ row }">
          {{ formatStatus((row as Instance).status) }}
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.instances.table.lastHeartbeat')" min-width="180">
        <template #default="{ row }">
          {{ formatDateValue((row as Instance).lastHeartbeatAt) }}
        </template>
      </el-table-column>
    </el-table>
    <p v-if="truncated" class="mt-2 text-xs text-gray-500" data-testid="list-truncated-hint">
      {{ t('mbbrowser.common.truncatedHint', { count: LIST_LIMIT }) }}
    </p>
  </div>
</template>
