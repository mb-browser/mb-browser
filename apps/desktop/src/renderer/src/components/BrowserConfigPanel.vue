<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  BrowserConfigAuditEntry,
  BrowserConfigPublic,
  BrowserGeoMode,
  ProxyProfileSummary,
  ProxyProfileTestResult,
  ProxyTestStageResult,
  UpdateBrowserConfigInput,
} from '@mb-browser/shared'
import { useBrowserStore } from '../stores/browser'
import { formatDateTime } from '../utils/datetime'
import ConfirmDialog from './ConfirmDialog.vue'
import ProxyProfileDialog from './ProxyProfileDialog.vue'

const props = defineProps<{
  browserId?: string | null
  disabled?: boolean
  showAudit?: boolean
  embedded?: boolean
}>()

const emit = defineEmits<{
  /** 表单是否与加载时的快照不同，供弹窗在 tab 上标脏点 */
  dirty: [value: boolean]
}>()

const store = useBrowserStore()
const { t } = useI18n()

const loading = ref(false)
const saving = ref(false)
const auditLoading = ref(false)
const panelError = ref<string | null>(null)
const saveMessage = ref<string | null>(null)
const loadedConfig = ref<BrowserConfigPublic | null>(null)
const auditEntries = ref<BrowserConfigAuditEntry[]>([])
const proxyProfiles = ref<ProxyProfileSummary[]>([])
const dirty = ref(false)

const form = reactive({
  userAgent: '',
  fingerprintSeed: '',
  proxyProfileId: '',
  proxyServer: '',
  proxyUsername: '',
  proxyBypass: '',
  proxyPassword: '',
  clearProxyPassword: false,
  geoMode: 'auto_lookup' as BrowserGeoMode,
  timezone: '',
  locale: '',
  humanize: false,
  viewportWidth: '',
  viewportHeight: '',
})

const geoModeOptions = computed<{ value: BrowserGeoMode, label: string, hint: string }[]>(() => [
  {
    value: 'auto_lookup',
    label: t('browser.config.geo.auto'),
    hint: t('browser.config.geo.autoHint'),
  },
  {
    value: 'manual',
    label: t('browser.config.geo.manual'),
    hint: t('browser.config.geo.manualHint'),
  },
  {
    value: 'cloakbrowser_geoip',
    label: t('browser.config.geo.cloakbrowser'),
    hint: t('browser.config.geo.cloakbrowserHint'),
  },
])

const inputClass = 'mb-input'
const advancedOpen = ref(false)
const legacyProxyOpen = ref(true)

const boundProfile = computed(() => proxyProfiles.value.find(profile => profile.id === form.proxyProfileId) ?? null)

/**
 * 私有档案（ADR-021 修订）：用户在这里新建 / 编辑 / 删除自己的档案；团队档案仍在 Admin 维护。
 * 普通用户的列表里只有自己的私有档案带 owner，Admin 能看到全部，服务端照样允许他编辑。
 */
const profileDialogVisible = ref(false)
const profileDialogId = ref<string | null>(null)
const deleteProfileConfirm = ref(false)
const profileActionError = ref<string | null>(null)
const selectedPrivateProfile = computed(() => (boundProfile.value?.ownerUserId ? boundProfile.value : null))

function openProfileDialog(id: string | null): void {
  profileActionError.value = null
  profileDialogId.value = id
  profileDialogVisible.value = true
}

async function refreshProxyProfiles(): Promise<void> {
  proxyProfiles.value = await store.listProxyProfiles().catch(() => proxyProfiles.value)
}

async function onProfileSaved(profile: ProxyProfileSummary): Promise<void> {
  await refreshProxyProfiles()
  // 新建后直接选上（仍需保存配置才会绑定）
  if (!profileDialogId.value)
    form.proxyProfileId = profile.id
}

async function deleteSelectedProfile(): Promise<void> {
  const profile = selectedPrivateProfile.value
  if (!profile)
    return
  profileActionError.value = null
  try {
    await store.deleteProxyProfile(profile.id)
    // 服务端已解除所有绑定；表单与快照一起回到「未绑定」，免得出现假的未保存改动
    if (form.proxyProfileId === profile.id)
      form.proxyProfileId = ''
    if (loadedConfig.value?.proxyProfile?.id === profile.id)
      loadedConfig.value = { ...loadedConfig.value, proxyProfile: null }
    await refreshProxyProfiles()
  }
  catch (err) {
    profileActionError.value = err instanceof Error ? err.message : String(err)
  }
}
/** 绑定档案优先于 legacy proxy_* 字段（ADR-021），避免两套设置互相矛盾。 */
const legacyProxyDisabled = computed(() => Boolean(props.disabled || form.proxyProfileId))

/**
 * 测试走「该 Browser 已保存的设置」：绑定档案，没有档案时是自定义代理；
 * 凭据经启动同款接口读取并写审计。改了但没保存的设置测不了，提示先保存。
 */
const proxyTesting = ref(false)
const proxyTestResult = ref<ProxyProfileTestResult | null>(null)
const proxyTestError = ref<string | null>(null)
const savedProfileId = computed(() => loadedConfig.value?.proxyProfile?.id ?? '')
const proxyTestTarget = computed<'profile' | 'custom' | null>(() =>
  form.proxyProfileId ? 'profile' : form.proxyServer.trim() ? 'custom' : null)
const customProxyDirty = computed(() => {
  const saved = loadedConfig.value?.proxy
  return form.proxyServer.trim() !== (saved?.server ?? '')
    || form.proxyUsername.trim() !== (saved?.username ?? '')
    || form.proxyPassword !== ''
    || form.clearProxyPassword
})
const proxyTestNeedsSave = computed(() => {
  if (proxyTestTarget.value === 'profile')
    return form.proxyProfileId !== savedProfileId.value
  if (proxyTestTarget.value === 'custom')
    return Boolean(savedProfileId.value) || customProxyDirty.value
  return false
})
const canTestProxy = computed(() => Boolean(props.browserId && proxyTestTarget.value && !proxyTestNeedsSave.value && !proxyTesting.value))
/** Chromium 不支持 SOCKS5 认证：这类代理由本地内核转换，界面上说明一下。 */
const socksAuthViaCore = computed(() =>
  !form.proxyProfileId
  && /^socks5h?:\/\/|^socks:\/\//i.test(form.proxyServer.trim())
  && Boolean(form.proxyUsername.trim() || form.proxyPassword || loadedConfig.value?.proxy.hasPassword))

async function testProxy(): Promise<void> {
  if (!props.browserId || !canTestProxy.value)
    return
  const browserId = props.browserId
  proxyTesting.value = true
  proxyTestResult.value = null
  proxyTestError.value = null
  try {
    const result = await store.testProxyProfile(browserId)
    // 测试期间切换了 Browser 或改了下拉选择：结果已不对应当前界面，丢弃
    if (props.browserId === browserId && form.proxyProfileId === (result.profileId ?? ''))
      proxyTestResult.value = result
  }
  catch (err) {
    if (props.browserId === browserId)
      proxyTestError.value = err instanceof Error ? err.message : String(err)
  }
  finally {
    proxyTesting.value = false
  }
}

const PROXY_STAGE_ICON: Record<ProxyTestStageResult['status'], string> = {
  ok: 'i-carbon-checkmark-filled text-panel-success',
  failed: 'i-carbon-error-filled text-panel-danger',
  skipped: 'i-carbon-subtract text-panel-muted',
  not_run: 'i-carbon-circle-dash text-panel-muted',
}

/** 失败阶段的处理建议：节点域名解析失败、endpoint 档案各有专门说明。 */
function proxyFailureHint(result: Extract<ProxyProfileTestResult, { ok: false }>): string {
  if (result.code === 'proxy_core_dns_failed')
    return t('browser.config.proxyTest.hint.node_dns')
  if (result.failedStage === 'node_connect' && result.kind === 'endpoint')
    return t('browser.config.proxyTest.hint.node_connect_endpoint')
  return t(`browser.config.proxyTest.hint.${result.failedStage}`)
}

function egressLocation(egress: Extract<ProxyProfileTestResult, { ok: true }>['egress']): string {
  return [egress.countryCode, egress.city].filter(Boolean).join(' · ') || '—'
}

watch(
  () => [props.browserId, form.proxyProfileId],
  () => {
    if (proxyTesting.value)
      return
    proxyTestResult.value = null
    proxyTestError.value = null
  },
)

function profileOptionLabel(profile: ProxyProfileSummary): string {
  const detail = profile.kind === 'core'
    ? `${profile.protocol ?? 'core'} · ${t('browser.config.proxyProfileCore')}`
    : `HTTP/SOCKS · ${profile.server ?? '—'}`
  const owner = profile.ownerUserId
    ? ` · ${t('browser.config.privateProfile.tag', { owner: profile.ownerUsername ?? '' })}`
    : ''
  return `${profile.name} · ${detail}${owner}`
}

const showManualGeo = computed(() => form.geoMode === 'manual')
const showGeoipOverride = computed(() => form.geoMode === 'cloakbrowser_geoip')

/** 高级区里已被改过默认值的项数，折叠时也能看出“有没有动过”。 */
const advancedCustomCount = computed(() => {
  let count = 0
  if (form.userAgent.trim())
    count += 1
  if (form.fingerprintSeed.trim())
    count += 1
  if (form.proxyProfileId)
    count += 1
  if (form.proxyServer.trim() || form.proxyUsername.trim() || form.proxyBypass.trim())
    count += 1
  if (!form.humanize)
    count += 1
  return count
})

/**
 * 视口允许留空（= 用 CloakBrowser 默认），但一旦填写就必须是两个合法整数，
 * 否则启动时窗口尺寸会被悄悄重置，这类错误放到保存前拦。
 */
const viewportState = computed<{ ok: boolean, viewport: { width: number, height: number } | null }>(() => {
  const width = form.viewportWidth.trim()
  const height = form.viewportHeight.trim()
  if (!width && !height)
    return { ok: true, viewport: null }
  if (!/^\d+$/.test(width) || !/^\d+$/.test(height))
    return { ok: false, viewport: null }
  const w = Number(width)
  const h = Number(height)
  if (w < 320 || h < 240)
    return { ok: false, viewport: null }
  return { ok: true, viewport: { width: w, height: h } }
})
const viewportError = computed(() => (viewportState.value.ok ? null : t('browser.config.viewportError')))
const isViewportDefault = computed(() => form.viewportWidth.trim() === '1280' && form.viewportHeight.trim() === '720')

const lastResolvedLabel = computed(() => {
  const config = loadedConfig.value
  if (!config || config.geoMode !== 'auto_lookup')
    return null
  if (!config.geoResolvedIp && !config.geoResolvedAt)
    return null
  const parts = [t('browser.config.lastResolved')]
  if (config.geoResolvedIp)
    parts.push(config.geoResolvedIp)
  if (config.geoResolvedAt)
    parts.push(`· ${formatAuditTime(config.geoResolvedAt)}`)
  return parts.join(' ')
})

function formSnapshot(): string {
  return JSON.stringify({ ...form })
}

let baselineSnapshot = formSnapshot()

function syncDirty(): void {
  const next = formSnapshot() !== baselineSnapshot
  if (next === dirty.value)
    return
  dirty.value = next
  emit('dirty', next)
}

function markClean(): void {
  baselineSnapshot = formSnapshot()
  if (dirty.value) {
    dirty.value = false
    emit('dirty', false)
  }
}

function onAdvancedToggle(event: Event): void {
  advancedOpen.value = (event.target as HTMLDetailsElement).open
}

function onLegacyProxyToggle(event: Event): void {
  legacyProxyOpen.value = (event.target as HTMLDetailsElement).open
}

function resetViewport(): void {
  form.viewportWidth = '1280'
  form.viewportHeight = '720'
}

function applyConfig(config: BrowserConfigPublic): void {
  loadedConfig.value = config
  form.userAgent = config.userAgent ?? ''
  form.fingerprintSeed = config.fingerprintSeed ?? ''
  form.proxyProfileId = config.proxyProfile?.id ?? ''
  form.proxyServer = config.proxy.server ?? ''
  form.proxyUsername = config.proxy.username ?? ''
  form.proxyBypass = config.proxy.bypass ?? ''
  form.proxyPassword = ''
  form.clearProxyPassword = false
  form.geoMode = config.geoMode
  form.timezone = config.timezone ?? ''
  form.locale = config.locale ?? ''
  form.humanize = config.humanize
  form.viewportWidth = config.viewport ? String(config.viewport.width) : ''
  form.viewportHeight = config.viewport ? String(config.viewport.height) : ''
  const hasAdvanced = Boolean(
    config.userAgent
    || config.fingerprintSeed
    || config.proxyProfile
    || config.proxy.server
    || config.proxy.username
    || config.proxy.bypass,
  )
  // 已有自定义高级配置时自动展开，避免编辑时“字段消失”。
  advancedOpen.value = hasAdvanced
  legacyProxyOpen.value = !config.proxyProfile
  markClean()
}

function resetForm(): void {
  loadedConfig.value = null
  auditEntries.value = []
  form.userAgent = ''
  form.fingerprintSeed = ''
  form.proxyProfileId = ''
  form.proxyServer = ''
  form.proxyUsername = ''
  form.proxyBypass = ''
  form.proxyPassword = ''
  form.clearProxyPassword = false
  form.geoMode = 'auto_lookup'
  form.timezone = ''
  form.locale = ''
  form.humanize = true
  form.viewportWidth = '1280'
  form.viewportHeight = '720'
  advancedOpen.value = false
  legacyProxyOpen.value = true
  markClean()
}

async function loadPanel(): Promise<void> {
  if (!props.browserId) {
    resetForm()
    loading.value = false
    auditLoading.value = false
    return
  }
  if (!window.mbBrowser?.getBrowserConfig)
    return

  loading.value = true
  auditLoading.value = props.showAudit !== false
  panelError.value = null
  saveMessage.value = null

  try {
    const requests: Promise<unknown>[] = [
      window.mbBrowser.getBrowserConfig(props.browserId),
      // 列表失败（例如服务端尚未升级）不阻塞配置编辑，仅表现为无可选档案
      store.listProxyProfiles().catch(() => [] as ProxyProfileSummary[]),
    ]
    if (props.showAudit !== false)
      requests.push(window.mbBrowser.listBrowserConfigAudit(props.browserId, 20))

    const results = await Promise.all(requests)
    applyConfig(results[0] as BrowserConfigPublic)
    proxyProfiles.value = results[1] as ProxyProfileSummary[]
    if (props.showAudit !== false)
      auditEntries.value = results[2] as BrowserConfigAuditEntry[]
  }
  catch (err) {
    panelError.value = err instanceof Error ? err.message : String(err)
  }
  finally {
    loading.value = false
    auditLoading.value = false
  }
}

/** 保存前的前置校验；返回 null 表示可提交。 */
function validate(): string | null {
  if (!viewportState.value.ok)
    return t('browser.config.viewportError')
  return null
}

function buildPayload(): UpdateBrowserConfigInput {
  const payload: UpdateBrowserConfigInput = {
    userAgent: form.userAgent.trim() || null,
    fingerprintSeed: form.fingerprintSeed.trim() || null,
    proxyProfileId: form.proxyProfileId || null,
    geoMode: form.geoMode,
    humanize: form.humanize,
    viewport: viewportState.value.viewport,
    proxy: {
      server: form.proxyServer.trim() || null,
      username: form.proxyUsername.trim() || null,
      bypass: form.proxyBypass.trim() || null,
      ...(form.clearProxyPassword
        ? { password: '' }
        : form.proxyPassword
          ? { password: form.proxyPassword }
          : {}),
    },
  }

  if (showManualGeo.value || showGeoipOverride.value) {
    payload.timezone = form.timezone.trim() || null
    payload.locale = form.locale.trim() || null
  }

  return payload
}

async function saveConfig(): Promise<void> {
  if (!window.mbBrowser?.updateBrowserConfig || props.disabled || !props.browserId)
    return

  const invalid = validate()
  if (invalid) {
    panelError.value = invalid
    return
  }

  saving.value = true
  panelError.value = null
  saveMessage.value = null

  try {
    const updated = await window.mbBrowser.updateBrowserConfig(props.browserId, buildPayload())
    applyConfig(updated)
    saveMessage.value = t('browser.config.saved', { version: updated.configVersion })
    if (props.showAudit !== false)
      auditEntries.value = await window.mbBrowser.listBrowserConfigAudit(props.browserId, 20)
  }
  catch (err) {
    panelError.value = err instanceof Error ? err.message : String(err)
    throw err
  }
  finally {
    saving.value = false
  }
}

function formatAuditTime(iso: string): string {
  return formatDateTime(iso)
}

watch(form, syncDirty, { deep: true })

watch(
  () => props.browserId,
  () => {
    void loadPanel()
  },
  { immediate: true },
)

defineExpose({
  buildPayload,
  saveConfig,
  validate,
})
</script>

<template>
  <div class="mb-form" :data-testid="`browser-config-${browserId}`">
    <p v-if="disabled" class="mb-alert mb-alert--warn text-xs">
      {{ t('browser.config.stopBeforeEdit') }}
    </p>

    <p v-if="loading" class="mb-field-hint">
      {{ t('browser.config.loading') }}
    </p>

    <template v-else>
      <p v-if="panelError" class="mb-alert mb-alert--danger text-xs">
        {{ panelError }}
      </p>
      <p v-if="saveMessage" class="mb-alert mb-alert--success text-xs">
        {{ saveMessage }}
      </p>

      <!-- 常用项：地理定位（决定站点看到的时区与语言） -->
      <section class="mb-section">
        <header class="mb-section-head">
          <div class="mb-section-head-main">
            <h3 class="mb-section-title">
              <i class="i-carbon-location" aria-hidden="true" />
              {{ t('browser.config.geoSection') }}
            </h3>
            <p class="mb-section-desc">
              {{ t('browser.config.geoSectionHint') }}
            </p>
          </div>
        </header>

        <div class="mb-section-body">
          <div class="mb-option-list">
            <label
              v-for="option in geoModeOptions"
              :key="option.value"
              class="mb-option"
            >
              <input
                v-model="form.geoMode"
                type="radio"
                :value="option.value"
                :disabled="disabled"
              >
              <span class="mb-option-mark" aria-hidden="true" />
              <span class="mb-option-body">
                <span class="mb-option-title">{{ option.label }}</span>
                <span class="mb-option-desc">{{ option.hint }}</span>
              </span>
            </label>
          </div>

          <div
            v-if="showManualGeo || showGeoipOverride"
            class="mb-field-grid mb-field-grid--2 mt-3"
          >
            <label class="mb-field">
              <span class="mb-field-label">{{ t('browser.config.timezone') }}</span>
              <input
                v-model="form.timezone"
                type="text"
                :placeholder="t('browser.config.timezonePlaceholder')"
                :class="inputClass"
                :disabled="disabled || !showManualGeo"
              >
              <span class="mb-field-hint">{{ t('browser.config.timezoneHint') }}</span>
            </label>
            <label class="mb-field">
              <span class="mb-field-label">{{ t('browser.config.locale') }}</span>
              <input
                v-model="form.locale"
                type="text"
                :placeholder="t('browser.config.localePlaceholder')"
                :class="inputClass"
                :disabled="disabled"
              >
              <span class="mb-field-hint">{{ t('browser.config.localeHint') }}</span>
            </label>
          </div>

          <p v-if="lastResolvedLabel" class="mb-field-hint mt-3">
            {{ lastResolvedLabel }}
          </p>
        </div>
      </section>

      <!-- 常用项：窗口视口 -->
      <section class="mb-section">
        <header class="mb-section-head">
          <div class="mb-section-head-main">
            <h3 class="mb-section-title">
              <i class="i-carbon-screen" aria-hidden="true" />
              {{ t('browser.config.viewportSection') }}
            </h3>
            <p class="mb-section-desc">
              {{ t('browser.config.viewportSectionHint') }}
            </p>
          </div>
          <button
            type="button"
            class="mb-link-btn"
            :disabled="disabled || isViewportDefault"
            @click="resetViewport"
          >
            {{ t('browser.config.viewportReset') }}
          </button>
        </header>

        <div class="mb-section-body">
          <div class="mb-field-grid mb-field-grid--2">
            <label class="mb-field">
              <span class="mb-field-label">{{ t('browser.config.viewportWidth') }}</span>
              <input
                v-model="form.viewportWidth"
                type="number"
                min="320"
                step="1"
                :class="inputClass"
                :disabled="disabled"
                :aria-invalid="Boolean(viewportError)"
              >
            </label>
            <label class="mb-field">
              <span class="mb-field-label">{{ t('browser.config.viewportHeight') }}</span>
              <input
                v-model="form.viewportHeight"
                type="number"
                min="240"
                step="1"
                :class="inputClass"
                :disabled="disabled"
                :aria-invalid="Boolean(viewportError)"
              >
            </label>
          </div>
          <p v-if="viewportError" class="mb-field-error">
            {{ viewportError }}
          </p>
          <p v-else class="mb-field-hint">
            {{ t('browser.config.viewportHint') }}
          </p>
        </div>
      </section>

      <!-- 少用项：网络与指纹 -->
      <details
        class="mb-disclosure"
        :open="advancedOpen"
        data-testid="browser-config-advanced"
        @toggle="onAdvancedToggle"
      >
        <summary>
          <i class="i-carbon-chevron-right mb-disclosure-chevron" aria-hidden="true" />
          <span class="flex-1">{{ t('browser.config.advancedTitle') }}</span>
          <span
            class="mb-section-badge"
            :class="{ 'mb-section-badge--muted': advancedCustomCount === 0 }"
          >
            {{ advancedCustomCount
              ? t('browser.config.advancedCustom', { count: advancedCustomCount })
              : t('browser.config.advancedClean') }}
          </span>
        </summary>

        <div class="mb-disclosure-body">
          <p class="mb-field-hint">
            {{ t('browser.config.advancedHint') }}
          </p>

          <label class="mb-field">
            <span class="mb-field-label">{{ t('browser.config.userAgent') }}</span>
            <input v-model="form.userAgent" type="text" :class="inputClass" :disabled="disabled">
            <span class="mb-field-hint">{{ t('browser.config.userAgentHint') }}</span>
          </label>

          <label class="mb-field">
            <span class="mb-field-label">{{ t('browser.config.fingerprintSeed') }}</span>
            <input v-model="form.fingerprintSeed" type="text" :class="inputClass" :disabled="disabled">
            <span class="mb-field-hint">{{ t('browser.config.fingerprintSeedHint') }}</span>
          </label>

          <label class="mb-switch-row">
            <span class="mb-switch-row-text">
              <span class="mb-switch-row-label">{{ t('browser.config.humanize') }}</span>
              <span class="mb-switch-row-desc">{{ t('browser.config.humanizeHint') }}</span>
            </span>
            <input
              v-model="form.humanize"
              type="checkbox"
              class="mb-switch"
              :disabled="disabled"
            >
          </label>

          <div class="mb-field">
            <label class="mb-field-label" for="browser-config-proxy-profile">{{ t('browser.config.proxyProfile') }}</label>
            <div class="flex items-center gap-2">
              <select
                id="browser-config-proxy-profile"
                v-model="form.proxyProfileId"
                :class="inputClass"
                class="min-w-0 flex-1"
                :disabled="disabled"
                data-testid="proxy-profile-select"
              >
                <option value="">{{ t('browser.config.proxyProfileNone') }}</option>
                <option v-for="profile in proxyProfiles" :key="profile.id" :value="profile.id">
                  {{ profileOptionLabel(profile) }}
                </option>
              </select>
              <button
                v-if="browserId && proxyTestTarget"
                type="button"
                class="mb-btn mb-btn--sm shrink-0"
                data-testid="proxy-profile-test"
                :disabled="!canTestProxy"
                :title="proxyTestNeedsSave ? t('browser.config.proxyTest.saveFirst') : t('browser.config.proxyTest.tooltip')"
                @click="testProxy"
              >
                {{ proxyTesting ? t('browser.config.proxyTest.running') : t('browser.config.proxyTest.button') }}
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="mb-btn mb-btn--sm mb-btn--ghost"
                data-testid="proxy-profile-create"
                :disabled="disabled"
                @click="openProfileDialog(null)"
              >
                <i class="i-carbon-add" aria-hidden="true" />
                {{ t('browser.config.privateProfile.create') }}
              </button>
              <template v-if="selectedPrivateProfile">
                <button
                  type="button"
                  class="mb-btn mb-btn--sm mb-btn--ghost"
                  data-testid="proxy-profile-edit"
                  :disabled="disabled"
                  @click="openProfileDialog(selectedPrivateProfile.id)"
                >
                  {{ t('browser.config.privateProfile.edit') }}
                </button>
                <button
                  type="button"
                  class="mb-btn mb-btn--sm mb-btn--ghost text-panel-danger"
                  data-testid="proxy-profile-delete"
                  :disabled="disabled"
                  @click="deleteProfileConfirm = true"
                >
                  {{ t('browser.config.privateProfile.delete') }}
                </button>
              </template>
            </div>
            <p v-if="profileActionError" class="mb-alert mb-alert--danger text-xs" role="alert">
              {{ profileActionError }}
            </p>
            <span class="mb-field-hint">{{ t('browser.config.proxyProfileHint') }}</span>
            <span
              v-if="boundProfile?.kind === 'core'"
              class="mb-field-hint"
            >
              {{ t('browser.config.proxyProfileCoreHint') }}
            </span>
            <span v-if="proxyTestTarget === 'custom'" class="mb-field-hint" data-testid="proxy-test-custom-target">
              {{ t('browser.config.proxyTest.customTarget') }}
            </span>
            <span v-if="proxyTestNeedsSave" class="mb-field-hint" data-testid="proxy-profile-test-save-first">
              {{ t('browser.config.proxyTest.saveFirst') }}
            </span>
            <span v-if="proxyTesting" class="mb-field-hint">
              {{ t('browser.config.proxyTest.runningHint') }}
            </span>

            <p v-if="proxyTestError" class="mb-alert mb-alert--danger text-xs" data-testid="proxy-profile-test-error">
              {{ proxyTestError }}
            </p>
            <div
              v-else-if="proxyTestResult"
              class="mb-alert text-xs"
              :class="proxyTestResult.ok ? 'mb-alert--success' : 'mb-alert--danger'"
              data-testid="proxy-profile-test-result"
              :data-ok="proxyTestResult.ok"
              :data-failed-stage="proxyTestResult.ok ? undefined : proxyTestResult.failedStage"
            >
              <template v-if="proxyTestResult.ok">
                <p class="font-medium">
                  {{ t('browser.config.proxyTest.passed') }}
                </p>
                <dl class="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                  <dt>{{ t('browser.config.proxyTest.egressIp') }}</dt>
                  <dd class="mb-mono">
                    {{ proxyTestResult.egress.ip ?? '—' }}
                  </dd>
                  <dt>{{ t('browser.config.proxyTest.country') }}</dt>
                  <dd>{{ egressLocation(proxyTestResult.egress) }}</dd>
                  <dt>{{ t('browser.config.proxyTest.timezone') }}</dt>
                  <dd>{{ proxyTestResult.egress.timezone ?? t('browser.config.proxyTest.timezoneUnknown') }}</dd>
                  <dt>{{ t('browser.config.proxyTest.latency') }}</dt>
                  <dd>{{ t('browser.config.proxyTest.latencyValue', { ms: proxyTestResult.latencyMs }) }}</dd>
                </dl>
              </template>
              <template v-else>
                <p class="font-medium">
                  {{ t('browser.config.proxyTest.failedAt', { stage: t(`browser.config.proxyTest.stage.${proxyTestResult.failedStage}`) }) }}
                </p>
                <p class="mt-1">
                  {{ proxyFailureHint(proxyTestResult) }}
                </p>
                <p v-if="proxyTestResult.detail" class="mb-mono mt-1 break-all">
                  {{ proxyTestResult.detail }}
                </p>
                <details v-if="proxyTestResult.logTail.length > 0" class="mt-1">
                  <summary class="cursor-pointer">
                    {{ t('browser.config.proxyTest.logTail', { count: proxyTestResult.logTail.length }) }}
                  </summary>
                  <pre class="mb-mono mt-1 whitespace-pre-wrap break-all" data-testid="proxy-profile-test-log">{{ proxyTestResult.logTail.join('\n') }}</pre>
                </details>
              </template>
              <ol class="mt-2 space-y-0.5">
                <li
                  v-for="stage in proxyTestResult.stages"
                  :key="stage.stage"
                  class="flex items-center gap-1.5"
                >
                  <i :class="PROXY_STAGE_ICON[stage.status]" aria-hidden="true" />
                  <span>{{ t(`browser.config.proxyTest.stage.${stage.stage}`) }}</span>
                  <span class="text-panel-muted">
                    {{ stage.status === 'ok' && stage.durationMs != null
                      ? t('browser.config.proxyTest.latencyValue', { ms: stage.durationMs })
                      : t(`browser.config.proxyTest.status.${stage.status}`) }}
                  </span>
                </li>
              </ol>
            </div>
          </div>

          <details
            class="mb-disclosure"
            :open="legacyProxyOpen"
            @toggle="onLegacyProxyToggle"
          >
            <summary>
              <i class="i-carbon-chevron-right mb-disclosure-chevron" aria-hidden="true" />
              <span class="flex-1">{{ t('browser.config.legacyProxyTitle') }}</span>
              <span v-if="form.proxyProfileId" class="mb-section-badge mb-section-badge--muted">
                {{ t('browser.config.legacyProxyOverridden') }}
              </span>
            </summary>

            <div class="mb-disclosure-body">
              <p class="mb-field-hint">
                {{ form.proxyProfileId
                  ? t('browser.config.proxyProfileOverrides')
                  : t('browser.config.legacyProxyHint') }}
              </p>

              <label class="mb-field">
                <span class="mb-field-label">{{ t('browser.config.proxyServer') }}</span>
                <input
                  v-model="form.proxyServer"
                  type="text"
                  :placeholder="t('browser.config.proxyServerPlaceholder')"
                  :class="inputClass"
                  :disabled="legacyProxyDisabled"
                >
              </label>

              <div class="mb-field-grid mb-field-grid--2">
                <label class="mb-field">
                  <span class="mb-field-label">{{ t('browser.config.proxyUsername') }}</span>
                  <input
                    v-model="form.proxyUsername"
                    type="text"
                    :class="inputClass"
                    :disabled="legacyProxyDisabled"
                  >
                </label>
                <label class="mb-field">
                  <span class="mb-field-label">{{ t('browser.config.proxyPassword') }}</span>
                  <input
                    v-model="form.proxyPassword"
                    type="password"
                    :placeholder="loadedConfig?.proxy.hasPassword ? t('browser.config.proxyPasswordKeep') : t('browser.config.proxyPasswordOptional')"
                    :class="inputClass"
                    :disabled="legacyProxyDisabled || form.clearProxyPassword"
                  >
                </label>
              </div>

              <label
                v-if="loadedConfig?.proxy.hasPassword"
                class="flex items-center gap-2 text-[11.5px] text-panel-muted"
              >
                <input
                  v-model="form.clearProxyPassword"
                  type="checkbox"
                  :disabled="legacyProxyDisabled"
                >
                {{ t('browser.config.clearPassword') }}
              </label>

              <p v-if="socksAuthViaCore" class="mb-field-hint" data-testid="proxy-socks-auth-core">
                {{ t('browser.config.socksAuthViaCore') }}
              </p>

              <label class="mb-field">
                <span class="mb-field-label">{{ t('browser.config.proxyBypass') }}</span>
                <input
                  v-model="form.proxyBypass"
                  type="text"
                  :placeholder="t('browser.config.proxyBypassPlaceholder')"
                  :class="inputClass"
                  :disabled="legacyProxyDisabled"
                >
              </label>
            </div>
          </details>
        </div>
      </details>

      <div v-if="!embedded" class="flex items-center gap-3">
        <button
          type="button"
          data-testid="browser-config-save"
          class="mb-btn mb-btn--primary"
          :disabled="disabled || saving || !browserId"
          @click="saveConfig"
        >
          {{ saving ? t('browser.config.saving') : t('browser.config.save') }}
        </button>
        <span v-if="loadedConfig" class="mb-counter">
          {{ t('browser.config.versionUpdated', { version: loadedConfig.configVersion, time: formatAuditTime(loadedConfig.updatedAt) }) }}
        </span>
      </div>

      <div v-if="showAudit !== false" class="border-t border-panel-border pt-3">
        <h3 class="mb-2 text-[11px] font-medium uppercase tracking-wider text-panel-muted">
          {{ t('browser.config.auditTitle') }}
        </h3>
        <p v-if="auditLoading" class="mb-field-hint">
          {{ t('browser.config.loadingAudit') }}
        </p>
        <ul v-else-if="auditEntries.length" class="space-y-2">
          <li
            v-for="entry in auditEntries"
            :key="entry.id"
            class="rounded border border-panel-border/60 px-3 py-2 text-xs"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-panel-muted">
                {{ formatAuditTime(entry.createdAt) }}
                · {{ entry.username }}
                <template v-if="entry.client">
                  · {{ entry.client }}
                </template>
              </span>
              <span class="font-mono text-panel-muted">
                {{ entry.changedFields.join(', ') }}
              </span>
            </div>
          </li>
        </ul>
        <p v-else class="mb-field-hint">
          {{ t('browser.config.noAudit') }}
        </p>
      </div>
    </template>
    <ProxyProfileDialog
      v-model:visible="profileDialogVisible"
      :profile-id="profileDialogId"
      @saved="onProfileSaved"
    />
    <ConfirmDialog
      v-model:visible="deleteProfileConfirm"
      :title="t('browser.config.privateProfile.deleteTitle')"
      :body="t('browser.config.privateProfile.deleteBody', { name: selectedPrivateProfile?.name ?? '' })"
      :confirm-label="t('browser.config.privateProfile.delete')"
      :cancel-label="t('browser.dialog.cancel')"
      danger
      @confirm="deleteSelectedProfile"
    />
  </div>
</template>
