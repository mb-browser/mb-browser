# Runbook — 外部日志聚合（Logpush / Tail Worker / Axiom / Datadog）

> **适用**：§1、§3–§5 是 Cloudflare 专用（Tail Worker / Logpush）。自建服务端见 [§1.1](#11-自建服务端)：日志就是进程 stdout 的 JSON 行，用你现有的日志栈采集即可。§2 数据形状、§6 查询告警、§7 验证、§8 红线两者通用。
>
> 定位：数据库表 `app_logs` 负责 **45 天内热查询**；本 runbook 解决更长保留、跨服务检索、外部告警与看板。默认**不启用**，因为需要第三方账号与密钥；仓库内不得出现 Cloudflare account ID、Datadog/Axiom token。
>
> 日志模型与 traceId 见 [ADR-019](../adr/019-logging-and-diagnostics.md)；本仓排障流程见 [logging.md](./logging.md)。

## 1. 路线选择

| 路线 | 适用 | 实时性 | 前置条件 | 维护成本 |
|------|------|--------|----------|----------|
| **A. Tail Worker → HTTP intake**（推荐） | 想把每条 `LogRecord` 原样送到 Axiom/Datadog；需要按 level/event 过滤 | 秒级 | Workers Paid（Tail Workers） | 一个几十行 Worker + 两个 secret |
| B. Logpush → Datadog | 已有 Logpush 与 Datadog，接受 invocation 级嵌套结构 | 分钟级 | Logpush 可用 + Datadog `logs_write` | 无代码，Datadog pipeline 调字段 |
| C. Axiom Cloudflare Logpush App | Enterprise Cloudflare + Axiom，想零代码接管 | 分钟级 | Enterprise、Cloudflare API token | Axiom App 自动建 job |
| D. `wrangler tail` | 现场排障、验证格式 | 秒级 | 本机已登录 | 不保留、不告警，只做临时兜底 |

选择建议：

1. 默认走 **A**：我们的 console 输出是一行一个 JSON，Tail Worker 能直接解析成独立日志，Datadog/Axiom 查询最干净。
2. 若组织已有 Logpush 合规链路，走 **B/C** 做长期归档；字段解析放在下游。
3. 不要把外部聚合当成 `app_logs` 的替代：Admin 日志页仍是第一现场，外部系统用于超期检索与告警。

### 1.1 自建服务端

自建服务端（`apps/server`）把同样的 `LogRecord v2` JSON 每行一条写到 stdout（`warn` / `error` 走 stderr），没有 Tail Worker / Logpush 这一层。接入方式由你的日志栈决定，仓库不提供专门的采集器：

- **Docker Compose**：用 Docker 日志驱动（`json-file` + Vector / Fluent Bit / Promtail 采集容器日志文件，或直接用 `fluentd`、`journald` 等驱动）；服务名为 `server`。`json-file` 记得配 `max-size` / `max-file`，否则日志文件不限大小。
- **systemd**：输出进 journald，再由采集器从 journald 读取。
- 采集器把每行按 JSON 解析，字段映射与 §2 相同；`service` 可固定为 `mb-browser-server`，`ddsource` 按你的平台约定填写（不是 `cloudflare`）。`name: "server"` 的行是服务端自身的启动 / 关停 / 计划任务日志，`name: "api"` 的行来自 API。
- §2 的「禁止转发」同样适用：stdout 里只有 logger 已脱敏的业务日志，不要额外采集反向代理的完整请求头或 query。

## 2. 数据形状

API 每条 console 输出都是一个 `LogRecord v2` JSON（换行分隔；Worker 与自建服务端相同）：

```json
{"v":2,"ts":"2025-01-01T10:00:00.000Z","level":"error","name":"api","event":"api.request.fail","msg":"request failed","traceId":"3f0c…","ctx":{"route":"/api/browsers","status":500,"origin":"api","method":"GET","path":"/api/browsers","durationMs":37},"err":{"name":"Error","message":"boom","stack":"…"},"durationMs":37}
```

进入外部系统时的字段映射：

| 外部字段 | 来源 | 说明 |
|----------|------|------|
| `timestamp` / `_time` | `ts` | 统一 UTC ISO |
| `status` / `level` | `level` | `debug/info/warn/error` |
| `message` | 原始整行 JSON | 同时保留 `event/msg` 便于全文搜 |
| `service` | 固定 `mb-browser-api` | 多 Worker 时加 `script` |
| `ddsource` | 固定 `cloudflare` | Datadog 约定 |
| `event` | `event` | 聚合与告警主维度 |
| `traceId` | `traceId` | 与 Desktop / D1 对齐 |
| `route/status/durationMs` | `ctx` 或顶层 | 只送白名单字段 |
| `userId/browserId/instanceId` | `ctx` | 内部 ID；不送 username/token |

**禁止转发** Tail/Logpush 事件里的 `event.request`、headers、请求/响应体、URL query。我们的 logger 已脱敏 `Authorization/token/password/cookie/storageState` 等，但外部接入仍只转发 `logs`、`exceptions`、`outcome`、`scriptName`、`timestamp` 白名单字段。

## 3. 路线 A：Tail Worker → Axiom / Datadog

### 3.1 创建 Tail Worker

单独建一个 Worker（例如 `mb-browser-log-tail`），不要和 API Worker 同脚本。密钥用 `wrangler secret put`，不写进 `wrangler.jsonc`：

```bash
# Axiom
pnpm exec wrangler secret put SINK_URL       # https://<edge-domain>/v1/ingest/<dataset>
pnpm exec wrangler secret put SINK_TOKEN     # Axiom API token（仅 ingest 权限）

# 或 Datadog
pnpm exec wrangler secret put SINK_URL       # https://http-intake.logs.datadoghq.com/api/v2/logs
pnpm exec wrangler secret put SINK_TOKEN     # Datadog API key（logs_write）
```

可选普通变量：`SINK_KIND=axiom|datadog`、`SINK_MIN_LEVEL=info|warn|error`、`SINK_SERVICE=mb-browser-api`。

### 3.2 Worker 代码（可直接作为起点）

```js
const RANK = { debug: 0, info: 1, warn: 2, error: 3 }

function toRecord (log, trace) {
  const raw = Array.isArray(log.message) ? log.message.join(' ') : String(log.message)
  try {
    return JSON.parse(raw)
  } catch {
    return { v: 2, level: log.level, name: trace.scriptName, msg: raw }
  }
}

export default {
  async tail (events, env) {
    const min = RANK[env.SINK_MIN_LEVEL] ?? RANK.info
    const lines = []

    for (const trace of events) {
      for (const log of trace.logs ?? []) {
        const rec = toRecord(log, trace)
        // 成功访问日志量最大；默认丢弃，warn/error 与业务事件保留
        if (rec.event === 'api.request') continue
        if ((RANK[rec.level] ?? RANK.info) < min) continue
        lines.push(JSON.stringify({
          ...rec,
          service: env.SINK_SERVICE ?? 'mb-browser-api',
          script: trace.scriptName,
          outcome: trace.outcome,
          eventType: trace.event?.request ? 'fetch' : 'other',
        }))
      }
      for (const exc of trace.exceptions ?? []) {
        lines.push(JSON.stringify({
          v: 2,
          ts: new Date(exc.timestamp).toISOString(),
          level: 'error',
          name: trace.scriptName,
          event: 'worker.exception',
          msg: exc.message,
          err: { name: exc.name, message: exc.message },
          outcome: trace.outcome,
          service: env.SINK_SERVICE ?? 'mb-browser-api',
        }))
      }
    }

    if (!lines.length) return

    try {
      if ((env.SINK_KIND ?? 'axiom') === 'datadog') {
        await fetch(env.SINK_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'DD-API-KEY': env.SINK_TOKEN,
          },
          body: JSON.stringify(lines.map(line => ({
            message: line,
            ddsource: 'cloudflare',
            service: env.SINK_SERVICE ?? 'mb-browser-api',
            host: 'cloudflare-workers',
          }))),
        })
      } else {
        await fetch(env.SINK_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-ndjson',
            authorization: `Bearer ${env.SINK_TOKEN}`,
          },
          body: `${lines.join('\n')}\n`,
        })
      }
    } catch {
      // Tail Worker 失败不能影响生产请求；自身 console 也不会被自己 tail，避免递归
    }
  },
}
```

### 3.3 挂到 API Worker

确认 Tail Worker 已部署后，再给 API Worker 加 consumer（可选改动，默认不提交）：

```jsonc
// apps/api/wrangler.jsonc
"tail_consumers": [{ "service": "mb-browser-log-tail" }]
```

部署顺序：**先 tail worker，后 API**；删除时反过来先摘 `tail_consumers`。Tail Worker 不能再 tail 自己，否则会形成递归。

### 3.4 过滤与降噪

- 默认丢 `api.request`（成功访问日志，每请求一条），保留 `api.request.fail`、`api.request.not_found`（info）与所有 `warn/error`。
- 同步对象探测的 404 以 `api.request.not_found` 记录，量很大；外部聚合建议只保留 `warn/error`。
- 若需要成功请求的延迟分布，单独保留 `api.request` 但采样（例如 10%），不要全量。
- `debug` 永不上传；`info` 是否需要取决于排障习惯，成本敏感时设 `SINK_MIN_LEVEL=warn`。

## 4. 路线 B：Logpush → Datadog

前置：Cloudflare 账号具备 Logpush；Datadog API key 具有 `logs_write`。**不要把 key 写进命令历史**：在 Dashboard 创建，或从 secret manager 注入。

### 4.1 Dashboard

1. Cloudflare Dashboard → **Logs → Logpush → Create job**。
2. 数据集选 **Workers Trace Events**（`workers_trace_events`）。
3. 目标选 **Datadog**，填 intake：
   - US：`https://http-intake.logs.datadoghq.com/v1/input`
   - EU：`https://http-intake.logs.datadoghq.eu/v1/input`
   - API key、`ddsource=cloudflare`、`service=mb-browser-api`、`host=cloudflare-workers`。
4. 字段只勾：`EventTimestampMs`、`ScriptName`、`Outcome`、`EventType`、`Logs`、`Exceptions`。
5. 过滤器按顶层字段写，例如 `ScriptName = "mb-browser-api"`；**无法按 `Logs[].Level` 过滤**，level 过滤要在 Datadog pipeline 做。

### 4.2 API（等价的创建方式）

```bash
export CF_ACCOUNT_ID='<account-id>'      # 只放本机 env / secret manager
export CF_API_TOKEN='<logs-edit-token>'
export DD_API_KEY='<datadog-api-key>'

jq -n \
  --arg dest "datadog://http-intake.logs.datadoghq.com/v1/input?header_DD-API-KEY=${DD_API_KEY}&ddsource=cloudflare&service=mb-browser-api&host=cloudflare-workers" \
  '{
    name: "mb-browser-workers-trace",
    dataset: "workers_trace_events",
    destination_conf: $dest,
    enabled: true,
    output_options: {
      field_names: ["EventTimestampMs","ScriptName","Outcome","EventType","Logs","Exceptions"]
    }
  }' \
| curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/logpush/jobs" \
    -H "Authorization: Bearer ${CF_API_TOKEN}" \
    -H 'Content-Type: application/json' \
    --data @-
```

Datadog 侧要点：

- 一条 Logpush 记录对应一次 Worker invocation，业务日志在 `Logs[]` 数组里；用 Datadog pipeline 解析 `Logs` 或直接按 `@Logs.Message` 搜。
- Datadog 限制：单请求 5 MB、单条日志 1 MB、数组 1000 条；超限会被丢弃，**不要**把 `Event` 大对象带上。
- 告警查询优先用 `service:mb-browser-api @Logs.Message:*api.request.fail*`，稳定后再切到解析后的 `event` 字段。

## 5. 路线 C：Axiom（Cloudflare Logpush App）

Axiom 的 Cloudflare Logpush App 通过 Cloudflare API 自动创建 job；需要 **Cloudflare Enterprise** 与具备 `Logs:Edit`、`Account settings:Read` 的 token。

1. Axiom → **Settings → Apps → Cloudflare Logpush**，安装并填入 Cloudflare token。
2. 选择账号下的 **Workers Trace Events**（可只选这一个，避免把 Zone 全量日志一起拉走）。
3. 安装后到 Cloudflare 确认 account-scoped job 已生成；Axiom 会出现对应 dataset 与 dashboard。
4. 先确认 Axiom 是否把 `Logs[].Message` 展开成 `level/event` 字段：
   - 已展开：`['<dataset>'] | where level in ('warn','error') | summarize count() by event`；
   - 仍嵌套：在 APL 里对 `Logs` 做 `mv-expand` + `parse_json`，字段名以实际 schema 为准，不要假设 `level` 自动存在。

没有 Enterprise 时走路线 A，把 `SINK_URL` 指向 Axiom 的 `/v1/ingest/<dataset>`；这是 Axiom 官方 Workers 接入方式，不依赖 Logpush。

## 6. 查询与告警建议

外部系统至少配三类查询：

| 用途 | 查询思路 |
|------|----------|
| 错误率 | `level=error` 按 5 分钟窗口 / `event` 聚合；阈值参考内置告警（15 分钟、默认 3 条） |
| 失败集中点 | `api.request.fail` / `ipc.call.fail` / `sync.*.fail` 按 `route`、`event` Top N |
| 慢请求 | `durationMs` p95 按 `route`；与 [metrics](../api.md) 的 `syncSessionDuration` 对照 |

- 内置 `runErrorRateAlert` 已经覆盖“15 分钟内 error 总数超阈值 → webhook”，外部告警不要重复同一规则；外部更适合做**趋势**（连续 N 个窗口上升）、**维度**（单 route/event 突增）和**跨服务**关联。
- 告警消息里带一个样例 `traceId`，值班可直接回 Admin 日志页查完整链路。
- 需要 Desktop 侧证据时，用 traceId 找对应用户，再让用户导出 support pack，或在 Admin「Client diagnostics」下载已同意的诊断包。

## 7. 接入验证（必做）

用固定 `traceId` 打通 API → 外部系统：

```bash
TRACE=$(node -e "console.log(crypto.randomUUID())")
curl -i -H "X-Request-Id: ${TRACE}" "https://<api-host>/health"
```

1. 响应头应回显 `X-Request-Id: ${TRACE}`。
2. Admin → 日志按该 traceId 能查到 `api.request`（需 info 持久化）或至少确认请求成功。
3. 外部系统按 `${TRACE}` 搜索，应看到同一行 JSON（Tail Worker 秒级；Logpush 分钟级；自建取决于采集器）。
4. 触发一次真实 warn/error（例如无权限请求得到 403），确认 `authz.denied` 也进入外部系统，且没有 `Authorization`/Cookie 字段。
5. 在外部系统删除/轮换测试 token，确认部署不依赖仓库内密钥。

## 8. 安全与运维红线

- 所有 token / account ID 只通过 `wrangler secret put`、Dashboard、采集器自身的配置或组织 secret manager 注入；**不提交**到仓库、不写进 `wrangler.jsonc`、不写进文档示例的真实值。
- 只转发白名单字段；`event.request`、headers、body、URL query 一律不转发。
- Axiom/Datadog 侧设置不短于库内的保留策略（建议 ≥ 90 天；`app_logs` 热库 45 天、对象存储月归档 12 个月）。
- Tail Worker 失败要吞掉并只记自身 console；不要让日志管道反向影响 API 可用性。
- 变更接入后，在运维记录中登记 dataset、job 名与负责人；密钥轮换按组织策略执行。