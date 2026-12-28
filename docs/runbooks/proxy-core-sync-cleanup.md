# Runbook — 清理同步历史中的代理内核配置

> **适用**：Cloudflare（R2）。审计脚本走 S3 兼容 API；自建的本机目录存储没有 S3 接口，脚本不能直接使用。自建服务端若接过旧版客户端，同样要做步骤 3 的凭据轮换。

## 背景

旧版本客户端把代理内核（VLESS 等）运行目录放在 `browserDir/.proxy-core/`，其中的 `config.json` 含代理节点凭据。全量 bundle 打包整个目录、manifest 也未排除它，所以每次 Stop 后这份配置都会进入 R2：

- `browsers/<id>/sync/versions/*.json`：manifest 中的 `.proxy-core/config.json` 条目；
- `browsers/<id>/sync/objects/…`：该文件内容对象；
- `browsers/<id>/bundle.tar.gz` 与 `browsers/<id>/snapshots/*.tar.gz`。

新客户端的行为：

- 代理内核目录移到 `<browsersRoot>/.mb-proxy-core/<instanceId>/`，启动时删除 `browserDir/.proxy-core` 残留；
- 排除规则加入 `.proxy-core`、`.mb-run`，以及影子的临时文件 `.mb-sync-state.json.tmp-*`；
- 全量打包和解包与 manifest 共用 `shouldExcludeBrowserSyncPath`，旧 bundle 里带着的排除路径解包时跳过。

R2 中已有的数据不会自动消失，需要按下面的步骤处理。

## 步骤

1. 在本机设置只读 R2 凭证（S3 兼容 API），不要写入仓库：`R2_ACCOUNT_ID`（或 `R2_ENDPOINT`）、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`；桶不是 `mb-browsers` 时设置 `R2_BUCKET`。
2. dry-run 列清单，默认只读：

   ```bash
   node scripts/proxy-core-sync-audit.mjs --out /tmp/proxy-core-audit.json
   # 单个 Browser：--browser <id>
   ```

   报告列出受影响的版本、路径、对象 hash，以及可删对象数、bundle 与快照 key。
3. **轮换凭据**：只要报告里有某个 Browser，就轮换它绑定的代理配置凭据，在 Admin 代理配置里更新节点密钥或 UUID。这一步与是否清理无关，凭据已经暴露在 R2 中。
4. 决定清理时，换用有写权限的凭证执行：

   ```bash
   node scripts/proxy-core-sync-audit.mjs --apply --out /tmp/proxy-core-apply.json
   ```

   - 脚本先打印目标桶与端点，并要求输入桶名确认（`R2_BUCKET` 默认就是生产桶名）；非交互环境加 `--confirm-bucket <桶名>`，不一致或缺失时不做任何修改；

   - 从受影响的版本 JSON 中删去 `.proxy-core/` 条目；改写时保留对象原有的自定义 metadata，没有 `createdat` 的旧版本用改写前的 `Last-Modified` 回填（否则被改写的旧版本会被服务端的版本保留当成「最新」）；
   - 删除只被这些条目引用的对象；仍被其他文件引用的同一 hash 保留。
5. bundle 与快照无法原地改写：
   - `bundle.tar.gz`：Browser 下次正常 Stop 或「强制上传」时，新客户端会全量上传并替换它。
   - 快照：按保留期自然过期；需要立即处理时，在 Admin History 中删除对应快照。

## 注意

- `--apply` 会改写 R2 中的历史版本。执行前确认没有用旧客户端运行中的实例；旧客户端下一次 Stop 还会把该目录带回来。
- 脚本只处理 `.proxy-core`，不改 head、不动 D1。
