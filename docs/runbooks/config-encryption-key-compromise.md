# CONFIG_ENCRYPTION_KEY 被恶意篡改 — 事件响应方案

> **适用**：两者。§2–§4 以 Cloudflare（Worker secret + D1 + R2）为例；自建服务端的对应操作见 [§5 自建服务端](#5-自建服务端)。

本文描述 **`CONFIG_ENCRYPTION_KEY` 被非授权方修改**（或怀疑已泄露）时的检测、遏制、恢复与加固步骤。

适用对象：运维、平台管理员。  
与 **[secrets.md](../secrets.md)**（密钥说明）、**[security.md](../security.md)**（安全基线）配合使用。

> **与误操作轮换的区别**  
> 误改密钥通常只需改回原值，或按计划内轮换重新保存凭证（见 [secrets.md §轮换 CONFIG_ENCRYPTION_KEY](../secrets.md#轮换-config_encryption_key)）。  
> **恶意篡改必须按「已入侵」处理**：在恢复服务的同时，假定攻击者可能已解密库里的存储凭证与代理凭据，并同步轮换对象存储凭据、代理节点凭据与服务端其它密钥。

---

## 1. 影响范围

### 1.1 `CONFIG_ENCRYPTION_KEY` 保护什么？

| D1 字段 | 表 | 泄露后可做什么 |
|---------|-----|----------------|
| R2 Access Key / Secret | `storage_targets` | 直接读写 R2 bucket（浏览器 profile、同步包、metadata 等） |
| 代理密码 | `browsers.proxy_password_enc` | 使用对应 browser 的代理认证（Per ADR-007） |
| 代理档案配置 | `proxy_profiles.config_json_enc` | 节点 UUID / Reality key / 口令，可直接使用该代理节点（ADR-021） |

加密实现：`apps/api/src/lib/secret-crypto.ts`（AES-GCM，`enc:v1:` 前缀）。

### 1.2 不受该密钥保护、但可能连带受影响的数据

| 数据 | 存储 | 说明 |
|------|------|------|
| 浏览器同步对象 | R2 | **不会被密钥变更删除**；但若 R2 Token 已泄露，攻击者可直接访问对象 |
| 用户密码 | D1 `users.password_hash` | 由 bcrypt 保护，与 `CONFIG_ENCRYPTION_KEY` 无关 |
| 登录 JWT | 客户端本地 | 由 `JWT_SECRET` 签名；篡改加密密钥本身不废 JWT，但入侵者若可改 Wrangler secret，通常也应轮换 `JWT_SECRET` |
| Browser 元数据、分组、标签 | D1 明文 JSON | 可读/可改（需有效 Admin JWT 或 D1 直读） |

### 1.3 典型攻击路径

```text
攻击者获得 Cloudflare 账号 / Wrangler 权限
    → 修改 Worker secret CONFIG_ENCRYPTION_KEY
    → presign / sync 失败（服务中断）
    和/或
    → 导出 D1 + 用旧密钥解密 R2 凭证
    → 直连 R2 读写浏览器数据
```

仅改密钥、**未**导出 D1：主要是 **拒绝服务**（无法解密已有密文）。  
改密钥 **且** 曾持有旧密钥 + D1：**凭据泄露** 风险最高，必须撤销 R2 Token。

---

## 2. 检测与确认

### 2.1 症状

- Desktop / CLI **同步失败**，presign 接口 5xx 或解密错误
- Admin → Setup：「客户端上传通道」（`storage_upload`）**FAIL**
- Admin → Setup（`/api/setup/status`）中 `encryption_key` 可能仍为通过（新密钥非占位符），但 `storage_upload` **FAIL**；公开 `/health` 只显示 `degraded`，不给明细
- Cloudflare 控制台 → Worker → Settings → Variables and Secrets 中 **`CONFIG_ENCRYPTION_KEY` 更新时间异常**
- 团队无人执行的 `wrangler secret put CONFIG_ENCRYPTION_KEY`

### 2.2 快速确认

```bash
# 1. 健康检查（无需 JWT）：只有总体状态，degraded 说明有检查项未通过
curl -s "https://<your-worker>.workers.dev/health" | jq '.status'

# 2. 用 Admin JWT 查看 Setup 明细
curl -s "https://<your-worker>.workers.dev/api/setup/status" \
  -H "Authorization: Bearer <admin-jwt>" | jq '.checks[] | select(.id | test("encryption_key|storage_upload"))'

# 3. 本地对比：当前 Wrangler secret 是否与密码管理器记录一致
cd apps/api
pnpm exec wrangler secret list
```

**判定为安全事件**（启用本 runbook 全文）若满足任一：

- 确认 secret 被非授权修改，且**无法**用已知合法旧值恢复
- 怀疑 D1 备份或数据库只读副本已外泄
- 同一时段出现异常的 R2 访问、Admin 登录、或 Cloudflare 账号变更

---

## 3. 响应流程

```mermaid
flowchart TD
  A[发现异常] --> B{能否用合法旧密钥恢复?}
  B -->|是且仅 DoS 怀疑| C[临时改回旧密钥恢复服务]
  C --> D[仍按 Phase 1 遏制并计划轮换]
  B -->|否或已确认泄露| E[Phase 1 遏制]
  E --> F[Phase 2 轮换密钥与 R2 Token]
  F --> G[Phase 3 重新录入 D1 密文]
  G --> H[Phase 4 验证与事后]
```

### Phase 1 — 遏制（优先执行，可与服务恢复并行）

| 步骤 | 操作 | 目的 |
|------|------|------|
| 1.1 | **限制 Cloudflare 账号访问**：撤销可疑 API Token、轮换 CF 账户密码、启用 2FA | 阻止持续改 secret / 读 D1 |
| 1.2 | **轮换 `JWT_SECRET`** | 使所有现有 Admin / CLI / Desktop JWT 失效 |
| 1.3 | **在 Cloudflare R2 控制台撤销** mb-browser 使用的全部 R2 API Token | 即使 D1 密文被解密，旧 Token 立即失效 |
| 1.4 | **审查 D1 `users` 表**：未知账户、异常 `role`、近期 `updated_at` | 排除 Admin 账户被植入 |
| 1.5 | **强制所有客户端重新登录**（JWT 轮换后自然失效；通知用户 `mb-browser login`） | 切断被盗会话 |
| 1.6 | （可选）Cloudflare **暂停 Worker** 或 WAF 限制 Admin 源 IP | 调查期间降低暴露面 |

**注意**：不要只轮换 `CONFIG_ENCRYPTION_KEY` 而不撤销 R2 Token。旧密文 + 旧加密密钥仍可解密出 **有效 R2 凭证**，直至 Token 在 Cloudflare 侧被撤销。

### Phase 2 — 生成新密钥与 R2 凭据

```bash
# 新 CONFIG_ENCRYPTION_KEY（写入密码管理器后再上传）
openssl rand -base64 32

cd apps/api

# 建议两个 secret 一并轮换
pnpm exec wrangler secret put JWT_SECRET
pnpm exec wrangler secret put CONFIG_ENCRYPTION_KEY

# 或使用项目脚本（已存在的 secret 默认跳过，必须显式 --rotate；覆盖 CONFIG_ENCRYPTION_KEY 需交互确认或 --yes）
# pnpm cf:put-secrets --rotate JWT_SECRET --rotate CONFIG_ENCRYPTION_KEY   # 交互输入新 CONFIG_ENCRYPTION_KEY
```

在 **Cloudflare 控制台** 为同一 R2 bucket **新建** API Token（最小权限：目标 bucket 的 Object Read & Write）。  
**不要**复用可能已泄露的旧 Token Secret。

重新部署 Worker（若 CI/CD 未自动部署）：

```bash
pnpm deploy:api
```

### Phase 3 — 恢复 D1 中的加密字段

D1 内 **`enc:v1:` 密文无法用新密钥解密**，且无自动重加密工具。必须 **重新提交明文**：

| 项目 | 操作位置 | 说明 |
|------|----------|------|
| R2 凭证 | Admin → **对象存储** | 对每个 `storage_targets` 记录重新保存 Access Key ID 与 Secret（使用 Phase 2 新建的 Token） |
| 代理密码 | Admin / Desktop → Browser 配置 | 逐个重新填写 `proxy password` 并保存 |
| 代理档案 | Admin → 代理档案 | 更新会先解密旧配置，换密钥后必然失败：**删除旧档案 → 新建（建议同时在节点侧换新凭据）→ 重新绑定 Browser**，见 [data-recovery-drill §4.2](./data-recovery-drill.md) |
| 默认存储目标 | 确认 `is_default = 1` 且 `status = active` | 与 [deployment.md](../deployment.md) 一致 |

**R2 上的浏览器对象无需重新上传**；凭证正确后 sync / presign 应能访问 **原有对象**（bucket 未删的前提下）。

### Phase 4 — 验证

```bash
curl -s "https://<your-worker>.workers.dev/health" | jq '.status'

curl -s "https://<your-worker>.workers.dev/api/setup/status" \
  -H "Authorization: Bearer <new-admin-jwt>" | jq
```

| 检查项 | 期望 |
|--------|------|
| `encryption_key` | `ok: true`，且非 `change-me` 占位符 |
| `storage_upload` | `ok: true` |
| `ready` | `true` |
| Desktop / CLI sync | 上传 + 下载 smoke test 通过 |
| 含代理密码的 browser | 启动与 geo 解析正常 |

### Phase 5 — 事后与加固

| 项目 | 建议 |
|------|------|
| Cloudflare Audit Log | 查 `secret` 变更、Worker 部署、R2 Token 创建/删除 |
| D1 导出对比 | `storage_targets.updated_at`、browser 配置审计表 |
| Browser 配置审计 | Admin：`GET /api/browsers/:id/config-audit`（`browser_config_audit` 表，见 ADR-007） |
| 密码管理器 | 记录新 `JWT_SECRET`、`CONFIG_ENCRYPTION_KEY` 及轮换时间 |
| 根因 | Wrangler Token 泄露、共享 Admin 账户、CI secret 暴露等 |
| 长期 | 限制 Wrangler 权限、Admin 独立账户、MFA、IP  allowlist、定期演练 |

---

## 4. 分支场景

### 4.1 仍持有合法旧 `CONFIG_ENCRYPTION_KEY`

1. **临时** `wrangler secret put CONFIG_ENCRYPTION_KEY` 改回旧值 → 服务立即恢复。  
2. **仍执行 Phase 1**（撤销 R2 Token、轮换 JWT），若怀疑 D1 已外泄。  
3. 计划维护窗口内按 Phase 2–4 换为新密钥并重新保存凭证。

### 4.2 旧密钥与 R2 Token 均已丢失

- D1 密文 **不可恢复**。  
- 在 Cloudflare **新建** R2 API Token → Admin 重新录入。  
- R2 bucket 内数据仍在则 **无需** 重传；若 bucket 被删则需从客户端本地或其它备份恢复（超出本 runbook 范围）。

### 4.3 仅本地 `wrangler.jsonc` 被改（开发环境）

- 改回团队约定的 dev 值，或统一本地 vars。  
- 若 D1 中凭证是用 **另一 dev 密钥** 加密的，要么改回该密钥，要么在 Admin 重新保存 R2 凭证。  
- **勿**将含真实生产密钥的 `wrangler.jsonc` 提交 Git。

### 4.4 攻击者同时篡改 D1 中的 R2 配置（非仅 secret）

检查 `storage_targets` 是否被改为 **攻击者控制的 bucket / 凭证**：

```sql
-- 在 D1 控制台或 wrangler d1 execute 中审查
SELECT id, name, endpoint, bucket, prefix, upload_mode, is_default, status, updated_at
FROM storage_targets;
```

若 `bucket`、`endpoint` 或 `upload_mode` 异常：在 Admin 修正为 **正确平台 bucket**，并使用 **新签发的 R2 Token** 保存。

---

## 5. 自建服务端

自建（`apps/server`）没有 Wrangler secret：`CONFIG_ENCRYPTION_KEY` 是服务端进程的环境变量（Docker Compose 在 `deploy/.env`），密文在 SQLite / PostgreSQL 里。处理原则与上文相同，操作换成下面这些。

**典型攻击路径**：攻击者拿到宿主机、Docker 守护进程或 `deploy/.env` 的读写权限 → 读出 / 改写密钥，和/或复制数据库文件（或备份 `backups/sqlite/`）离线解密。

**检测**：服务端无法解密时，启动含代理口令 / 代理档案的 Browser 失败（`launch-secrets` / `proxy-profile` 接口 500）；`deploy/.env` 或 systemd 环境文件的修改时间、宿主机登录记录异常。

**遏制**：

1. 收回宿主机与 Docker 访问权限（SSH key、sudo、`docker` 组），检查 `deploy/.env` 的权限是否为 0600。
2. 轮换 `JWT_SECRET`，使所有会话失效。
3. 在代理节点侧更换所有代理档案与代理口令用到的凭据（UUID / 口令 / Reality key）。
4. 若存储目标填过外部 S3 兼容凭证，在提供方撤销并新建；默认的本机目录存储没有凭证需要撤销。
5. 审查 `users` 表（未知账户、异常 `role`）。

**轮换与恢复**：

```bash
openssl rand -base64 32   # 新 CONFIG_ENCRYPTION_KEY，先存入密码管理器
openssl rand -base64 32   # 新 JWT_SECRET
# 编辑 deploy/.env，替换两项
docker compose -f deploy/compose.yaml up -d   # 重建容器使新环境生效（直接运行则重启服务）
```

然后在 Admin 重新录入密文（与 §3 Phase 3 相同）：

| 项目 | 操作 |
|------|------|
| 存储目标凭证（如填过） | Admin → 对象存储，重新保存 Access Key ID / Secret |
| 代理密码 | Admin / Desktop → Browser 配置，重新填写并保存 |
| 代理档案 | 删除旧档案 → 用新节点凭据新建 → 重新绑定 Browser |

本机目录存储中的 Browser 数据不受该密钥加密，无需重新上传。

**验证**：Admin → Setup（`/api/setup/status`）中 `encryption_key` 与 `jwt_secret` 为 OK；含代理的 Browser 能启动；Desktop 同步上传 + 下载 smoke test 通过。

**备份**：轮换前的 SQLite 快照（`backups/sqlite/`）里的密文只能用旧密钥解开。用旧快照恢复（`node main.js restore …`）后需要重新录入上述密文。备份所在的数据目录与 `deploy/.env` 不要放在同一个易被一起拿走的位置。

---

## 6. 当前产品限制（无自动恢复）

| 能力 | 状态 |
|------|------|
| 双密钥解密（旧 + 新） | ❌ 未实现 |
| 批量 re-encrypt CLI | ❌ 未实现 |
| `storage_targets` 变更审计 | ❌ 未实现（仅 browser config 有 `browser_config_audit`） |
| Wrangler secret 版本历史 | ⚠️ 依赖 Cloudflare 控制台 / 外部密码管理器 |

因此 **恶意篡改后的恢复 = 人工轮换 + 重新录入明文**，无法从 D1 密文 alone 还原。

---

## 7. 检查清单

**遏制**

- [ ] Cloudflare 账户 MFA / 可疑 Token 已处理
- [ ] 所有 mb-browser R2 API Token 已撤销并重建
- [ ] `JWT_SECRET` 已轮换，用户已通知重新登录
- [ ] `users` 表已审查

**恢复**

- [ ] 新 `CONFIG_ENCRYPTION_KEY` 已写入 Wrangler 与密码管理器
- [ ] Admin → 对象存储 已重新保存 **全部** R2 凭证
- [ ] 含代理密码的 browser 已重新保存密码
- [ ] 代理档案已删除重建并重新绑定，节点侧凭据已更换
- [ ] `/health` 与 `/api/setup/status` 通过
- [ ] Desktop / CLI sync smoke test 通过

**事后**

- [ ] Audit Log / 根因记录
- [ ] 更新 incident 时间线与受影响 browser 列表
- [ ] 评估是否需要 ADR / 自动 re-encrypt 工具

---

## 8. 相关文档

| 文档 | 内容 |
|------|------|
| [secrets.md](../secrets.md) | 密钥职责、设置、计划内轮换 |
| [security.md](../security.md) | API 鉴权与日志 |
| [deployment.md](../deployment.md) | Cloudflare 部署 |
| [self-host.md](../self-host.md) | 自建环境变量、备份与恢复 |
| [adr/004-master-cf-direct-r2.md](../adr/004-master-cf-direct-r2.md) | R2 直连与加密存储决策 |
| [adr/007-browser-config.md](../adr/007-browser-config.md) | 代理密码共用 `CONFIG_ENCRYPTION_KEY` |
