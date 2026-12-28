# D1 + R2 业务恢复验证 runbook

> **适用**：Cloudflare（D1 + R2，本地隔离演练）。自建 SQLite 的恢复是整库快照：先停服务，`node main.js restore --list` / `restore latest`，Browser 数据靠整卷备份（`MB_DATA_DIR`），见 [self-host.md §6 数据与备份](../self-host.md#6-数据与备份) 与 [data-recovery-drill §0](./data-recovery-drill.md#0-自建服务端的备份与恢复)。

- **关联**：[data-recovery-drill](./data-recovery-drill.md) · [security](../security.md)
- **范围**：隔离本地 D1/R2；不连接生产、不使用真实 Cloudflare 凭证、不覆盖现有库

## 1. 验证什么

| 环节 | 通过标准 |
|------|------|
| 源 D1 备份 | 白名单表全部导出，`manifest.ok:true` |
| 目标 D1 恢复 | 行数 0 mismatch、0 外键悬空 |
| R2 业务对象复制 | source/target 库存对账 0 missing/extra/size/etag 不一致 |
| 恢复后的 Browser 启动 | 成功；bundle/session 恢复；扩展从 R2 物化；代理档案从 D1 恢复并连接；portable storage-state 从 R2 注入 |
| Stop 回收（`--stop`） | 恢复后的 Browser Stop → Start 按钮恢复 |
| 出口/geo | 与 `--expect-*` 参数一致 |

对象范围：

```text
browsers/<id>/manifest.json
browsers/<id>/storage-state.json
browsers/<id>/bundle.tar.gz
browsers/<id>/snapshots/<snapshotId>.tar.gz
extensions/<sha256>.zip
```

## 2. 前置条件

- 仓库依赖已安装，`packages/core`/`packages/shared` 已构建。
- 8787 端口空闲；脚本源/目标 API **先后复用 8787**，因为 Desktop 的 API 地址是构建期默认值。
- 有可用的本地 VLESS 测试节点 fixture（含 `link`，不进仓库）。
- Windows/Linux 有可运行 Electron/CloakBrowser 的桌面会话；Linux 需要 `DISPLAY`/`XAUTHORITY`。
- `apps/api/.dev.vars` 不需要参与；脚本会生成临时 JWT/加密 key。

## 3. 一键执行

```bash
pnpm d1:r2:drill \
  --node-json /abs/path/node.json \
  --expect-country <CC> \
  --expect-timezone <IANA 时区> \
  --expect-locale <locale>
```

直接 node：

```bash
node scripts/d1-r2-restore-drill.mjs \
  --node-json /abs/path/node.json \
  --expect-country US --expect-timezone America/Los_Angeles --expect-locale en-US
```

可选参数：

```text
--source-port 8787   源 API 端口（默认 8787）
--target-port 8787   目标 API 端口（默认同 source；两者先后启动）
--stop               要求恢复后的 Browser 执行 Stop 并等待回收（Windows 本地默认关闭，见 §6）
--keep-persist       成功后保留源/目标 persist 目录（默认删除）
--run-dir <dir>      指定证据目录
```

## 4. 脚本步骤

1. 源 D1 迁移（独立 `--persist-to`）。
2. 启动源 API，造数据：
   - 测试用户（随机密码）；
   - 2 个 Browser；
   - 1 个代理档案并绑定主 Browser；
   - 2 份 storage-state；
   - 1 个真实 bundle（CloakBrowser 最小 profile，带非空白 tab；上传自动生成 snapshot）+ 1 个手动 snapshot；
   - 1 个 MV3 probe 扩展（`<all_urls>` + cookies）。
3. `POST /api/admin/ops/d1-backup`，下载 manifest + 白名单内各表的 JSON。
4. 停源 API；导出 R2 业务对象库存。
5. 目标 D1 迁移 + 恢复（复用 `scripts/data-drill.mjs restore`）。
6. 复制 R2 业务对象到目标 persist，并做 source/target 库存对账。
7. 启动目标 API；用恢复后的 Browser 跑 `d1-r2-restore-verify.spec.ts`：
   - 登录恢复用户；
   - 找到恢复的 Browser；
   - 扩展风险标签可见；
   - Start 成功；
   - 扩展 marker + `ipinfo` 出口/geo 校验。
8. 写 `report.json`，停止 API。

## 5. 证据

`test-results/d1-r2-restore/<runId>/`（gitignored）：

```text
report.json            总结果
d1-restore-report.json 行数/外键
r2-source-inventory.json
r2-verify.json
api-source.log
api-target.log
```

脚本结束时应删除 `drill.env`、源测试密码文件和 D1 备份 JSON，避免测试密钥/密码哈希留在证据目录。

## 6. 已知限制

1. **Stop 平台差异**：Windows 本地空 R2 的 Stop 同步在 workerd 上可能长时间阻塞，默认跳过；Stop 回收另有完整路径 E2E 覆盖，staging 仍应复跑。
2. **同账号/同 bucket 名**：本地用两个 persist 目录模拟新 bucket；未验证跨账号、跨区域或真实 R2 S3 API。
3. **Desktop 地址是构建期注入**：本地复用 8787；staging 必须显式 `VITE_API_BASE_URL` 并断言产物，不能依赖默认值。
4. **测试数据非生产规模**：少量 Browser 与 R2 对象；不是容量/成本测试。

## 7. 扩展到 staging

1. 新建 staging D1 + staging R2 bucket。
2. 用真实 S3/R2 API 或 `rclone` 替代本地 Miniflare 复制。
3. 加入 bundle + snapshot（从真实 Browser 生成）。
4. 在 Windows/macOS/Linux 至少各跑一次；记录 RTO。
5. 验证 Stop 回收后再次执行；确认 target 可删除、源不受影响。

## 8. 清理

```bash
# 正常成功会自动删除 persist；失败时保留在现场
rm -rf test-results/d1-r2-restore/<runId>/source-persist
rm -rf test-results/d1-r2-restore/<runId>/target-persist
```

确认无残留：

```bash
taskkill /FI "IMAGENAME eq workerd.exe"   # Windows 查看
pgrep -fl "wrangler|workerd|mihomo"        # Linux/macOS
```