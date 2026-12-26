# Optional LAN setup for E2E (alternative to the reverse tunnel)
# The default two-node flow uses SSH -R 8787 and needs NO firewall/LAN changes.
# Use this only when the remote build points at a LAN API address.
# Run as Administrator.
param(
  [int]$Port = 8787,
  [string]$RuleName = "mb-browser e2e API",
  [switch]$SkipFirewall
)

$ErrorActionPreference = "Stop"

Write-Host "== LAN address candidates ==" -ForegroundColor Cyan
$addresses = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object {
    $_.IPAddress -notlike "127.*" -and
    $_.IPAddress -notlike "169.254.*" -and
    $_.IPAddress -notlike "172.1*.*"
  } |
  Select-Object IPAddress, InterfaceAlias, PrefixLength

if (-not $addresses) {
  Write-Warning "No LAN address found. Check cable / virtual switch."
}
else {
  $addresses | Format-Table -AutoSize
}

if (-not $SkipFirewall) {
  $existing = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Host "Firewall rule exists: $RuleName" -ForegroundColor Yellow
  }
  else {
    New-NetFirewallRule `
      -DisplayName $RuleName `
      -Direction Inbound `
      -Protocol TCP `
      -LocalPort $Port `
      -Action Allow `
      -Profile Private, Domain | Out-Null
    Write-Host "Added inbound rule: TCP $Port (Private/Domain)" -ForegroundColor Green
  }
}

Write-Host ""
Write-Host "== Start API on all interfaces (optional mode) ==" -ForegroundColor Cyan
Write-Host "  pnpm --filter @mb-browser/api dev -- --ip 0.0.0.0"
Write-Host ""
Write-Host "== Remote node env (optional mode) ==" -ForegroundColor Cyan
foreach ($address in $addresses) {
  Write-Host ("  E2E_REMOTE_API_BASE_URL=http://{0}:{1}" -f $address.IPAddress, $Port)
}
Write-Host ""
Write-Host "Default mode: no firewall/LAN changes; use SSH -R 8787 (see runbooks/e2e-two-node.md)."
