#!/usr/bin/env bash
# 固定 Ubuntu 测试 VM 的 E2E 网卡地址
# 在 VM 内执行（需要 sudo）：
#   sudo bash scripts/e2e-vm-static-ip.sh [iface]
# 默认 eth1（由 host 的 hyperv-e2e-network.ps1 添加的第二块网卡）。
set -euo pipefail

IFACE="${1:-eth1}"
IP="${E2E_VM_IP:-192.168.56.2}"
PREFIX="${E2E_VM_PREFIX:-24}"
CONF="/etc/netplan/60-e2e-static.yaml"

if ! ip link show "$IFACE" >/dev/null 2>&1; then
  echo "网卡 $IFACE 不存在。先运行 scripts/hyperv-e2e-network.ps1，或传正确的接口名。" >&2
  ip -o link show | awk -F': ' '{print "  - " $2}' >&2
  exit 1
fi

cat > "$CONF" <<EOF
network:
  version: 2
  ethernets:
    $IFACE:
      addresses: [$IP/$PREFIX]
      optional: true
EOF
chmod 600 "$CONF"

netplan apply

echo "已配置 $IFACE = $IP/$PREFIX"
ip -4 addr show "$IFACE" | grep -E "inet "
echo "验证（从 Windows）：ssh <user>@$IP"
