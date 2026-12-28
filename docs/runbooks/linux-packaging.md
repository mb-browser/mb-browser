# Runbook — Linux deb 打包（无 root / 最小镜像）

- **适用（部署形态）**：两者——Desktop 打包，与服务端是自建还是 Cloudflare 无关
- **适用（环境）**：Ubuntu 24.04 x64 / arm64 测试机或无 sudo 的最小 Linux 环境；应用已能产出 AppImage，只需补 deb target
- **关联**：[desktop-linux.md](../desktop-linux.md) · [desktop-release-hardening.md](./desktop-release-hardening.md) · [electron-builder.yml](../../apps/desktop/electron-builder.yml)

> **arm64**：`electron-builder.yml` 的 Linux target 不固定 arch，`pack:linux` 也按宿主架构拉取 mihomo；在 Ubuntu arm64 主机直接 `pnpm pack:linux` 即产出 arm64 的 AppImage / deb（`${arch}` 为 `arm64`，deb `Architecture: arm64`）。不承诺 x64→arm64 交叉构建。下文 §2 的 `binutils-x86-64-linux-gnu` 是 x64 方案，arm64 机器通常自带 `/usr/bin/ar`，缺少时对应包名为 `binutils-aarch64-linux-gnu` / `aarch64-linux-gnu-ar`。另：electron-builder 26.15.0 的 arm64 AppImage runtime 依赖未版本化 `libz.so`（Ubuntu 24.04 默认只有 `libz.so.1`）；缺它会报 `libz.so: cannot open shared object file`，可安装 `zlib1g-dev`（或 `ln -s libz.so.1 libz.so`）后运行，或直接使用 deb（无此附加依赖）。

## 1. 前置依赖

| 依赖 | 检查 |
|------|------|
| Node ≥ 22.23 + pnpm 9 | `node -v && pnpm -v` |
| 仓库依赖已安装 | `pnpm install` |
| 应用构建产物 | `apps/desktop/out/`、`apps/desktop/release/linux-unpacked/` 存在（AppImage 能产出即说明这一步 OK） |
| `dpkg-deb` | Ubuntu 自带，`command -v dpkg-deb` |
| `ar`（仅 fpm 需要） | `command -v ar`；缺失时按 §2 无 root 获取 |

> electron-builder 26.x 的 deb target 调用其内置 fpm；fpm 最终执行 `ar` 归档。未安装 binutils 时 deb 阶段失败，且 `sudo apt install` 不可用时按 §2 处理。

## 2. 无 root 获取 ar

`apt-get download` 只下载不安装，不需要 root。最小集合三个包：

```bash
mkdir -p /tmp/mb-ar-dl /tmp/mb-ar-root /tmp/mb-ar-bin
cd /tmp/mb-ar-dl
apt-get download binutils-x86-64-linux-gnu libbinutils libsframe1

for f in *.deb; do
  dpkg-deb -x "$f" /tmp/mb-ar-root
done

ln -sf /tmp/mb-ar-root/usr/bin/x86_64-linux-gnu-ar /tmp/mb-ar-bin/ar
export PATH=/tmp/mb-ar-bin:$PATH
export LD_LIBRARY_PATH=/tmp/mb-ar-root/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH

ar --version   # 期望：GNU ar (GNU Binutils for Ubuntu) 2.42
```

说明：

- `libbinutils` 提供 `libbfd-2.42-system.so`；`libsframe1` 提供 `libsframe.so.1`。只解压 `binutils-x86-64-linux-gnu` 会报这两个 so 缺失。
- 无需 `sudo`、`dpkg -i`；所有文件只在 `/tmp`，不修改系统。
- 离线环境可从同版本 Ubuntu 机器拷贝上述三个 deb；若 `ldd` 仍报缺库，再补 `binutils-common`、`libctf0`、`libctf-nobfd0`、`libgprofng0`。

## 3. 构建

已有 `out/` 时只跑 deb target：

```bash
cd apps/desktop
export PATH=/tmp/mb-ar-bin:$PATH   # Node 不在 PATH 时一并加入其 bin 目录
export LD_LIBRARY_PATH=/tmp/mb-ar-root/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH
pnpm exec electron-builder --linux deb --config electron-builder.yml
```

需要同时重建应用与 AppImage + deb 时：

```bash
cd apps/desktop
export PATH=/tmp/mb-ar-bin:$PATH   # Node 不在 PATH 时一并加入其 bin 目录
export LD_LIBRARY_PATH=/tmp/mb-ar-root/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH
pnpm run pack:linux
```

产物：

```text
apps/desktop/release/MB Browser-<version>-amd64.deb   # x64 主机
apps/desktop/release/MB Browser-<version>-arm64.deb   # arm64 主机
```

`<version>` 是 `apps/desktop/package.json` 的 `version`。命名来自 `electron-builder.yml` 的 `${productName}-${version}-${arch}.${ext}`；deb 架构随宿主（x64→`amd64`，arm64→`arm64`）。x64 deb 约 100 MiB 量级（AppImage 同目录产出）。

## 4. 验证（不需要 root）

```bash
VERSION=$(node -p "require('./apps/desktop/package.json').version")
D="apps/desktop/release/MB Browser-${VERSION}-amd64.deb"

dpkg-deb --info "$D"
dpkg-deb --contents "$D" | grep -E \
  'opt/MB Browser/(mb-browser|resources/app.asar|resources/binaries.lock.json|resources/proxy-core/(mihomo|proxy-core.lock.json))$'
```

期望五条都在，且 `mb-browser`、`mihomo` 为 `-rwxr-xr-x`，`app.asar` 与两个 lock 为普通文件。

解包抽检（不安装）：

```bash
rm -rf /tmp/mb-deb-verify && mkdir -p /tmp/mb-deb-verify
dpkg-deb -x "$D" /tmp/mb-deb-verify
cd "/tmp/mb-deb-verify/opt/MB Browser"

file mb-browser resources/proxy-core/mihomo
sha256sum mb-browser   # 应与 apps/desktop/release/linux-unpacked/mb-browser 一致

node -e '
  for (const p of ["resources/binaries.lock.json", "resources/proxy-core/proxy-core.lock.json"])
    JSON.parse(require("fs").readFileSync(p, "utf8"));
  console.log("locks OK");
'
```

`dpkg -i` / root 安装不在本 runbook 范围；用 deb 解包目录直接跑完整 E2E 可验证安装内容：

```bash
cd apps/desktop
E2E_SKIP_BUILD=1 \
E2E_DESKTOP_EXECUTABLE="/tmp/mb-deb-verify/opt/MB Browser/mb-browser" \
E2E_DESKTOP_NO_SANDBOX=1 \
E2E_PROXY_NODE_JSON=/abs/path/node.json \
./node_modules/.bin/playwright test e2e/proxy-profile-real-node.spec.ts
```

## 5. 常见失败

| 现象 | 原因 / 处理 |
|------|-------------|
| fpm 报 `ar: not found` 或 `Need executable 'ar'` | `PATH` 未包含 `/tmp/mb-ar-bin`，或 symlink 目标不存在 |
| `libbfd-2.42-system.so: cannot open shared object file` | 缺 `libbinutils`，或 `LD_LIBRARY_PATH` 未导出 |
| `libsframe.so.1: cannot open shared object file` | 缺 `libsframe1` |
| `apt-get download` 失败 | 当前目录不可写或无网络；换到 `/tmp` 后重试，检查 `security.ubuntu.com` 可达 |
| 长时间停在 `building target=deb` | fpm 用 xz 压缩 300+ MB，属正常；不要并发再起一个 electron-builder |
| 清进程后 SSH 退出码 255 | 不要 `pkill -f "electron-builder --linux deb"`（会匹配当前 SSH 命令自身）；先 `pgrep -af` 找 PID 再 `kill <pid>`，或用 `electro[n]-builder` 避免自匹配 |
| 仍失败 | 兜底用 `dpkg-deb -b` 从 `release/linux-unpacked` 手工构造，但不会有 electron-builder 的 postinst（chrome-sandbox 权限等）且命名可能不同；只能作为临时方案，不能当作 electron-builder 成功 |

手工兜底示例：

```bash
VERSION=$(node -p "require('./package.json').version")   # 当前目录 apps/desktop
rm -rf /tmp/mb-deb-manual
mkdir -p /tmp/mb-deb-manual/DEBIAN /tmp/mb-deb-manual/opt
cp -a release/linux-unpacked "/tmp/mb-deb-manual/opt/MB Browser"

cat > /tmp/mb-deb-manual/DEBIAN/control <<EOF
Package: mb-browser
Version: ${VERSION}
Architecture: amd64
Maintainer: mb-browser@example.com
Description: MB Browser
EOF

dpkg-deb --build /tmp/mb-deb-manual "/tmp/MB Browser-${VERSION}-amd64.manual.deb"
dpkg-deb --info "/tmp/MB Browser-${VERSION}-amd64.manual.deb"
```