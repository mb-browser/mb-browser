# Fixed E2E network for Hyper-V
# Run as Administrator:
#   powershell -ExecutionPolicy Bypass -File scripts/hyperv-e2e-network.ps1
# Creates an Internal switch `mb-e2e`, host address 192.168.56.1/24,
# and adds a second NIC to the test VM (leaves Default Switch untouched).
# Then run scripts/e2e-vm-static-ip.sh inside the VM (needs sudo).
param(
  [string]$SwitchName = "mb-e2e",
  [string]$HostIp = "192.168.56.1",
  [string]$VmIp = "192.168.56.2",
  [int]$PrefixLength = 24,
  [string]$VmName = "ubuntu-e2e",
  [string]$VmAdapterName = "e2e"
)

$ErrorActionPreference = "Stop"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  throw "Administrator PowerShell is required (create switch / change VM adapter)"
}

Write-Host "== 1/3 virtual switch ==" -ForegroundColor Cyan
$switch = Get-VMSwitch -Name $SwitchName -ErrorAction SilentlyContinue
if ($switch) {
  Write-Host "exists: $SwitchName"
}
else {
  New-VMSwitch -Name $SwitchName -SwitchType Internal | Out-Null
  Write-Host "created Internal switch: $SwitchName" -ForegroundColor Green
}

Write-Host "== 2/3 host fixed address ==" -ForegroundColor Cyan
$ifAlias = "vEthernet ($SwitchName)"
$existingIp = Get-NetIPAddress -InterfaceAlias $ifAlias -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -eq $HostIp }
if ($existingIp) {
  Write-Host "exists: $ifAlias = $HostIp/$PrefixLength"
}
else {
  New-NetIPAddress -InterfaceAlias $ifAlias -IPAddress $HostIp -PrefixLength $PrefixLength | Out-Null
  Write-Host "set: $ifAlias = $HostIp/$PrefixLength" -ForegroundColor Green
}

Write-Host "== 3/3 VM second adapter ==" -ForegroundColor Cyan
$adapter = Get-VMNetworkAdapter -VMName $VmName -Name $VmAdapterName -ErrorAction SilentlyContinue
if ($adapter) {
  if ($adapter.SwitchName -ne $SwitchName) {
    Connect-VMNetworkAdapter -VMName $VmName -Name $VmAdapterName -SwitchName $SwitchName
    Write-Host "reconnected adapter $VmAdapterName -> $SwitchName"
  }
  else {
    Write-Host "exists: $VmName/$VmAdapterName -> $SwitchName"
  }
}
else {
  Add-VMNetworkAdapter -VMName $VmName -Name $VmAdapterName -SwitchName $SwitchName | Out-Null
  Write-Host "added adapter: $VmName/$VmAdapterName -> $SwitchName" -ForegroundColor Green
}

Write-Host ""
Write-Host "== next (inside the VM, needs sudo) ==" -ForegroundColor Cyan
Write-Host "  sudo bash scripts/e2e-vm-static-ip.sh"
Write-Host ""
Write-Host "Address plan:"
Write-Host "  Windows : $HostIp/$PrefixLength"
Write-Host "  Ubuntu  : $VmIp/$PrefixLength (inside the VM: E2E_VM_IP=$VmIp)"
