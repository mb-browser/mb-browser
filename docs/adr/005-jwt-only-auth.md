# ADR-005：移除全局 API_TOKEN；仅 JWT 客户端鉴权

- **状态**：已接受
- **修订**：[ADR-003](./003-admin-user-auth.md) 机器 `API_TOKEN` 路径
- **被修订**：[ADR-017](./017-per-device-sessions.md) 全局单会话部分

## 背景

运维与终端用户以用户名/密码登录（JWT）。共享全局 `API_TOKEN` 在每个 CLI/desktop 安装上复制了 admin 权限，并与按用户会话冲突。

## 决策

1. **移除** Worker 环境 `API_TOKEN` 及所有机器令牌鉴权路径。
2. **受保护 `/api/*`** 仅接受 `Authorization: Bearer <JWT>`（外加公开 login/refresh）。
3. **CLI / 脚本** 使用 `mb-browser login <username>` → 将 `accessToken` / `refreshToken` 存入 `~/.mb-browser/settings.json`。
4. **Desktop** 使用相同 JWT 会话（登录 UI 已跟进）。
5. **未来**：按用户 API 令牌（有范围、可吊销）作为独立功能 — 非全局共享密钥。

## 后果

- **正面**：单一鉴权模型；无共享超级令牌（全局单会话语义已由 [ADR-017](./017-per-device-sessions.md) 取代）。
- **负面**：无头自动化须登录或等待按用户 API 令牌。

## 生产密钥（必需）

- `JWT_SECRET`
- `CONFIG_ENCRYPTION_KEY`
