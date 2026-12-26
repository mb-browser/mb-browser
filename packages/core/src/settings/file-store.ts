import { chmodSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { LOG_EVENTS } from '@mb-browser/shared'
import { coreChild } from '../diagnostics/logger.js'
import { writeFileAtomicSync } from '../fs/atomic-write.js'
import { DEFAULT_APP_SETTINGS, type AppSettings, type SettingsStore } from './types.js'

/**
 * 合并 partial；可选字段在 partial 中存在 key 时可被显式清除（undefined）。
 * 先展开 current，保证未来版本 / 未知字段在写回时不被丢弃。
 */
export function mergeAppSettings(current: AppSettings, partial: Partial<AppSettings>): AppSettings {
  return {
    ...current,
    ...partial,
    apiBaseUrl: partial.apiBaseUrl ?? current.apiBaseUrl,
    machineId: partial.machineId ?? current.machineId,
  }
}

const IS_WIN = process.platform === 'win32'
/** settings.json 含明文 token，仅本人可读写。 */
const SETTINGS_FILE_MODE = 0o600
const SETTINGS_DIR_MODE = 0o700
/** machineId 的独立副本（settings.json 同目录），settings 损坏时设备身份不变。 */
export const MACHINE_ID_FILENAME = 'machine-id'

function machineIdPath(settingsPath: string): string {
  return join(dirname(settingsPath), MACHINE_ID_FILENAME)
}

function readMachineIdFile(settingsPath: string): string {
  try {
    return readFileSync(machineIdPath(settingsPath), 'utf8').trim()
  }
  catch {
    return ''
  }
}

/** 权限过宽则收紧（Windows 跳过；失败只记日志，不影响读写）。 */
function tightenPermissions(filePath: string): void {
  if (IS_WIN)
    return
  for (const [target, wanted] of [[dirname(filePath), SETTINGS_DIR_MODE], [filePath, SETTINGS_FILE_MODE]] as const) {
    try {
      const mode = statSync(target).mode & 0o777
      if ((mode & ~wanted) !== 0) {
        chmodSync(target, wanted)
        coreChild({ phase: 'SettingsStore' }).warn(LOG_EVENTS.settingsPermissionTightened, 'tightened settings permissions', {
          path: target,
          from: mode.toString(8),
          to: wanted.toString(8),
        })
      }
    }
    catch {
      // 文件 / 目录尚不存在
    }
  }
}

/**
 * 读取 settings.json。
 * - 不存在 → 默认值；
 * - JSON 损坏 → 改名为 `*.corrupt-<ts>` 保留现场、记 error，然后用默认值（不再静默吞掉）；
 * - machineId 缺失 → 从独立的 machine-id 文件补回。
 */
function readSettingsFile(filePath: string): AppSettings {
  return readSettingsFileDetailed(filePath).settings
}

/** `intact`：文件存在且解析成功。缺失 / 不可读 / 损坏时为 false，`settings` 是默认值。 */
function readSettingsFileDetailed(filePath: string): { settings: AppSettings, intact: boolean } {
  let settings: AppSettings = { ...DEFAULT_APP_SETTINGS }
  let intact = false
  let raw: string | null = null
  try {
    raw = readFileSync(filePath, 'utf8')
  }
  catch {
    raw = null
  }
  if (raw !== null) {
    try {
      settings = { ...DEFAULT_APP_SETTINGS, ...JSON.parse(raw) as Partial<AppSettings> }
      intact = true
    }
    catch (err) {
      const backup = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
      try {
        renameSync(filePath, backup)
      }
      catch {
        // 改名失败也继续：至少不覆盖成功之前不会丢现场（下次写入会覆盖）
      }
      coreChild({ phase: 'SettingsStore' }).error(LOG_EVENTS.settingsCorrupt, 'settings file is corrupt; kept a backup and reset to defaults', {
        err,
        path: filePath,
        backup,
      })
    }
  }
  if (!settings.machineId)
    settings.machineId = readMachineIdFile(filePath)
  return { settings, intact }
}

function loadSettingsFromFile(filePath: string): AppSettings {
  tightenPermissions(filePath)
  return readSettingsFile(filePath)
}

function writeSettingsToFile(filePath: string, settings: AppSettings): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: SETTINGS_DIR_MODE })
  tightenPermissions(filePath)
  writeFileAtomicSync(filePath, `${JSON.stringify(settings, null, 2)}\n`, { mode: SETTINGS_FILE_MODE })
  if (settings.machineId && readMachineIdFile(filePath) !== settings.machineId)
    writeFileAtomicSync(machineIdPath(filePath), `${settings.machineId}\n`, { mode: SETTINGS_FILE_MODE })
}

export function defaultConfigDir(): string {
  return join(homedir(), '.mb-browser')
}

export function defaultSettingsPath(): string {
  return join(defaultConfigDir(), 'settings.json')
}

export class FileSettingsStore implements SettingsStore {
  constructor(private readonly filePath: string = defaultSettingsPath()) {}

  async load(): Promise<AppSettings> {
    return loadSettingsFromFile(this.filePath)
  }

  get(): AppSettings {
    throw new Error('FileSettingsStore.get() is async; use load() or createFileSettingsStoreSync wrapper')
  }

  update(): AppSettings {
    throw new Error('FileSettingsStore.update() requires persist(); use persistSettings()')
  }
}

export async function loadFileSettings(filePath = defaultSettingsPath()): Promise<AppSettings> {
  const store = new FileSettingsStore(filePath)
  return store.load()
}

export async function persistFileSettings(
  partial: Partial<AppSettings>,
  filePath = defaultSettingsPath(),
): Promise<AppSettings> {
  // 写前重新读盘再合并；读-合并-写同步完成，同进程内不会交错
  const next = mergeAppSettings(loadSettingsFromFile(filePath), partial)
  writeSettingsToFile(filePath, next)
  return next
}

export function createFileSettingsStoreSync(filePath = defaultSettingsPath()): SettingsStore {
  let settings = loadSettingsFromFile(filePath)
  return {
    get: () => ({ ...settings }),
    reload() {
      settings = readSettingsFile(filePath)
      return { ...settings }
    },
    update(partial) {
      // Desktop 与 CLI 可能写同一个文件——以磁盘最新内容为底合并，而不是用内存缓存整体覆盖
      // 文件被外部删除或损坏时以内存缓存为底，否则一次无关的写入会把 token 等全部回落成默认值
      const onDisk = readSettingsFileDetailed(filePath)
      settings = mergeAppSettings(onDisk.intact ? onDisk.settings : settings, partial)
      writeSettingsToFile(filePath, settings)
      return { ...settings }
    },
    clearSession(failedRefreshToken) {
      // 以磁盘为准做「比较后清除」——盘上的 refresh token 已不是失败的那个就不动
      const onDisk = readSettingsFileDetailed(filePath)
      const current = onDisk.intact ? onDisk.settings : settings
      if (failedRefreshToken !== undefined && current.refreshToken !== failedRefreshToken) {
        settings = current
        return
      }
      // 保留 username 便于登录页预填；诊断上传同意只对当前用户有效，随会话一起清除
      settings = mergeAppSettings(current, {
        accessToken: undefined,
        refreshToken: undefined,
        accessTokenExpiresAt: undefined,
        diagnosticsUpload: false,
      })
      writeSettingsToFile(filePath, settings)
    },
  }
}

export function createMemorySettingsStore(initial: Partial<AppSettings> = {}): SettingsStore {
  let settings: AppSettings = { ...DEFAULT_APP_SETTINGS, ...initial }
  return {
    get: () => ({ ...settings }),
    update(partial) {
      settings = mergeAppSettings(settings, partial)
      return { ...settings }
    },
  }
}
