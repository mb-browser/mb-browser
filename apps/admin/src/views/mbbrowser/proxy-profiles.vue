<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  clashProxyToNode,
  parseProxyLink,
  proxyNodeToClash,
  ProxyNodeError,
  type AdminUserPublic,
  type ProxyCoreParsedNode,
  type ProxyCoreProfileConfig,
  type ProxyCoreProtocol,
  type ProxyProfileDetail,
  type ProxyProfileGrant,
  type ProxyProfileInput,
  type ProxyProfileKind,
  type ProxyProfileSummary,
  type ProxyProfileUpdateInput,
} from '@mb-browser/shared'
import YAML from 'yaml'
import { getMbApi } from '@/utils/mb-api'
import { useApiErrorMessage } from '@/utils/api-error'
import { formatDate } from '@/utils/format-date'
import { ElMessage, ElMessageBox } from 'element-plus'

defineOptions({ name: 'MbProxyProfiles' })

const { t, te, locale } = useI18n()
const apiErrorMessage = useApiErrorMessage()
const profiles = ref<ProxyProfileSummary[]>([])
const loading = ref(false)
const saving = ref(false)
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)

function emptyForm() {
  return {
    name: '',
    kind: 'core' as ProxyProfileKind,
    // endpoint
    server: '',
    username: '',
    password: '',
    bypass: '',
    // core：协议由链接 scheme / YAML type 识别，不单独选
    inputMode: 'link' as 'link' | 'yaml',
    link: '',
    yamlText: '',
  }
}

const form = ref(emptyForm())

async function fetchProfiles() {
  loading.value = true
  try {
    profiles.value = await (await getMbApi()).listProxyProfiles()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.proxyProfiles.loadFailed'))
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  editingId.value = null
  form.value = emptyForm()
  dialogVisible.value = true
}

async function openEdit(row: ProxyProfileSummary) {
  try {
    const detail: ProxyProfileDetail = await (await getMbApi()).getProxyProfile(row.id)
    const next = emptyForm()
    next.name = detail.name
    next.kind = detail.kind
    if (detail.kind === 'endpoint') {
      const config = detail.config as { server?: string, username?: string | null, password?: string | null, bypass?: string | null }
      next.server = config.server ?? ''
      next.username = config.username ?? ''
      next.password = config.password ?? ''
      next.bypass = config.bypass ?? ''
    }
    else {
      const config = detail.config as ProxyCoreProfileConfig
      if (config.node) {
        next.inputMode = 'yaml'
        next.yamlText = YAML.stringify([proxyNodeToClash({ protocol: config.protocol, node: config.node } as ProxyCoreParsedNode)])
      }
      else {
        next.inputMode = 'link'
        next.link = config.link ?? ''
      }
    }
    editingId.value = row.id
    form.value = next
    dialogVisible.value = true
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.proxyProfiles.loadFailed'))
  }
}

/**
 * 粘贴的 mihomo/Clash 节点 YAML → 白名单结构化字段（shared/proxy-nodes.ts，服务端还会再校验一次）。
 * 只读取已知键；其余配置（external-controller/tun 等）一律丢弃。
 */
function parseClashNode(text: string): ProxyCoreParsedNode {
  let parsed: unknown
  try {
    parsed = YAML.parse(text)
  }
  catch {
    throw new Error(t('mbbrowser.proxyProfiles.dialog.yamlErrors.invalid'))
  }
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  const first = Array.isArray(parsed)
    ? parsed[0]
    : Array.isArray(root.proxies) ? root.proxies[0] : parsed
  if (!first || typeof first !== 'object' || Array.isArray(first))
    throw new Error(t('mbbrowser.proxyProfiles.dialog.yamlErrors.notObject'))
  try {
    return clashProxyToNode(first)
  }
  catch (e) {
    if (e instanceof ProxyNodeError)
      throw new Error(t('mbbrowser.proxyProfiles.dialog.yamlErrors.invalidNode', { reason: e.message }))
    throw e
  }
}

function parseLink(link: string): ProxyCoreParsedNode {
  try {
    return parseProxyLink(link)
  }
  catch (e) {
    if (e instanceof ProxyNodeError)
      throw new Error(t('mbbrowser.proxyProfiles.dialog.linkInvalid', { reason: e.message }))
    throw e
  }
}

/** 表单里实时显示识别出的协议；输入不完整时不显示。 */
const detectedProtocol = computed<ProxyCoreProtocol | null>(() => {
  if (form.value.kind !== 'core')
    return null
  try {
    return form.value.inputMode === 'yaml'
      ? (form.value.yamlText.trim() ? parseClashNode(form.value.yamlText).protocol : null)
      : (form.value.link.trim() ? parseLink(form.value.link.trim()).protocol : null)
  }
  catch {
    return null
  }
})

function buildConfig() {
  if (form.value.kind === 'endpoint') {
    return {
      server: form.value.server.trim(),
      username: form.value.username.trim() || null,
      password: form.value.password || null,
      bypass: form.value.bypass.trim() || null,
    }
  }
  if (form.value.inputMode === 'yaml') {
    const parsed = parseClashNode(form.value.yamlText)
    return { protocol: parsed.protocol, node: parsed.node }
  }
  const link = form.value.link.trim()
  return { protocol: parseLink(link).protocol, link }
}

function validate(): string | null {
  if (!form.value.name.trim())
    return t('mbbrowser.proxyProfiles.dialog.nameRequired')
  if (form.value.kind === 'endpoint' && !form.value.server.trim())
    return t('mbbrowser.proxyProfiles.dialog.serverRequired')
  if (form.value.kind === 'core') {
    if (form.value.inputMode === 'yaml') {
      if (!form.value.yamlText.trim())
        return t('mbbrowser.proxyProfiles.dialog.yamlRequired')
      try {
        parseClashNode(form.value.yamlText)
      }
      catch (e) {
        return e instanceof Error ? e.message : String(e)
      }
    }
    else if (!form.value.link.trim()) {
      return t('mbbrowser.proxyProfiles.dialog.linkRequired')
    }
    else {
      try {
        parseLink(form.value.link.trim())
      }
      catch (e) {
        return e instanceof Error ? e.message : String(e)
      }
    }
  }
  return null
}

async function saveProfile() {
  const error = validate()
  if (error) {
    ElMessage.error(error)
    return
  }
  saving.value = true
  try {
    const api = await getMbApi()
    const config = buildConfig()
    if (editingId.value) {
      const payload: ProxyProfileUpdateInput = { name: form.value.name.trim(), config }
      await api.updateProxyProfile(editingId.value, payload)
      ElMessage.success(t('mbbrowser.proxyProfiles.updated'))
    }
    else {
      const payload: ProxyProfileInput = { name: form.value.name.trim(), kind: form.value.kind, config }
      await api.createProxyProfile(payload)
      ElMessage.success(t('mbbrowser.proxyProfiles.created'))
    }
    dialogVisible.value = false
    await fetchProfiles()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.proxyProfiles.saveFailed'))
  }
  finally {
    saving.value = false
  }
}

async function removeProfile(row: ProxyProfileSummary) {
  try {
    await ElMessageBox.confirm(
      t('mbbrowser.proxyProfiles.deleteConfirm', { name: row.name }),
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
    await (await getMbApi()).deleteProxyProfile(row.id)
    ElMessage.success(t('mbbrowser.common.deleted'))
    await fetchProfiles()
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.common.deleteFailed'))
  }
}

// 分配。保存时与打开对话框时的名单做差，逐个分配 / 撤销。
const grantsVisible = ref(false)
const grantsLoading = ref(false)
const grantsSaving = ref(false)
const grantsProfile = ref<ProxyProfileSummary | null>(null)
const grants = ref<ProxyProfileGrant[]>([])
const grantCandidates = ref<AdminUserPublic[]>([])
const grantSelection = ref<string[]>([])

async function loadGrants(profileId: string) {
  const api = await getMbApi()
  const [list, users] = await Promise.all([api.listProxyProfileGrants(profileId), api.listUsers()])
  grants.value = list
  // 管理员不受分配限制，服务端也拒绝给管理员分配
  grantCandidates.value = users.filter(user => user.role !== 'admin')
  grantSelection.value = list.map(grant => grant.userId)
}

async function openGrants(row: ProxyProfileSummary) {
  grantsProfile.value = row
  grants.value = []
  grantCandidates.value = []
  grantSelection.value = []
  grantsVisible.value = true
  grantsLoading.value = true
  try {
    await loadGrants(row.id)
  }
  catch (e) {
    grantsVisible.value = false
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.proxyProfiles.grants.loadFailed'))
  }
  finally {
    grantsLoading.value = false
  }
}

async function saveGrants() {
  const profile = grantsProfile.value
  if (!profile)
    return
  const before = new Set(grants.value.map(grant => grant.userId))
  const after = new Set(grantSelection.value)
  const toGrant = [...after].filter(id => !before.has(id))
  const toRevoke = [...before].filter(id => !after.has(id))
  if (toGrant.length === 0 && toRevoke.length === 0) {
    ElMessage.info(t('mbbrowser.proxyProfiles.grants.unchanged'))
    grantsVisible.value = false
    return
  }
  grantsSaving.value = true
  try {
    const api = await getMbApi()
    for (const userId of toRevoke)
      await api.revokeProxyProfileGrant(profile.id, userId)
    for (const userId of toGrant)
      await api.grantProxyProfile(profile.id, userId)
    ElMessage.success(t('mbbrowser.proxyProfiles.grants.saved'))
    grantsVisible.value = false
  }
  catch (e) {
    ElMessage.error(apiErrorMessage(e, 'mbbrowser.proxyProfiles.grants.saveFailed'))
    // 可能只生效了一部分：重新取一次，让界面与服务端一致
    await loadGrants(profile.id).catch(() => {
      grantsVisible.value = false
    })
  }
  finally {
    grantsSaving.value = false
  }
}

function userOptionLabel(user: AdminUserPublic): string {
  return user.nickname ? `${user.username} (${user.nickname})` : user.username
}

function formatTime(iso: string): string {
  return formatDate(iso, locale.value, t('mbbrowser.common.emDash'))
}

function kindLabel(kind: ProxyProfileKind | string): string {
  const key = `mbbrowser.proxyProfiles.kind.${kind}` as const
  return te(key) ? t(key) : kind
}

function protocolLabel(protocol: ProxyCoreProtocol | string): string {
  const key = `mbbrowser.proxyProfiles.protocols.${protocol}` as const
  return te(key) ? t(key) : protocol
}

onMounted(() => {
  void fetchProfiles()
})
</script>

<template>
  <div class="p-4">
    <div class="mb-4 flex items-center justify-between">
      <div>
        <h2 class="text-lg font-semibold">
          {{ t('mbbrowser.proxyProfiles.title') }}
        </h2>
        <p class="text-sm text-gray-500">
          {{ t('mbbrowser.proxyProfiles.description') }}
        </p>
      </div>
      <el-button type="primary" @click="openCreate">
        {{ t('mbbrowser.proxyProfiles.addProfile') }}
      </el-button>
    </div>

    <el-table v-loading="loading" :data="profiles" border stripe>
      <el-table-column prop="name" :label="t('mbbrowser.proxyProfiles.table.name')" min-width="160" />
      <el-table-column :label="t('mbbrowser.proxyProfiles.table.kind')" width="120">
        <template #default="{ row }">
          <el-tag :type="row.kind === 'core' ? 'warning' : 'info'" size="small">
            {{ kindLabel(row.kind) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.proxyProfiles.table.endpoint')" min-width="220">
        <template #default="{ row }">
          <span v-if="row.kind === 'core'" class="font-mono text-xs">
            {{ row.protocol ? protocolLabel(row.protocol) : t('mbbrowser.common.emDash') }}
          </span>
          <span v-else class="font-mono text-xs">
            {{ row.server ?? t('mbbrowser.common.emDash') }}
          </span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.proxyProfiles.table.owner')" width="150">
        <template #default="{ row }">
          <el-tag v-if="row.ownerUserId" size="small" type="info" data-testid="proxy-profile-owner">
            {{ t('mbbrowser.proxyProfiles.privateOf', { owner: row.ownerUsername ?? row.ownerUserId }) }}
          </el-tag>
          <span v-else class="text-xs">{{ t('mbbrowser.proxyProfiles.team') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.proxyProfiles.table.secret')" width="100">
        <template #default="{ row }">
          <el-tag v-if="row.hasSecret" type="success" size="small">
            {{ t('mbbrowser.common.yes') }}
          </el-tag>
          <span v-else class="text-xs text-gray-400">{{ t('mbbrowser.common.emDash') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.proxyProfiles.table.updatedAt')" width="180">
        <template #default="{ row }">
          <span class="text-xs">{{ formatTime(row.updatedAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('mbbrowser.common.actions')" width="220" fixed="right">
        <template #default="scope">
          <el-button link type="primary" @click="openEdit(scope.row as ProxyProfileSummary)">
            {{ t('mbbrowser.common.edit') }}
          </el-button>
          <!-- 私有档案只属于创建者，不参与分配 -->
          <el-button
            v-if="!(scope.row as ProxyProfileSummary).ownerUserId"
            link
            type="primary"
            data-testid="proxy-profile-grants"
            @click="openGrants(scope.row as ProxyProfileSummary)"
          >
            {{ t('mbbrowser.proxyProfiles.grants.action') }}
          </el-button>
          <el-button link type="danger" @click="removeProfile(scope.row as ProxyProfileSummary)">
            {{ t('mbbrowser.common.delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? t('mbbrowser.proxyProfiles.dialog.editTitle') : t('mbbrowser.proxyProfiles.dialog.addTitle')"
      width="640px"
    >
      <el-form label-width="130px">
        <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.name')" required>
          <el-input v-model="form.name" :placeholder="t('mbbrowser.proxyProfiles.dialog.namePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.kind')">
          <el-radio-group v-model="form.kind" :disabled="Boolean(editingId)">
            <el-radio value="endpoint">
              {{ t('mbbrowser.proxyProfiles.kind.endpoint') }}
            </el-radio>
            <el-radio value="core">
              {{ t('mbbrowser.proxyProfiles.kind.core') }}
            </el-radio>
          </el-radio-group>
          <p class="mt-1 text-xs text-gray-500">
            {{ t('mbbrowser.proxyProfiles.dialog.kindHint') }}
          </p>
        </el-form-item>

        <template v-if="form.kind === 'endpoint'">
          <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.server')" required>
            <el-input v-model="form.server" :placeholder="t('mbbrowser.proxyProfiles.dialog.serverPlaceholder')" />
          </el-form-item>
          <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.username')">
            <el-input v-model="form.username" />
          </el-form-item>
          <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.password')">
            <el-input v-model="form.password" type="password" show-password />
          </el-form-item>
          <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.bypass')">
            <el-input v-model="form.bypass" placeholder=".local,127.0.0.1" />
          </el-form-item>
        </template>

        <template v-else>
          <el-form-item :label="t('mbbrowser.proxyProfiles.dialog.inputMode')">
            <el-radio-group v-model="form.inputMode">
              <el-radio value="link">
                {{ t('mbbrowser.proxyProfiles.dialog.modeLink') }}
              </el-radio>
              <el-radio value="yaml">
                {{ t('mbbrowser.proxyProfiles.dialog.modeYaml') }}
              </el-radio>
            </el-radio-group>
          </el-form-item>
          <el-form-item
            v-if="form.inputMode === 'link'"
            :label="t('mbbrowser.proxyProfiles.dialog.link')"
            required
          >
            <el-input
              v-model="form.link"
              type="textarea"
              :rows="4"
              :placeholder="t('mbbrowser.proxyProfiles.dialog.linkPlaceholder')"
            />
            <p class="mt-1 text-xs text-gray-500">
              {{ t('mbbrowser.proxyProfiles.dialog.linkHint') }}
            </p>
            <p v-if="detectedProtocol" class="mt-1 text-xs text-gray-500" data-testid="proxy-detected-protocol">
              {{ t('mbbrowser.proxyProfiles.dialog.detectedProtocol', { protocol: protocolLabel(detectedProtocol) }) }}
            </p>
          </el-form-item>
          <el-form-item v-else :label="t('mbbrowser.proxyProfiles.dialog.yamlLabel')" required>
            <el-input
              v-model="form.yamlText"
              type="textarea"
              :rows="10"
              :placeholder="t('mbbrowser.proxyProfiles.dialog.yamlPlaceholder')"
            />
            <p class="mt-1 text-xs text-gray-500">
              {{ t('mbbrowser.proxyProfiles.dialog.yamlHint') }}
            </p>
            <p v-if="detectedProtocol" class="mt-1 text-xs text-gray-500" data-testid="proxy-detected-protocol-yaml">
              {{ t('mbbrowser.proxyProfiles.dialog.detectedProtocol', { protocol: protocolLabel(detectedProtocol) }) }}
            </p>
          </el-form-item>
        </template>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button type="primary" :loading="saving" @click="saveProfile">
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="grantsVisible"
      :title="t('mbbrowser.proxyProfiles.grants.title', { name: grantsProfile?.name ?? '' })"
      width="560px"
    >
      <div v-loading="grantsLoading">
        <p class="mb-3 text-sm text-gray-500">
          {{ t('mbbrowser.proxyProfiles.grants.description') }}
        </p>
        <el-form label-width="100px">
          <el-form-item :label="t('mbbrowser.proxyProfiles.grants.users')">
            <el-select
              v-model="grantSelection"
              multiple
              filterable
              class="w-full"
              data-testid="proxy-profile-grant-users"
              :placeholder="t('mbbrowser.proxyProfiles.grants.usersPlaceholder')"
              :no-data-text="t('mbbrowser.proxyProfiles.grants.noUsers')"
            >
              <el-option
                v-for="user in grantCandidates"
                :key="user.id"
                :label="userOptionLabel(user)"
                :value="user.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item :label="t('mbbrowser.proxyProfiles.grants.current')">
            <span v-if="grants.length === 0" class="text-xs text-gray-400">
              {{ t('mbbrowser.proxyProfiles.grants.none') }}
            </span>
            <ul v-else class="text-xs leading-6">
              <li v-for="grant in grants" :key="grant.userId">
                <span class="font-medium">{{ grant.username }}</span>
                <span class="ml-2 text-gray-500">
                  {{ t('mbbrowser.proxyProfiles.grants.grantedBy', {
                    by: grant.createdByUsername ?? t('mbbrowser.common.emDash'),
                    at: formatTime(grant.createdAt),
                  }) }}
                </span>
              </li>
            </ul>
          </el-form-item>
        </el-form>
        <p class="text-xs text-gray-500">
          {{ t('mbbrowser.proxyProfiles.grants.revokeNote') }}
        </p>
      </div>
      <template #footer>
        <el-button @click="grantsVisible = false">
          {{ t('mbbrowser.common.cancel') }}
        </el-button>
        <el-button
          type="primary"
          :loading="grantsSaving"
          :disabled="grantsLoading"
          data-testid="proxy-profile-grants-save"
          @click="saveGrants"
        >
          {{ t('mbbrowser.common.save') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>