# ADR-014：Browser 克隆（唯一 id + 跨平台复制）

- **状态**：已接受
- **背景**：曾考虑同一 Browser id 下按 OS 分片 userData；已拒绝，改为每 id 唯一 + Admin 克隆。

## 背景

每个 **Browser** 在 D1 与 R2 上对应**唯一 id** 与**一份** userData/sync 树。Mac 与 Windows 各用各的 Browser 行，**不**在同一 id 下按 OS 分叉 profile。

跨 OS「试验性迁移」通过 **Admin 克隆**：从源 Browser 复制最新 `bundle.tar.gz` + 重设 sync head，**创建新 Browser 行（新 uuid）**，并用 tag 标记来源与目标平台。

## 决策

### 1. R2 布局（恢复 ADR-006/008）

```text
browsers/{browserId}/
  sync/head.json
  bundle.tar.gz
  ...
```

**无** `platforms/{platform}/` 子路径。

### 2. 同步锁

`sync_locks` 主键仍为 `browser_id`（每 Browser 一把锁）。

### 3. instances.platform

保留为**遥测**（heartbeat 上报 Desktop OS），**不**参与 R2 路由。

### 4. Admin 克隆

`POST /api/admin/browsers/:sourceId/clone`

```typescript
{
  name?: string
  targetPlatform?: 'darwin' | 'win32' | 'linux'  // 新 Browser 的 platform tag
}
```

- 新建 D1 `browsers` 行（**新 id**）
- 可选复制 launch config（proxy、UA 等）自源 Browser
- 复制源 **bundle.tar.gz** → `browsers/{newId}/bundle.tar.gz`
- 新 id 写入 **full** sync head（`files: {}`）
- **新 Browser** 的 tags：去掉 `platform:*` / `clone:*`，设置 `platform:{mac|win|linux}` + `clone:from-{sourceId前8位}`
- 源 Browser **不变**

### 5. 标签

| slug | 含义 |
|------|------|
| `platform:mac` / `platform:win` / `platform:linux` | 此 Browser 主要面向的 OS |
| `clone:from-{shortId}` | 自某 Browser 克隆（试验） |

### 6. 入口与鉴权

| 入口 | 状态 | 说明 |
|------|------|------|
| **Admin** | ✅ 已实现 | `POST /api/admin/browsers/:sourceId/clone`（admin JWT）；Browsers 页 Clone 对话框 |
| **Desktop / CLI** | ✅ 已实现 | `POST /api/browsers/:sourceId/clone`（user JWT；共享池）；Desktop Clone 对话框；`targetPlatform` 默认本机 OS |

Clone 为**纯云端**操作（复制 R2 bundle + 新建 D1 行），不依赖 CloakBrowser 或本地 `userData`。前提：源 Browser 已停止且 R2 存在 `bundle.tar.gz`（通常由 Desktop Stop 同步产生）。

## 后果

- 模型与「一 id 一身份」一致；复制即新 id
- 撤销「同 id 多 platform slice」方案带来的全链路 `platform` query 要求
- 克隆仍不保证 Chromium 跨 OS 登录态

## 曾考虑的替代方案

- **同 id 多 platform slice** — 拒绝（与「每 id 唯一」冲突）
