# Runbook — 日志与排障（ADR-019）

> **适用**：两者。服务端日志的位置因部署形态不同：自建为进程 stdout（JSON 行），Cloudflare 为 Workers 日志 / `wrangler tail`；数据库与对象存储里的日志两者相同。

> 目标：用户报障后，凭 `traceId`（或 support pack）在 **30 秒内**定位到进程、操作与原因。决策背景见 [ADR-019](../adr/019-logging-and-diagnostics.md)。

## 1. 日志在哪里

| 层 | 位置 | 内容 | 保留 |
|----|------|------|------|
| Desktop 本机文件 | `userData/logs/mb-browser-YYYY-MM-DD.log`（轮转 `-1`、`-2`…） | main + renderer 的结构化行：`iso [LEVEL] name event=… trace=… msg {ctx} err=…` | 14 天 / 200 MB，单文件 10 MB |
| Desktop support pack | 菜单「导出支持包」：`meta.json` + 最近 3 个日志文件 | 含 appVersion / Electron / 平台 / machineId / apiBaseUrl；**不含** profile、Cookie、token | 用户主动导出 |
| API 热库 | 数据库表 `app_logs`（自建 SQLite / PostgreSQL，Cloudflare D1；Admin → 日志页） | 默认 `warn/error`（含 `authz.denied`、`api.request.fail`）；`info` 可配置 | ~45 天 |
| API 冷库 | 对象存储 `backups/logs/{YYYY-MM}.jsonl.gz`（自建本机目录存储 / Cloudflare R2） | 按自然月归档，Admin 可下载 | 12 个月 |
| API 实时（自建） | 服务端进程 stdout / stderr：`docker compose -f deploy/compose.yaml logs -f server`；systemd 用 `journalctl -u <服务名> -f` | 全部 console 输出，每行一个 JSON `LogRecord`（`warn` / `error` 走 stderr）；`name: "server"` 的行是服务端自身的启动、关停与计划任务日志 | 取决于 Docker 日志驱动或 journald 配置 |
| API 实时（Cloudflare） | Cloudflare Workers 日志 / `pnpm --filter @mb-browser/api exec wrangler tail` | 全部 console 输出（JSON `LogRecord`） | 平台策略 |
| 外部聚合（可选） | 自建：用现有日志栈采集 stdout；Cloudflare：Tail Worker / Logpush → Axiom、Datadog | 超 45 天检索、跨服务看板与外部告警；接入见 [log-aggregation.md](./log-aggregation.md) | 外部策略 |
| 业务审计 | 数据库表 `sync_log`、`browser_access_audit`、`browser_config_audit`、`browser_metadata_audit`、`admin_messages` | 操作留痕（与 app_logs 互补） | 长期 |

## 2. traceId 排查流程

`traceId` 一次用户操作一个：Desktop IPC 生成 → core `X-Request-Id` → API 复用 → 响应头 / 错误体返回。

1. **拿到 traceId**：
   - API 响应头 `X-Request-Id`；500 错误体带 `traceId`；
   - Desktop 错误条文案尾部 `(trace xxxxxxxx)`；
   - Desktop 日志行 `trace=` 字段；support pack 同。
2. **Admin → 日志页**：按 `traceId` / `event` / 用户 / Browser 过滤；点「详情」看 `err`、`ctx`、`route/status/duration`。
3. **热库查不到**：超 45 天 → Archives 下载月归档；未落库的 `info` 行兜底查服务端实时日志：自建 `docker compose -f deploy/compose.yaml logs server | grep <traceId>`（或你的日志栈），Cloudflare 用 Workers 日志按同一 traceId 搜。
4. **Desktop 侧**（Git Bash 示例）：

```bash
# Windows
grep -n "trace=<traceId>" "$APPDATA/@mb-browser/desktop/logs/"mb-browser-*.log
# macOS
grep -n "trace=<traceId>" ~/Library/Application\ Support/@mb-browser/desktop/logs/mb-browser-*.log
# Linux
grep -n "trace=<traceId>" ~/.config/@mb-browser/desktop/logs/mb-browser-*.log
```

5. **同步/锁类**：交叉看 `sync_log`（Admin 操作日志页）与 Desktop 事件 `sync.*`、`browser.launch.fail`、`ipc.call.fail`。

## 3. 级别与持久化策略

- `error`：**始终落库**（错误率告警与事后排障依赖，不受配置影响）；`warn`：默认落库；`info`：默认只进 console/文件，不落库。
- 配置只决定 `warn` / `info` 是否额外落库；`debug` 始终不落库。
- **打开 info 持久化**（二选一，优先级 env > 库里的设置）：
  - 库里的设置 `app_settings.log_persist_levels`（60s 缓存生效）：

```bash
# Cloudflare
pnpm --filter @mb-browser/api exec wrangler d1 execute mb-browser-db --remote \
  --command "UPDATE app_settings SET value = 'info,warn,error' WHERE key = 'log_persist_levels'"
# 自建 SQLite（宿主机需装 sqlite3；PostgreSQL 用 psql 执行同一条 UPDATE）
sqlite3 <MB_DATA_DIR>/mb-browser.sqlite \
  "UPDATE app_settings SET value = 'info,warn,error' WHERE key = 'log_persist_levels'"
```

  - 环境变量 `LOG_PERSIST_LEVELS=info,warn,error`（排障临时，不落审计配置）：自建写进 `deploy/.env` / 进程环境后重启服务端（Compose 用 `up -d` 重建容器）；Cloudflare 设为 Worker 变量后重新部署。
- `debug`：`LOG_LEVEL=debug` 仅影响 core/Desktop/CLI 本地输出，**永不落库**（即使写入 `log_persist_levels` 也会被忽略）。
- 4xx：403 记 `authz.denied`（warn）；404 记 `api.request.not_found`（info）——同步对象探测大量 404，故意不落库。

## 4. 常见故障 → 第一现场

| 用户描述 | 先看 | 关键字 / event |
|----------|------|----------------|
| 点启动失败 / 转圈后报错 | Desktop 日志；Admin 日志按 trace | `ipc.call.fail`、`browser.launch.fail`、`sync.lock.*`、`lock_held/lock_lost` |
| 创建/克隆/删除/分享失败 | Admin 日志 trace 或 `browser.*` event | `browser.create`、`browser.clone`、`authz.denied` |
| 登录失败/被锁定 | Admin 日志 level=warn | `auth.login.fail`、`auth.login.locked`（只有 usernameHash） |
| 500 / 接口异常 | Admin 日志 `api.request.fail`；查不到则服务端实时日志（自建 stdout / Cloudflare 日志） | `trace=`、`err.stack` |
| 停止后数据没传上 / 冲突 | Desktop `sync.*` 事件 + `sync_log` | `sync.push.fail`、`sync.conflict`、`sync.storage_state.upload.fail` |
| 接管没反应 | Desktop `takeover.*` + API `takeover.*` event | `takeover.request/decision/force` |
| Desktop 启动即退 | support pack / 本地日志 | `desktop.init.fail`、`desktop.platform.unsupported` |
| 界面异常但操作"没报错" | Desktop 日志 origin=renderer | `renderer.error`、`ipc.call.fail` |

## 5. 隐私边界（红线）

- 不记录请求/响应体、`Authorization`、token、密码、Cookie、storageState、profile 内容；logger 层统一脱敏（key + `Bearer`/`token=` 模式 + 本机路径 → `~`）。
- 失败登录只记 `usernameHash`；support pack 明确不含 profile/cookies。
- 详见 [security.md §日志](../security.md)。

## 6. 保留与运维

- Desktop：10 MB 轮转 / 14 天 / 200 MB，超限自动清理；退出前 flush（最后几行不丢）。
- 数据库：每日任务（03:00 UTC；Cloudflare Cron，自建进程内调度）把已结束、尚未归档的自然月写入对象存储并给这些行打上 `archived_at`（迁移 `0019`），行仍留在热库；随后修剪「已归档且 `ts` 早于 45 天」的行。未归档的行（当月数据、归档失败的月份）不会被修剪。Admin「日志」页有「归档上月」手动按钮。（此前归档成功即整月删除，热库实际只留当月。）
- 对象存储：`backups/logs/` 仅保留 12 个自然月。
- 自建 stdout：服务端不自己轮转。Docker 默认 `json-file` 驱动不限大小，生产建议在 Docker daemon 或 compose 里配置 `max-size` / `max-file`，或改用 journald / 日志栈采集；systemd 由 journald 的保留策略决定。
- Desktop 诊断包：对象存储 `client-logs/` 仅保留 30 天；用户未开启「自动上传诊断」时不会上传，崩溃提示与设置页可随时关闭。
- 外部聚合：按 [log-aggregation.md](./log-aggregation.md) 配置，仓库内不保存任何第三方 token。
