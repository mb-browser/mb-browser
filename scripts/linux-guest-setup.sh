#!/usr/bin/env bash
# Ubuntu 24.04 guest 一键环境（linux-x64 测试端，配合 scripts/hyperv-create-ubuntu-vm.ps1）
# 用法（VM 内）：
#   API_BASE="https://<生产 Worker>" bash linux-guest-setup.sh [可选 deb 路径]
# 行为：装 Desktop 运行依赖 → 写 ~/.mb-browser/settings.json → 校验 API 可达 → （可选）安装 deb
set -euo pipefail

: "${API_BASE:?请先 export API_BASE=<生产 Worker URL 或 http://<宿主IP>:8787>}"

echo "== 1/3 系统依赖（清单与 docs/desktop-linux.md 对齐）=="
sudo apt-get update -qq
sudo apt-get install -y libgtk-3-0t64 libnotify4 libnss3 libxss1 libxtst6 xdg-utils

echo "== 2/3 客户端 API 指向 =="
mkdir -p "$HOME/.mb-browser"
printf '{"apiBaseUrl": "%s"}\n' "${API_BASE%/}" > "$HOME/.mb-browser/settings.json"
echo "已写入 ~/.mb-browser/settings.json -> $API_BASE"
curl -sf "${API_BASE%/}/health" >/dev/null && echo "API health OK"

echo "== 3/3 安装包（可选）=="
if [ "${1:-}" != "" ]; then
  sudo dpkg -i "$1" || sudo apt-get -f install -y
  echo "已安装：$1"
else
  echo "未提供 deb；可稍后执行：sudo dpkg -i 'MB Browser-<ver>-amd64.deb'"
fi

echo "== 完成。启动 Desktop 并登录即可 =="
