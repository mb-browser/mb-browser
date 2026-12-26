# ADR-019：日志与可诊断性（LogRecord v2 + traceId）

- **状态**：已接受（已实施）
- **修订**：增补运营化边界（诊断包需用户显式同意；外部聚合仅文档）
- **被修订**：无

## 背景

仓库已有三层日志基础：

- `@mb-browser/shared` 的 `createLogger`（级别、child context、多 sink）
- API `warn/error` → D1 `app_logs` + Admin 查询 + 按月 R2 归档
- Desktop main `console.*` → 按日文件 + support pack + 崩溃上报

但按“用户报障后只看日志能否还原现场”的标准，仍有结构性缺口：

- API 路由几乎没有请求级日志；Hono 默认 `onError` 只 `console.error`，不进 D1/Admin。
- 没有跨进程关联 id；Desktop 的一次操作无法对应到 Worker 的一次请求。
- Desktop renderer 没有全局错误捕获；IPC 失败被 `wrapIpc` 转成 `{ ok: false }` 后不写日志。
- `packages/core` 仍以 `console.*` 为主，`LOG_LEVEL` 管不到；debug 级实际为空。
- 启动早期日志、退出前日志、日志轮转与脱敏缺少统一约束。

## 决策

1. **统一日志模型 `LogRecord v2`**
   - 在现有 `ts/level/name/msg/ctx` 上增加 `event`、`traceId`、`err`、`durationMs`。
   - `event` 使用稳定命名（如 `browser.launch.fail`），作为筛选、告警、文档的主键；`msg` 保留人类可读描述。
   - 保持向后兼容：旧日志/旧归档缺少新字段仍可解析。

2. **单一关联 id：`traceId`**
   - Desktop 在 IPC 边界生成；core 通过 AsyncLocalStorage 透传；API client 写入 `X-Request-Id`。
   - API 中间件复用合法入站 `X-Request-Id`，否则生成；响应头与错误体均返回。
   - HTTP 请求、同步周期、CLI 命令各自有且只有一个 `traceId`。
   - 不使用 `requestId` 作为日志关联字段，避免与接管请求的 `requestId` 混淆。

3. **边界必记（log once）**
   - API：请求上下文 middleware + `app.onError` + access log。
   - Desktop main：所有 IPC handler 经统一 `wrapIpc(channel, fn)`，失败必记。
   - Desktop renderer：Vue `errorHandler` + `window error/unhandledrejection` + bootstrap catch，经窄 IPC 写入 main 文件日志。
   - Desktop 启动：文件日志在 `whenReady` 第一行安装；初始化链有 `.catch`。
   - core：统一 `coreLogger`，禁止在库代码直接 `console.*`（CLI 用户输出除外）。

4. **存储分层**
   - API：`warn/error` 默认写 D1；`info` 可按 `log_persist_levels` 配置；`debug` 不落库。
   - `app_logs` 追加 `event`、`trace_id`、`user_id`、`instance_id`、`route`、`status`、`duration_ms` 列与索引（migration `0009`）。
   - Desktop：按日文件，增加大小轮转、保留期、退出 flush；support pack 保持人工导出。
   - 保留现有 45 天热库 / 12 个月 R2 / 7 天桌面文件策略；桌面保留期可调整。

5. **默认安全**
   - 禁止记录请求/响应体、Cookie、storageState、profile 内容、Authorization、密码、刷新令牌。
   - 统一 redaction（key + value + home dir），错误栈截断；失败登录只记用户名 hash 或截断值。
   - 日志 IPC 限流，防止 renderer 刷爆磁盘。

6. **范围边界（修订）**
   - 仍不做：分布式 tracing / APM / span 模型、实时 tail UI、Desktop 日志**全量**自动上云、替换 `sync_log` / `browser_*_audit` 等业务审计表。
   - 新增：错误率告警、同步会话时长 p50/p95、Admin trace 时间线；崩溃诊断包仅在用户显式开启后上传（R2 30 天，可随时关闭）。
   - 外部聚合（Logpush / Axiom / Datadog）只提供 runbook 与可选 Tail Worker 示例；仓库不内置第三方配置或密钥。

## 后果

### 正面

- 任一用户可见失败都能落到至少一个边界日志，并带 `traceId`。
- Desktop 与 API 可用同一个 id 关联；Admin 与 support pack 可互相印证。
- 日志模型可演进，旧归档与旧文件仍可读。
- 失败处理有统一规则，减少“catch 后静默”的回归。

### 负面

- API 每个请求多一次 middleware 与少量字符串拼接；D1 写入仍需控制级别与条数。
- Desktop renderer 增加 IPC 日志通道，需要限流与参数白名单。
- 日志量上升，需要轮转、保留期与成本观察。
- 迁移期存在新旧日志格式并存，Admin/解析器需兼容。

## 曾考虑的替代方案

| 方案 | 不采用原因 |
|------|------------|
| 维持现状，只补几处 `console.error` | 无法解决跨进程关联与 renderer/IPC 盲区 |
| 引入 pino / winston | Workers 兼容与包体积成本高；现有轻量 logger 足够 |
| 只加 `requestId`，不做 traceId | 只能覆盖 API，Desktop/core 仍无法串联 |
| Desktop 日志全量自动上云 | 隐私、带宽、D1 成本与合规成本高；support pack 已够用 |
| 直接上 OpenTelemetry | 对小规模部署过重，且 Worker/Electron 接入复杂 |

## 参考

- [日志与排障 runbook](../runbooks/logging.md)
- [外部日志聚合 runbook](../runbooks/log-aggregation.md)
- [安全：日志](../security.md#日志)
