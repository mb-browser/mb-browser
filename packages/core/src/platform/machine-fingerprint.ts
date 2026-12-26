import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

/**
 * ADR-022：机器指纹。
 * 只把哈希发给许可服务，不上传 MachineGuid / SMBIOS / 磁盘序列号原文。
 * 目标：稳定、跨重启不变；不承诺抵抗虚拟机克隆或硬件伪造。
 */

const execFileAsync = promisify(execFile)

export type MachineFingerprintErrorCode = 'unsupported_platform' | 'fingerprint_unavailable'

export class MachineFingerprintError extends Error {
  constructor(
    readonly code: MachineFingerprintErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'MachineFingerprintError'
  }
}

export interface MachineFingerprintDeps {
  platform?: NodeJS.Platform
  runCommand?: (file: string, args: string[]) => Promise<string>
  readTextFile?: (path: string) => Promise<string>
  /** Windows 来源查询失败后的重试间隔（线性递增）；测试传 0。 */
  retryDelayMs?: number
}

async function defaultRunCommand(file: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(file, args, {
    timeout: 8_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
  })
  return stdout
}

async function defaultReadTextFile(path: string): Promise<string> {
  return readFile(path, 'utf8')
}

function clean(value: string | undefined | null): string | null {
  const trimmed = value?.replace(/\u0000/g, '').trim()
  return trimmed ? trimmed : null
}

function parseRegValue(output: string, valueName: string): string | null {
  const line = output.split(/\r?\n/).find(item => item.includes(valueName))
  if (!line)
    return null
  const match = line.match(/REG_\w+\s+(.+)$/)
  return clean(match?.[1])
}

function parseQuotedValue(output: string, key: string): string | null {
  const match = output.match(new RegExp(`"${key}"\\s*=\\s*"([^"]+)"`))
  return clean(match?.[1])
}

const SOURCE_ATTEMPTS = 3
const SOURCE_RETRY_DELAY_MS = 500

/**
 * 命令启动了、自己以非零码退出（reg.exe 找不到键值时退出码为 1）：该来源在本机不存在。
 * 其余情况——起不来（被拦截）、超时被杀、被信号终止——只说明这一次没问到。
 */
function exitedOnItsOwn(error: unknown): boolean {
  const info = error as { code?: unknown, killed?: boolean, signal?: unknown } | null
  return typeof info?.code === 'number' && !info.killed && !info.signal
}

/**
 * 返回 null 表示来源不存在，可以看下一个来源；本次调用失败则重试，仍失败就抛错。
 * 不能把「这次没问到」当成「没有」：回落到下一个来源会让同一台机器算出另一个指纹，
 * single 绑定下被拒，none 绑定下被当成换机并隔离当前 Cookies。
 */
async function queryWindowsSource(
  label: string,
  run: () => Promise<string>,
  retryDelayMs: number,
): Promise<string | null> {
  let lastError: unknown = null
  for (let attempt = 1; attempt <= SOURCE_ATTEMPTS; attempt += 1) {
    try {
      return await run()
    }
    catch (error) {
      if (exitedOnItsOwn(error))
        return null
      lastError = error
      if (attempt < SOURCE_ATTEMPTS && retryDelayMs > 0)
        await new Promise(resolve => setTimeout(resolve, retryDelayMs * attempt))
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError)
  throw new MachineFingerprintError(
    'fingerprint_unavailable',
    `could not read ${label} after ${SOURCE_ATTEMPTS} attempts (${reason}); try again`,
  )
}

async function windowsParts(
  deps: Required<Pick<MachineFingerprintDeps, 'runCommand'>>,
  retryDelayMs: number,
): Promise<string[]> {
  // 只选一个主标识；来源按固定顺序，前一个确实不存在才看下一个。
  const reg = await queryWindowsSource('MachineGuid', () => deps.runCommand('reg.exe', [
    'query',
    // 反斜杠必须转义；未转义时实际传入 HKLMSOFTWAREMicrosoftCryptography，必然失败并静默回退 SMBIOS
    'HKLM\\SOFTWARE\\Microsoft\\Cryptography',
    '/v',
    'MachineGuid',
  ]), retryDelayMs)
  const guid = reg === null ? null : parseRegValue(reg, 'MachineGuid')
  if (guid)
    return [`machine-guid:${guid.toLowerCase()}`]

  const uuid = clean(await queryWindowsSource('SMBIOS UUID', () => deps.runCommand('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    '(Get-CimInstance Win32_ComputerSystemProduct).UUID',
  ]), retryDelayMs))
  if (uuid && uuid.toLowerCase() !== 'ffffffff-ffff-ffff-ffff-ffffffffffff')
    return [`smbios-uuid:${uuid.toLowerCase()}`]

  const serial = clean(await queryWindowsSource('system volume serial', () => deps.runCommand('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'").VolumeSerialNumber`,
  ]), retryDelayMs))
  if (serial)
    return [`system-volume:${serial.toLowerCase()}`]

  return []
}

async function macParts(deps: Required<Pick<MachineFingerprintDeps, 'runCommand'>>): Promise<string[]> {
  const output = await deps.runCommand('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
  const uuid = parseQuotedValue(output, 'IOPlatformUUID')
  if (!uuid)
    throw new MachineFingerprintError('fingerprint_unavailable', 'IOPlatformUUID is unavailable')
  return [`io-platform-uuid:${uuid.toLowerCase()}`]
}

async function linuxParts(
  deps: Required<Pick<MachineFingerprintDeps, 'readTextFile'>>,
): Promise<string[]> {
  for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const value = clean(await deps.readTextFile(path))
      if (value)
        return [`machine-id:${value.toLowerCase()}`]
    }
    catch {
      // 尝试下一个
    }
  }
  try {
    const value = clean(await deps.readTextFile('/sys/class/dmi/id/product_uuid'))
    if (value)
      return [`dmi-uuid:${value.toLowerCase()}`]
  }
  catch {
    // DMI 可能受权限限制
  }
  return []
}

export function hashMachineFingerprintParts(parts: string[]): string {
  return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex')
}

export async function resolveMachineFingerprint(
  deps: MachineFingerprintDeps = {},
): Promise<string> {
  const platform = deps.platform ?? process.platform
  const runCommand = deps.runCommand ?? defaultRunCommand
  const readTextFile = deps.readTextFile ?? defaultReadTextFile

  let parts: string[]
  if (platform === 'win32')
    parts = await windowsParts({ runCommand }, deps.retryDelayMs ?? SOURCE_RETRY_DELAY_MS)
  else if (platform === 'darwin')
    parts = await macParts({ runCommand })
  else if (platform === 'linux')
    parts = await linuxParts({ readTextFile })
  else
    throw new MachineFingerprintError('unsupported_platform', `unsupported platform: ${platform}`)

  if (parts.length === 0)
    throw new MachineFingerprintError('fingerprint_unavailable', 'no stable machine identifiers found')
  return hashMachineFingerprintParts(parts)
}

/**
 * 指纹算法迁移：本机按旧算法可能算出的指纹哈希。
 * 修正前 Windows 读不到 MachineGuid，实际用的是 SMBIOS UUID，再失败才是系统盘序列号；
 * 两个候选都返回，由调用方与已记录 / 已绑定的值比对。其他平台算法未变，返回空。
 * 每个候选要起一次 PowerShell，只在指纹对不上时才调用。
 */
export async function resolveLegacyMachineFingerprints(
  deps: MachineFingerprintDeps = {},
): Promise<string[]> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32')
    return []
  const runCommand = deps.runCommand ?? defaultRunCommand
  const hashes: string[] = []
  for (const [prefix, command] of [
    ['smbios-uuid', '(Get-CimInstance Win32_ComputerSystemProduct).UUID'],
    ['system-volume', `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'").VolumeSerialNumber`],
  ] as const) {
    try {
      const value = clean(await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]))
      if (!value || (prefix === 'smbios-uuid' && value.toLowerCase() === 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
        continue
      hashes.push(hashMachineFingerprintParts([`${prefix}:${value.toLowerCase()}`]))
    }
    catch {
      // 该来源不可用：跳过
    }
  }
  return hashes
}

let cached: Promise<string> | null = null

/** 生产入口：进程内缓存；失败不缓存，下次可重试。 */
export function getMachineFingerprint(): Promise<string> {
  if (!cached) {
    cached = resolveMachineFingerprint().catch((error) => {
      cached = null
      throw error
    })
  }
  return cached
}

/** 测试/诊断用。 */
export function resetMachineFingerprintCache(): void {
  cached = null
}