# 版本升级说明

每个版本只写运维需要做的事和对外接口变化；功能变化见 [CHANGELOG](../CHANGELOG.md)。

## 0.2.x → 0.3.0

### 先读这几条

- **Desktop 与服务端必须一起升级，不兼容 0.2.x。** 服务端升级后，0.2.x Desktop 登录和调用都会收到 426，界面显示服务端给出的提示：「This MB Browser server requires a newer client. Please upgrade MB Browser Desktop to 0.3.0 or later.」；反过来 0.3.0 Desktop 也连不上 0.2.x 服务端。没有过渡期，请提前通知用户并安排维护窗口。
- **迁移 0027 之后不能把 Worker 回滚到 0.2.x**（表 `cloudflare_accounts` 改名为 `storage_targets`）。出问题只能向前修复，或按 [data-recovery-drill.md](./runbooks/data-recovery-drill.md) 用升级前的备份恢复。
- Admin 不再部署在 Cloudflare Pages，改由 Worker 托管在 `https://<your-worker>.workers.dev/admin/`。
- 自建（`apps/server`）是 0.3.0 新增的形态，没有旧版本需要升级；从 Cloudflare 迁到自建暂无官方迁移工具。

### Cloudflare 切换步骤

在发布提交上 CI 全绿之后执行。命令都在仓库根目录运行，`CLOUDFLARE_ACCOUNT_ID` 已在环境变量里。

1. **升级前备份**：Admin → Setup →「立即备份」（或 `POST /api/admin/ops/d1-backup`），确认 manifest `ok: true`，记下前缀。
2. **更新代码与本地配置**：
   ```bash
   git pull && pnpm install
   ```
   `pnpm install` 会把本地 `apps/api/wrangler.jsonc` 的 `main` 改成 `src/worker.ts` 并补上 `assets`（Admin 静态资源）。然后手工把 `vars.ADMIN_ORIGIN` 改成 **Worker 自己的地址**（如 `https://<your-worker>.workers.dev`；用自定义域名时填该域名）。
   > 不改的话，Admin 的 GitHub 登录会跳回旧的 Pages 地址；删除 Pages 项目后那个名字可能被别人注册，从而截走管理员的登录码。
3. **检查**：`pnpm deploy:check`。
4. **应用迁移**：`pnpm migrate:remote`（应用 `0027_storage_targets.sql`）。从这一步起 0.2.x Worker 无法再正常工作，接着马上做下一步。
5. **部署**：`pnpm deploy:api`（会先构建 Admin，随 Worker 一起发布）。轮询 `/health` 直到 200。
6. **核对 Admin**：打开 `<worker>/admin/` → Setup 各项通过；**对象存储** 页能看到迁移过来的存储目标（原 Cloudflare 账号）且默认目标不变。
7. **发布 Desktop**：推送 tag `0.3.0` 触发 `release.yml`，三个平台都成功后自动转为正式发布（macOS runner 偶尔分不到机器，失败时 `gh run rerun <id> --failed`）。0.2.2 Desktop 会在 6 小时内提示新版本，用户也可以从 Release 页面下载。
8. **GitHub OAuth App**（启用了 GitHub 登录时）：回调地址一直是 API 自己的 `https://<your-worker>.workers.dev/api/auth/oauth/github/callback`，**通常不用改**；把 Homepage URL 改成新的 Admin 地址。只有对外地址变了（如换成自定义域名）才同时改回调地址和 `ADMIN_ORIGIN`。
9. **清理**：
   - 删除不再使用的 secret：`pnpm --filter @mb-browser/api exec wrangler secret delete PROXY_SHARED_SECRET`。
   - 确认新 Admin 可用、`ADMIN_ORIGIN` 已不指向 Pages 之后，在 Cloudflare 控制台删除旧的 Pages 项目。
   - 删除本地遗留的 `apps/admin/wrangler.toml`（旧 Pages 配置，已被 git 忽略）。
10. **冒烟**：0.3.0 Desktop 登录 → 启动 Browser → 同步 → 停止；0.2.x Desktop 登录应看到升级提示。升级后再触发一次备份，确认新 manifest 正常。

### 对外接口变化

调用 API 的脚本、监控需要同步修改：

| 项 | 0.2.x | 0.3.0 |
|----|-------|-------|
| 客户端请求头 | 无 | client audience（Desktop / CLI / 脚本登录时 `audience: 'client'`）必须带 `X-MB-Protocol: 2`，否则 426 `client_upgrade_required`；admin audience 不需要（[api.md](./api.md#客户端协议版本)） |
| `/health` 检查项 | `d1`、`r2_binding` | `database`、`storage` |
| Setup 检查项 | `proxy_secret`、`cf_default`、`r2_direct`、`d1_backup` | `storage_default`、`storage_upload`、`db_backup` |
| 存储配置接口 | `/api/admin/cloudflare-accounts` | `/api/admin/storage-targets` |
| 上传凭证 `mode` | `presigned` / `worker_proxy` | `direct` / `proxy` |
| 客户端配置 | `defaultAccount` | `storage` |
| 表 / 列 | `cloudflare_accounts`、`browsers.r2_prefix`、`d1_backup_last_*` | `storage_targets`、`browsers.storage_prefix`、`db_backup_last_*` |
| Secret | `PROXY_SHARED_SECRET` | 删除 |
