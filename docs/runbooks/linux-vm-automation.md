# Runbook — Linux 测试节点全自动搭建（Linux 虚拟机 / 远端 macOS）

> **适用**：两者——测试节点搭建，与服务端部署形态无关。

- **用途**：为三平台实机测试矩阵（支持平台见 [product.md](../product.md)「支持平台」）提供可复现的 Linux 测试端搭建流程——**全程零 GUI 操作**：autoinstall 无人值守装系统 → SSH 接管 → 远程配置
- **关联**：[desktop-linux.md](../desktop-linux.md) · 仓库脚本 `scripts/hyperv-create-ubuntu-vm.ps1` / `scripts/linux-guest-setup.sh`

## 核心思路

不控制安装向导的鼠标键盘（VMConnect 显示层不稳定），而是：

1. **autoinstall seed 盘**：FAT32 虚拟盘（卷标 `CIDATA`）放 `user-data` / `meta-data`（cloud-init NoCloud 数据源）
2. VM 从 ISO 引导 → 安装器读 seed → **自动分区、建账号、装 SSH/桌面/依赖、注入公钥、开自动登录**
3. 宿主后台轮询 SSH 端口 → 通了即**免密 SSH 接管**，后续一切（写配置、装 deb、跑测试）远程执行

> 同一套技法可在 macOS（arm64）用 **Tart** 复刻，见 §2.3。换任何新 VM 一条命令重建。

## 1. Linux 虚拟机（以 Windows Hyper-V 为例，附可选辅助脚本）

### 1.1 步骤

| 步骤 | 命令 / 文件 |
|---|---|
| 环境检查 | `Win32_OperatingSystem` / 内存 / 磁盘空间 / `systeminfo`（hypervisor 已运行） |
| 启用 Hyper-V | `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart` → **重启一次** |
| ISO | Ubuntu 24.04 desktop amd64 ISO + `SHA256SUMS` 校验 → `<iso-dir>\` |
| SSH 密钥 + 密码哈希 | `ssh-keygen -t ed25519`（输出到 `<ssh-key>`）+ `openssl passwd -6`（测试账号） |
| seed 盘 | 256MB 动态 VHD → FAT32 卷标 **CIDATA** → 放 `user-data`（autoinstall：账号/公钥/自动登录/预装依赖）+ `meta-data` |
| 建 VM | `scripts/hyperv-create-ubuntu-vm.ps1`（可选辅助脚本：Gen2 / 内存、CPU、磁盘可用参数调整 / SecureBootTemplate `MicrosoftUEFICertificateAuthority` / DVD 优先引导） |
| 无人值守安装 | 引导后 subiquity 读 seed 自动执行，装完自动重启 |
| SSH 接管 | 宿主后台轮询（mDNS `<vm-hostname>.local` 优先，退化为 Default Switch /24 扫 22 端口） |

### 1.2 常见坑

| 坑 | 处理 |
|---|---|
| Windows PowerShell 5.1 把**无 BOM 的 UTF-8** 中文注释按系统代码页解析 → 脚本解析报错 | ps1 脚本加 UTF-8 BOM，或注释全英文 |
| `Format-Volume FAT32` 对 16MB 卷报 Size Not Supported | seed 盘用 256MB |
| `Stop-VM -TurnOff` 卡 `Stopping`（VMConnect 会话挂住 worker） | 杀 `vmconnect` 进程；仍不行则按 VMId 找 `vmwp.exe` 强杀（等价拔电源，安装前阶段零损失） |
| Windows 宿主交叉构建 AppImage/deb 不可行（`mksquashfs`/`fpm` 是 Linux 工具） | **不在 Windows 构建 linux 包**；由 CI `pack (ubuntu)` 产出 → `gh run download` 取 artifact |
| electron-builder 从 GitHub 下载超时/重置 | 如需镜像可设置 `ELECTRON_MIRROR` |
| 24.04 **桌面安装器**对 autoinstall 支持不全：`ssh.install-server` 被忽略、late-commands 的 apt 中途被打断（装完自动重启的时机切进去了） | SSH 后补：`dpkg --configure -a` → `apt install openssh-server` → `ssh-keygen -A`（host key 缺失会让 sshd 起不来）→ `systemctl enable --now ssh` |
| 公钥注入：late-commands 未生效 | 用密码登录注入一次公钥（如 `ssh-copy-id`），之后全转密钥 |
| **桌面端忽略 `settings.json` 里 CLI 的 `apiBaseUrl`，默认连构建期地址**（dev = `127.0.0.1:8787`）。也可以在登录页把服务器改成宿主的 LAN 地址（ADR-025），但预写的 token 会因签发方不符而失效 | 预写 token 后在 VM 里起 **SSH 反向隧道**：宿主 `ssh -f -N -R 127.0.0.1:8787:127.0.0.1:8787 <user>@<vm-ip>`——客户端连「本机 8787」实际直达宿主 API，两端共用同一 D1 |
| SSH 会话内启动 GUI：无 DISPLAY/XAUTHORITY | 从 `Xwayland` 进程 environ 提取（`pgrep -x Xwayland` → `/proc/<pid>/environ`）；SSH 非登录 shell 记得把 Node 所在的 `<node-bin>` 目录加进 PATH |
| `pkill -f "dev.mjs"` 会杀掉携带同名参数的 SSH 会话自身（exit 255 自杀） | pkill 模式避免与远程命令字符串自匹配 |

### 1.3 SSH 接管后的标准动作

```bash
# 宿主 → VM（Default Switch 私有网段，免密）
ssh -i <ssh-key> <user>@<vm-ip> '...'
# 验证依赖 → 写 API 指向 → 装 deb（CI artifact 拷入后）
API_BASE="<服务器地址>" bash scripts/linux-guest-setup.sh <deb 路径>
```

## 2. macOS 侧（darwin-arm64 宿主本体，无需 VM）

> Mac 只承担 darwin-arm64 **宿主**验证。`linux-arm64` 需在 Ubuntu arm64 实机原生验证；§1 的 x64 流程不变。

### 2.1 前提（一次性，人工）

1. Mac 开启 **远程登录**：系统设置 → 通用 → 共享 → Remote Login（SSH）
2. 从编排机 `ssh-copy-id` 一把公钥到 Mac

之后即可经 SSH 远程驱动 Mac，无需人在 Mac 前操作。

### 2.2 SSH 远程驱动的标准动作

| 动作 | 命令 |
|---|---|
| 环境巡检 | node / pnpm / git 版本、Xcode CLT、网络与 `~/.cloakbrowser` 缓存状态 |
| 构建打包 | `pnpm pack:mac`（darwin-arm64 dmg/zip） |
| 功能验证 | dev 模式跑 E2E 用例的 mac 部分；打包后安装冒烟 |
| 与 CI 互补 | CI `macos-*` runner 回归；真机覆盖安装与交互体验 |

### 2.3 附录：Tart arm64 VM（需要 arm64 Linux VM 时）

- `brew install cirrus-labs/cli/tart`——Apple Virtualization 底座，天生 CLI 化：`tart pull ghcr.io/cirruslabs/ubuntu:24.04`（arm64）→ 挂 CIDATA seed（同 §1 技法）→ `tart run --headless` → SSH 接管跑同一 guest 脚本
