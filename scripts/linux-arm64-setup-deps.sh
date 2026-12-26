#!/usr/bin/env bash
# Ubuntu 24.04 arm64 Desktop smoke helpers.
#
# Preferred (needs sudo once):
#   bash scripts/linux-arm64-setup-deps.sh
#
# Electron sandbox on Linux without root:
#   chrome-sandbox 需要 root:root + mode 4755；虚拟机或受限账户常无 sudo。
#   `pnpm dev:desktop` / `apps/desktop` 的 dev 脚本在 Linux 上会自动加
#   `--no-sandbox --disable-setuid-sandbox`（会有黄条警告，联调可接受）。
#   若有 sudo，也可一次性：
#     sudo chown root:root node_modules/.pnpm/electron@*/node_modules/electron/dist/chrome-sandbox
#     sudo chmod 4755 node_modules/.pnpm/electron@*/node_modules/electron/dist/chrome-sandbox
#
# If sudo is unavailable: GTK stack is often already present on Ubuntu Desktop.
# Electron still needs a display — extract Xvfb into ~/opt without root:
#   mkdir -p ~/opt/xvfb-extract && cd /tmp
#   apt-get download xvfb xserver-common xserver-xorg-core
#   dpkg-deb -x xvfb_*.deb ~/opt/xvfb-extract
#   dpkg-deb -x xserver-common_*.deb ~/opt/xvfb-extract
#   dpkg-deb -x xserver-xorg-core_*.deb ~/opt/xvfb-extract
#   ~/opt/xvfb-extract/usr/bin/Xvfb :99 -screen 0 1280x800x24 &
#   DISPLAY=:99 pnpm --filter @mb-browser/desktop dev
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

sudo apt-get update
sudo apt-get install -y \
  curl git ca-certificates build-essential \
  libgtk-3-0t64 libnotify4 libnss3 libxss1 libxtst6 xdg-utils \
  libatspi2.0-0 libuuid1 libsecret-1-0 libasound2t64 \
  libgbm1 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
  libxfixes3 libxrandr2 libcups2t64 \
  xvfb

echo "OK: Electron / Desktop runtime deps installed."
