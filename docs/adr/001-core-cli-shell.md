# ADR-001：core → cli → shell 分层

- **状态**：已接受

## 背景

Browser 编排、API 访问与同步曾在 Electron 主进程中实现。这阻碍了 CLI 自动化，且 Admin 增加控制功能时会重复逻辑。

## 决策

1. 所有领域逻辑放在 `@mb-browser/core`。
2. `@mb-browser/cli` 为终端入口（设置、browsers、API 测试）。
3. `apps/desktop` 与 `apps/admin` 仅为壳：UI + 平台适配器。
4. Desktop 实现 `BrowserLauncher`（CloakBrowser）；core 实现 `BrowserController`。

## 后果

- **正面**：CLI 与 desktop 行为一致；core 更易测试。
- **负面**：core API 须保持稳定；破坏性变更需迁移说明。

## 曾考虑的替代方案

- **逻辑仅在 desktop**：拒绝 — 无无头/CI 路径。
- **合并 api-client + sync 包但不建 core**：拒绝 — 无法强制壳保持精简。
