# 文档索引

本目录是 mb-browser 开发的**权威来源**。根目录 README 仅为概览。文档与代码冲突时，应同步更新；重大设计变更需编写 [ADR](./adr/README.md)。

## 入门

| 文档 | 内容 |
|------|------|
| **[product.md](./product.md)** | **产品说明** — 定位、系统组成、浏览器管理、同步策略摘要、路线图 |
| [persona.md](./persona.md) | **产品用户画像**（proto-persona）— 角色、JTBD、关键假设 |
| **[setup-guide.md](./setup-guide.md)** | **完整搭建指南** — 本地开发、Admin/CLI/Desktop 配置、生产部署、排错 |
| [deployment.md](./deployment.md) | 生产部署精简清单、发布顺序与回滚 |
| [secrets.md](./secrets.md) | **Worker 密钥详解** — `JWT_SECRET`、`CONFIG_ENCRYPTION_KEY` |
| [runbooks/production-cloudflare-r2-setup.md](./runbooks/production-cloudflare-r2-setup.md) | **生产就绪** — 主 Cloudflare 账号 R2 直连凭证（Admin 一次性配置） |
| [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md) | **事件响应** — `CONFIG_ENCRYPTION_KEY` 被恶意篡改 / 泄露 |
| [runbooks/e2e-two-node.md](./runbooks/e2e-two-node.md) | **双端 E2E** — Windows 编排 + 远端 Linux / macOS（SSH 隧道 + CDP） |
| [runbooks/e2e-three-node.md](./runbooks/e2e-three-node.md) | **三端联动** — 接力、并发争抢、同步冲突三选（`test:e2e:three-node` / `three-contention` / `three-conflict`） |
| [runbooks/e2e-native-matrix.md](./runbooks/e2e-native-matrix.md) | **三端原生 E2E** — Windows/Ubuntu/macOS 各自运行完整单端套件（`pnpm test:e2e:matrix`） |
| [runbooks/logging.md](./runbooks/logging.md) | **Runbook — 日志与排障** — traceId 排查流程、级别/持久化、常见故障第一现场、保留与隐私（ADR-019） |
| [runbooks/log-aggregation.md](./runbooks/log-aggregation.md) | **Runbook — 外部日志聚合** — Tail Worker、Logpush → Axiom/Datadog、字段白名单、接入验证与密钥红线 |
| [runbooks/proxy-core-sync-cleanup.md](./runbooks/proxy-core-sync-cleanup.md) | **Runbook — 同步历史中的代理凭据** — 旧客户端 `.proxy-core/config.json` 进入 R2 的清单（dry-run）、凭据轮换与清理 |
| [runbooks/standalone-package.md](./runbooks/standalone-package.md) | **Runbook — 导出包许可与 Windows 单应用** — 许可密钥、Desktop/CLI 导出、壳与运行时组装、吊销与边界（ADR-022） |
| [runbooks/cloakbrowser-upgrade.md](./runbooks/cloakbrowser-upgrade.md) | **Runbook — CloakBrowser 升级** — 各平台同一主版本（ADR-024）、上游版本核对、lock 更新、验证与发布、禁止降级 |
| [runbooks/desktop-release-hardening.md](./runbooks/desktop-release-hardening.md) | **Runbook — Desktop 发布硬化** — mihomo/CloakBrowser 运行时 hash、`check:binaries`、平台 pin、macOS/Windows 签名/公证与更新清单 |
| [runbooks/linux-packaging.md](./runbooks/linux-packaging.md) | **Runbook — Linux deb 打包** — 无 root 获取 `ar`、electron-builder deb target、包内容验证 |
| [runbooks/data-recovery-drill.md](./runbooks/data-recovery-drill.md) | **Runbook — 数据保护与恢复** — 白名单表 D1 备份/恢复、`restoreOrder`、密钥轮换、删除边界与 R2 剩余风险 |
| [runbooks/d1-r2-business-restore.md](./runbooks/d1-r2-business-restore.md) | **Runbook — D1 + R2 业务恢复** — 本地隔离恢复 D1 元数据 + R2 业务对象、恢复后 Browser 启动/扩展/代理/geo 验证与限制 |

## 设计

| 文档 | 内容 |
|------|------|
| [adr/019-logging-and-diagnostics.md](./adr/019-logging-and-diagnostics.md) | **ADR-019** — 日志模型 v2、单一 traceId、边界必记、存储分层与隐私约束 |

## 参考

| 文档 | 内容 |
|------|------|
| [../ARCHITECTURE.md](../ARCHITECTURE.md) | **现行架构地图** — 技术栈、仓库地图、关键路径、数据模型 |
| [development.md](./development.md) | 包规则、禁止模式、本地命令 |
| [security.md](./security.md) | JWT、Worker 密钥、日志 |
| [secrets.md](./secrets.md) | `JWT_SECRET` / `CONFIG_ENCRYPTION_KEY` 详细说明 |
| [api.md](./api.md) | Worker HTTP API（browsers、instances、sync、browser data） |
| [incremental-sync.md](./incremental-sync.md) | ADR-006 增量上传/拉取、版本文件、History 自动写入 |
| [adr/012-d1-schema-squash.md](./adr/012-d1-schema-squash.md) | D1 schema 合并（ADR-012） |
| [adr/010-browser-history-admin-only.md](./adr/010-browser-history-admin-only.md) | History 全量历史仅 Admin 管理 |
| [desktop-macos.md](./desktop-macos.md) | Desktop macOS 退出/同步体验 |
| [desktop-windows.md](./desktop-windows.md) | Desktop Windows 托盘、NSIS 打包、Defender 排错 |
| [desktop-linux.md](./desktop-linux.md) | Desktop Linux 依赖、沙箱/AppArmor、AppImage/deb、Xvfb |
| [runbooks/linux-vm-automation.md](./runbooks/linux-vm-automation.md) | **Runbook — Linux 测试节点全自动搭建**：Linux 主机或虚拟机（autoinstall + SSH 接管，附可选 Hyper-V 辅助脚本）；远端 macOS 经 SSH 驱动 darwin-arm64 |
| [adr/009-browser-groups.md](./adr/009-browser-groups.md) | 浏览器分组（ADR-009，已接受） |
| [adr/018-browser-ownership-and-shared-pool.md](./adr/018-browser-ownership-and-shared-pool.md) | Browser 归属、使用级分享与共享池（ADR-018，已实施） |
| [adr/](./adr/) | 架构决策记录索引 |
