# ADR-002：CloakBrowser 运行于外置 OS 窗口

- **状态**：已接受

## 背景

在 Electron `BrowserWindow` 内嵌 Chromium 会将控制 UI 与 Browser 浏览器耦合，并使多 Browser 隔离复杂化。

## 决策

- Electron 仅为**控制面板**。
- Browser 通过 CloakBrowser `launchPersistentContext` 在独立 OS 窗口启动。
- core 中 `BrowserController` 负责生命周期编排；desktop 提供 `cloakBrowserLauncher`。

## 后果

- **正面**：职责清晰；符合反检测浏览器模型。
- **负面**：需同时支持两套窗口栈（Electron + CloakBrowser）于 macOS。

## 曾考虑的替代方案

- **Electron BrowserView**：因 Browser 隔离与指纹工具需求而拒绝。
