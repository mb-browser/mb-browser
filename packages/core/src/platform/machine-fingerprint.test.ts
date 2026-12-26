import { describe, expect, it } from 'vitest'
import {
  MachineFingerprintError,
  hashMachineFingerprintParts,
  resolveLegacyMachineFingerprints,
  resolveMachineFingerprint,
} from './machine-fingerprint.js'

/** 命令跑起来了、自己以非零码退出：reg.exe 找不到键值时就是这样。 */
function exitedWith(code: number): Error {
  return Object.assign(new Error(`Command failed with exit code ${code}`), { code, killed: false, signal: null })
}

/** execFile 超时：进程被杀，没有退出码。 */
function timedOut(): Error {
  return Object.assign(new Error('Command timed out'), { code: null, killed: true, signal: 'SIGTERM' })
}

describe('machine fingerprint', () => {
  it('hashes stable Windows identifiers without leaking raw values', async () => {
    const runCommand = async (file: string, args: string[]) => {
      const command = args.join(' ')
      // 断言完整参数数组——注册表路径里的反斜杠必须真的传给 reg.exe
      if (file === 'reg.exe') {
        expect(args).toEqual(['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'])
        return 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\n    MachineGuid    REG_SZ    abc-123\n'
      }
      if (command.includes('Win32_ComputerSystemProduct'))
        return '11111111-2222-3333-4444-555555555555\n'
      if (command.includes('Win32_LogicalDisk'))
        return 'A1B2C3D4\n'
      throw new Error(`unexpected command: ${command}`)
    }

    const first = await resolveMachineFingerprint({ platform: 'win32', runCommand })
    const second = await resolveMachineFingerprint({ platform: 'win32', runCommand })
    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(first).not.toContain('abc-123')
    expect(first).not.toContain('11111111')
    // 读到的是 MachineGuid，而不是回退到 SMBIOS UUID
    expect(first).toBe(hashMachineFingerprintParts(['machine-guid:abc-123']))
  })

  it('passes the registry key with literal backslashes', async () => {
    const calls: Array<[string, string[]]> = []
    const runCommand = async (file: string, args: string[]) => {
      calls.push([file, args])
      if (file === 'reg.exe' && args[1] === 'HKLM\\SOFTWARE\\Microsoft\\Cryptography')
        return '    MachineGuid    REG_SZ    guid-xyz\n'
      throw new Error('reg.exe received a mangled key')
    }
    const fp = await resolveMachineFingerprint({ platform: 'win32', runCommand })
    expect(fp).toBe(hashMachineFingerprintParts(['machine-guid:guid-xyz']))
    expect(calls[0]![1][1]).toBe('HKLM\\SOFTWARE\\Microsoft\\Cryptography')
    expect(calls[0]![1][1]).toContain('\\')
  })

  it('changes when a Windows hardware identifier changes', async () => {
    const build = (uuid: string) => async (_file: string, args: string[]) => {
      const command = args.join(' ')
      if (command.includes('MachineGuid'))
        throw exitedWith(1)
      if (command.includes('Win32_ComputerSystemProduct'))
        return `${uuid}\n`
      if (command.includes('Win32_LogicalDisk'))
        return 'A1B2C3D4\n'
      throw new Error('unexpected')
    }

    const one = await resolveMachineFingerprint({ platform: 'win32', runCommand: build('uuid-1') })
    const two = await resolveMachineFingerprint({ platform: 'win32', runCommand: build('uuid-2') })
    expect(one).not.toBe(two)
  })

  it('uses IOPlatformUUID on macOS', async () => {
    const runCommand = async () => '    "IOPlatformUUID" = "0000-1111"\n'
    const fingerprint = await resolveMachineFingerprint({ platform: 'darwin', runCommand })
    expect(fingerprint).toHaveLength(64)
  })

  it('uses machine-id and DMI UUID on Linux', async () => {
    const readTextFile = async (path: string) => {
      if (path === '/etc/machine-id')
        return 'machine-id-value\n'
      if (path === '/sys/class/dmi/id/product_uuid')
        return 'dmi-value\n'
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }
    const fingerprint = await resolveMachineFingerprint({ platform: 'linux', readTextFile })
    expect(fingerprint).toBe(hashMachineFingerprintParts(['machine-id:machine-id-value']))
  })

  it('fails closed when no stable identifier is available', async () => {
    await expect(resolveMachineFingerprint({
      platform: 'win32',
      retryDelayMs: 0,
      runCommand: async () => {
        throw new Error('unavailable')
      },
    })).rejects.toMatchObject({ code: 'fingerprint_unavailable' })
  })

  it('fails closed when every Windows source is genuinely absent', async () => {
    await expect(resolveMachineFingerprint({
      platform: 'win32',
      retryDelayMs: 0,
      runCommand: async () => {
        throw exitedWith(1)
      },
    })).rejects.toMatchObject({ code: 'fingerprint_unavailable' })
  })
})

describe('transient source failures do not drift the fingerprint', () => {
  const smbios = '11111111-2222-3333-4444-555555555555'

  function sources(reg: () => Promise<string>) {
    const calls: string[] = []
    const runCommand = async (file: string, args: string[]) => {
      calls.push(file)
      if (file === 'reg.exe')
        return reg()
      if (args.join(' ').includes('Win32_ComputerSystemProduct'))
        return `${smbios}\n`
      return 'A1B2C3D4\n'
    }
    return { calls, runCommand }
  }

  it('reg.exe keeps timing out → fingerprint_unavailable, never the SMBIOS hash', async () => {
    const { calls, runCommand } = sources(async () => { throw timedOut() })
    const error = await resolveMachineFingerprint({ platform: 'win32', runCommand, retryDelayMs: 0 }).catch(e => e)
    expect(error).toBeInstanceOf(MachineFingerprintError)
    expect(error).toMatchObject({ code: 'fingerprint_unavailable' })
    // 重试了，但没有去问下一个来源
    expect(calls.filter(file => file === 'reg.exe').length).toBeGreaterThan(1)
    expect(calls).not.toContain('powershell.exe')
  })

  it('reg.exe cannot be spawned (blocked) → fingerprint_unavailable', async () => {
    const { runCommand } = sources(async () => {
      throw Object.assign(new Error('spawn reg.exe EPERM'), { code: 'EPERM' })
    })
    await expect(resolveMachineFingerprint({ platform: 'win32', runCommand, retryDelayMs: 0 }))
      .rejects.toMatchObject({ code: 'fingerprint_unavailable' })
  })

  it('one transient failure then success → the MachineGuid hash', async () => {
    let attempt = 0
    const { runCommand } = sources(async () => {
      attempt += 1
      if (attempt === 1)
        throw timedOut()
      return '    MachineGuid    REG_SZ    abc-123\n'
    })
    expect(await resolveMachineFingerprint({ platform: 'win32', runCommand, retryDelayMs: 0 }))
      .toBe(hashMachineFingerprintParts(['machine-guid:abc-123']))
  })

  it('reg.exe runs and reports the value is missing → falls back to SMBIOS', async () => {
    const { runCommand } = sources(async () => { throw exitedWith(1) })
    expect(await resolveMachineFingerprint({ platform: 'win32', runCommand, retryDelayMs: 0 }))
      .toBe(hashMachineFingerprintParts([`smbios-uuid:${smbios}`]))
  })

  it('SMBIOS query keeps timing out after MachineGuid is absent → unavailable, never the volume serial', async () => {
    const runCommand = async (file: string, args: string[]) => {
      if (file === 'reg.exe')
        throw exitedWith(1)
      if (args.join(' ').includes('Win32_ComputerSystemProduct'))
        throw timedOut()
      return 'A1B2C3D4\n'
    }
    await expect(resolveMachineFingerprint({ platform: 'win32', runCommand, retryDelayMs: 0 }))
      .rejects.toMatchObject({ code: 'fingerprint_unavailable' })
  })
})

describe('resolveLegacyMachineFingerprints (fingerprint algorithm migration)', () => {
  it('returns the SMBIOS and system-volume hashes the pre-fix Windows code could have produced', async () => {
    const runCommand = async (_file: string, args: string[]) => {
      const command = args.at(-1) ?? ''
      if (command.includes('Win32_ComputerSystemProduct'))
        return 'ABCD-1234\r\n'
      if (command.includes('VolumeSerialNumber'))
        return 'F00D\r\n'
      throw new Error(`unexpected command: ${command}`)
    }
    expect(await resolveLegacyMachineFingerprints({ platform: 'win32', runCommand })).toEqual([
      hashMachineFingerprintParts(['smbios-uuid:abcd-1234']),
      hashMachineFingerprintParts(['system-volume:f00d']),
    ])
  })

  it('skips sources that fail or return the all-ones placeholder', async () => {
    const runCommand = async (_file: string, args: string[]) => {
      if ((args.at(-1) ?? '').includes('Win32_ComputerSystemProduct'))
        return 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF'
      throw new Error('powershell blocked')
    }
    expect(await resolveLegacyMachineFingerprints({ platform: 'win32', runCommand })).toEqual([])
  })

  it('returns nothing on platforms whose algorithm never changed', async () => {
    const runCommand = async () => { throw new Error('must not run') }
    expect(await resolveLegacyMachineFingerprints({ platform: 'linux', runCommand })).toEqual([])
    expect(await resolveLegacyMachineFingerprints({ platform: 'darwin', runCommand })).toEqual([])
  })
})
