# 文档索引

本目录是 mb-browser 的**权威来源**；根目录 README 只是概览。文档与代码冲突时应同步更新；重大设计变更写 [ADR](./adr/README.md)。

「适用」一列：自建 = `apps/server` Node 服务端；CF = Cloudflare Worker + D1 + R2。

## 使用

| 文档 | 内容 |
|------|------|
| **[product.md](./product.md)** | 产品说明：定位、两种部署形态、浏览器管理、同步策略、路线图 |
| [persona.md](./persona.md) | 用户画像（proto-persona）：角色、JTBD、关键假设 |
| [admin-guide.md](./admin-guide.md) | Admin 使用指南：菜单、Setup 检查项、对象存储、用户与会话、代理档案 |
| [desktop-guide.md](./desktop-guide.md) | Desktop 使用指南：登录、服务器地址、「需要升级」提示、启动 Browser、代理测试、本机运行环境 |
| [desktop-windows.md](./desktop-windows.md) · [desktop-macos.md](./desktop-macos.md) · [desktop-linux.md](./desktop-linux.md) | 各平台 Desktop 的特有行为、打包与排错 |

## 部署与运维

| 文档 | 适用 | 内容 |
|------|------|------|
| **[self-host.md](./self-host.md)** | 自建 | 首选部署：Docker / Node / Windows 服务、环境变量、反向代理、数据目录与备份恢复、排障 |
| [deployment.md](./deployment.md) | CF | Cloudflare 部署、Desktop 发版（release.yml）、上线门槛与回滚 |
| **[upgrade.md](./upgrade.md)** | 两者 | 版本升级说明（0.2.x → 0.3.0 切换清单、对外接口变化） |
| [secrets.md](./secrets.md) | 两者 | 服务端密钥：`JWT_SECRET`、`CONFIG_ENCRYPTION_KEY`、初始管理员口令、许可密钥、GitHub OAuth；两种设法 |
| [security.md](./security.md) | 两者 | 鉴权、限流、响应头、协议门禁、自建服务端防护、日志与隐私 |
| [runbooks/logging.md](./runbooks/logging.md) | 两者 | 日志与排障：traceId、级别与持久化、常见故障第一现场（ADR-019） |
| [runbooks/log-aggregation.md](./runbooks/log-aggregation.md) | 两者 | 外部日志聚合：自建 stdout 采集、Tail Worker / Logpush、字段白名单 |
| [runbooks/data-recovery-drill.md](./runbooks/data-recovery-drill.md) | 两者 | 数据保护与恢复：SQLite 快照 / D1 备份恢复、密钥轮换、删除边界 |
| [runbooks/d1-r2-business-restore.md](./runbooks/d1-r2-business-restore.md) | CF | D1 + R2 业务恢复演练与恢复后验证 |
| [runbooks/config-encryption-key-compromise.md](./runbooks/config-encryption-key-compromise.md) | 两者 | 事件响应：`CONFIG_ENCRYPTION_KEY` 泄露或被篡改 |
| [runbooks/cloudflare-r2-direct-upload.md](./runbooks/cloudflare-r2-direct-upload.md) | CF | R2 预签名直传凭证（Admin 一次性配置） |
| [runbooks/proxy-core-sync-cleanup.md](./runbooks/proxy-core-sync-cleanup.md) | CF | 同步历史中的代理凭据：清单、轮换与清理 |
| [runbooks/standalone-package.md](./runbooks/standalone-package.md) | 两者 | 导出包许可与 Windows 单应用（ADR-022） |

## 开发与发布

| 文档 | 内容 |
|------|------|
| **[development.md](./development.md)** | 本地开发（`dev:desktop` / `dev:server` / `dev:api`）、包规则、测试、CI、开发排障 |
| [../ARCHITECTURE.md](../ARCHITECTURE.md) | 现行架构地图：技术栈、仓库地图、关键路径、数据模型 |
| [runbooks/desktop-release-hardening.md](./runbooks/desktop-release-hardening.md) | Desktop 发布硬化：二进制 hash、`check:binaries`、签名 / 公证 |
| [runbooks/cloakbrowser-upgrade.md](./runbooks/cloakbrowser-upgrade.md) | CloakBrowser 升级（各平台同一主版本，ADR-024） |
| [runbooks/linux-packaging.md](./runbooks/linux-packaging.md) | Linux AppImage / deb 打包 |
| [runbooks/e2e-native-matrix.md](./runbooks/e2e-native-matrix.md) | 三端原生 E2E（`pnpm test:e2e:matrix`） |
| [runbooks/e2e-two-node.md](./runbooks/e2e-two-node.md) | 双端 E2E：Windows 编排 + 远端 Linux / macOS |
| [runbooks/e2e-three-node.md](./runbooks/e2e-three-node.md) | 三端联动：接力、并发争抢、同步冲突 |
| [runbooks/linux-vm-automation.md](./runbooks/linux-vm-automation.md) | Linux 测试节点全自动搭建 |
| [../apps/api/migrations/README.md](../apps/api/migrations/README.md) | 数据库迁移规则（SQLite / PostgreSQL 成对） |

## 参考

| 文档 | 内容 |
|------|------|
| [api.md](./api.md) | 服务端 HTTP API、客户端协议版本 |
| [incremental-sync.md](./incremental-sync.md) | 增量上传 / 拉取、版本文件、History（ADR-006） |
| [adr/](./adr/README.md) | 架构决策记录索引；部署形态见 [ADR-025](./adr/025-self-host-first-deployment.md)，日志见 [ADR-019](./adr/019-logging-and-diagnostics.md) |
