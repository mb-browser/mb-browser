# 创建 Ubuntu 测试 VM（Hyper-V Gen2）——用作三平台 E2E 的 linux-x64 节点
# 前提：Hyper-V 已启用并重启生效；管理员 PowerShell；已下载 Ubuntu ISO
# 用法：管理员 PowerShell 执行 .\hyperv-create-ubuntu-vm.ps1 -IsoPath <iso 路径> [-VhdDir <VM 磁盘目录>]
param(
  [Parameter(Mandatory)]
  [string]$IsoPath,
  [string]$VmName = 'ubuntu-e2e',
  [string]$VhdDir = "$env:PUBLIC\Documents\Hyper-V",
  [int]$MemoryGB = 8,
  [int]$CpuCount = 4,
  [int]$DiskGB = 80
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command Get-VM -ErrorAction SilentlyContinue)) {
  throw 'Hyper-V cmdlet 不可用：先启用 Microsoft-Hyper-V-All 并重启'
}
if (Get-VM -Name $VmName -ErrorAction SilentlyContinue) {
  throw "VM '$VmName' 已存在；如需重建先 Remove-VM"
}
if (-not (Test-Path $IsoPath)) {
  throw "ISO 不存在：$IsoPath"
}

New-Item -ItemType Directory -Force -Path $VhdDir | Out-Null
$vhdPath = Join-Path $VhdDir "$VmName.vhdx"

New-VHD -Path $vhdPath -SizeBytes ($DiskGB * 1GB) -Dynamic | Out-Null
New-VM -Name $VmName -Generation 2 -MemoryStartupBytes ($MemoryGB * 1GB) -VHDPath $vhdPath -SwitchName 'Default Switch' | Out-Null
Set-VMProcessor -VMName $VmName -Count $CpuCount

# Gen2 默认开启安全启动；Ubuntu 的 shim 由 MS CA 签发，用该模板即可引导
Set-VMFirmware -VMName $VmName -SecureBootTemplate 'MicrosoftUEFICertificateAuthority'
Add-VMDvdDrive -VMName $VmName -Path $IsoPath
Set-VMFirmware -VMName $VmName -FirstBootDevice (Get-VMDvdDrive -VMName $VmName)

Start-VM -Name $VmName
Write-Output "VM '$VmName' 已启动。执行 Connect-VM（或 Hyper-V 管理器）进入 Ubuntu 安装向导："
Write-Output '  - Install Ubuntu → Erase disk and install Ubuntu（仅清 VM 虚拟盘，安全）'
Write-Output '  - 创建用户后等待安装完成 → VM 内重启 → 进桌面后跑 scripts/linux-guest-setup.sh'
