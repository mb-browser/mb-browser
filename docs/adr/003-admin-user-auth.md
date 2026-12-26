# ADR-003：Admin 用户鉴权（pure-admin-thin + Worker JWT）

- **状态**：已接受（机器 `API_TOKEN` 路径已由 [ADR-005](./005-jwt-only-auth.md) 废止）

> **说明：** 下文描述的机器客户端 `API_TOKEN` 双鉴权已在 ADR-005 中**移除**。CLI、Desktop 与脚本现与 Admin 使用相同 JWT 登录流程（`audience: client`）。

## 背景

精简版 `apps/admin` 使用静态 `VITE_API_TOKEN`，无登录 UI。运维期望 pure-admin-thin 登录（用户名/密码）与基于角色的会话。

机器客户端（CLI、desktop）曾需在无用户账号的情况下使用 `API_TOKEN`。

## 决策

1. 用 **[pure-admin-thin](https://github.com/pure-admin/pure-admin-thin) 克隆**替换 `apps/admin`（登录、布局、权限体验）。
2. 增加 **Worker 用户鉴权**（D1 用户表 + JWT 登录）：
   - D1 `users` + `refresh_tokens` 表
   - `POST /api/auth/login`、`POST /api/auth/refresh-token`、`GET /api/auth/me`、`POST /api/auth/logout`
   - JWT access token（短 TTL）+ refresh token（长 TTL，哈希存 D1）
   - 密码：Web Crypto PBKDF2-SHA256（DB 无明文密码）
3. 受保护 `/api/*` 路由上的**双鉴权中间件**（已由 ADR-005 移除机器令牌路径）：
   - `Authorization: Bearer <JWT>` — 登录后的 admin 用户
4. 鉴权路由（`/api/auth/login`、`/api/auth/refresh-token`）**公开**（无需先验令牌）。
5. Admin HTTP 客户端对登录使用 pure-admin 响应格式 `{ code, message, data }`；业务 API 使用 `getToken()` 中的 JWT。

## 后果

- **正面**：真实登录体验；单一 Worker 服务多种客户端。
- **负面**：需维护 pure-admin-thin 合并/同步；生产需 JWT 密钥（`wrangler secret put JWT_SECRET`）。

## 曾考虑的替代方案

- **仅令牌登录页**：拒绝 — 选择完整 pure-admin-thin。
- **独立鉴权 Worker**：拒绝 — v1 无需拆分。
