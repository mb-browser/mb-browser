# ADR-004：主 Cloudflare 配置 + 客户端直连 R2 上传

> **部分被 [ADR-008](./008-browser-metadata-single-r2.md) 取代：** per-browser CF 路由与 Bind CF 已移除。  
> **列删除：** [ADR-012](./012-d1-schema-squash.md) 移除 `browsers.cloudflare_account_id`。

- **状态**：已接受
- **被修订**：[ADR-025](./025-self-host-first-deployment.md) §4–§5（存储不再限定 R2：改为对象存储端口，内置 `local`（本机目录）/ R2 适配器，S3 兼容存储只能按端口自行接入、不内置；`cloudflare_accounts` 改名为 `storage_targets`）

## 背景

指纹浏览器客户端需从 API 获取 Cloudflare 桶元数据与上传凭证，而非硬编码本地设置。上传应直连 R2；Worker 仅管理元数据、锁与审计。

## 决策

1. 在 D1（`cloudflare_accounts`）存储**主 Cloudflare 账号**：account ID、bucket、endpoint、prefix、R2 API 凭证（仅服务端）。
2. **Admin**（JWT）通过 `/api/admin/cloudflare-accounts` CRUD。
3. **客户端**（登录后 JWT；计划中的按用户 API 令牌）：
   - `GET /api/client/config` — 非敏感 CF 元数据
   - `POST /api/browsers/:id/upload-credentials` — 预签名 PUT URL（或本地开发 `worker_proxy` 回退）
   - `POST /api/browsers/:id/download-credentials` — 预签名 GET URL
   - `POST /api/browsers/:id/sync-complete` — 直连上传后的 manifest + 审计
4. **Core `SyncClient`** 经预签名 URL 上传；`use_worker_proxy` 开发账号仍保留 Worker 代理路由。
5. **Electron** 可包装 `@mb-browser/wrangler-kit` 供运维检查；不在热同步路径上。

## 后果

- **正面**：集中 CF 配置；大文件不经 Worker；可扩展多账号（ADR-008 后改为单一默认账号）。
- **负面**：D1 中 R2 API 密钥须保护（仅 admin、经 `CONFIG_ENCRYPTION_KEY` AES-GCM）。

## 曾考虑的替代方案

- **仅 Worker 代理上传**：拒绝 — 不符合客户端直连要求。
- **客户端长期 R2 密钥**：拒绝 — 仅使用短期预签名 URL。
