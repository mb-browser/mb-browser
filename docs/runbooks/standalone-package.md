# 导出包许可与 Windows 单应用

> **适用**：两者。许可服务是 API 的一部分，自建与 Cloudflare 都提供；区别只在三份服务端密钥怎么设置（见 §1）。

ADR-022：单个 Browser 导出为与云端断离的 Windows 独立应用。浏览器数据完全本地；许可服务只裁决启动次数/到期并发放 DEK。

## 1. 生成服务端密钥

三份密钥只存在服务端（自建环境变量 / Cloudflare Worker secret）与本机构建环境，不进仓库：

```bash
# LICENSE_KEK：base64(32 字节)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# LICENSE_KEY_PEPPER：任意高熵字符串
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# ECDSA P-256 签名密钥对；私钥给服务端，公钥进 standalone 构建
node --input-type=module -e "
const pair = await crypto.subtle.generateKey({ name:'ECDSA', namedCurve:'P-256' }, true, ['sign','verify'])
const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
console.log('LICENSE_SIGNING_PRIVATE_KEY=' + pkcs8)
console.log('MB_PACKAGE_LICENSE_PUBLIC_KEY=' + spki)
"
```

**自建**：把 `LICENSE_KEK`、`LICENSE_KEY_PEPPER`、`LICENSE_SIGNING_PRIVATE_KEY` 写进 `deploy/.env`（或服务进程的环境变量）后重启服务端；公钥 `MB_PACKAGE_LICENSE_PUBLIC_KEY` 不给服务端，只在构建壳时使用。三个值都是单行，直接 `NAME=value` 即可。设置后 Admin → Setup 的 `license_secrets` 应为 OK。

**Cloudflare** 一键上传：

```bash
pnpm cf:put-license-secrets
```

行为（详见 [secrets.md「上传脚本的行为」](../secrets.md)）：

- 先 `wrangler secret list`；Worker 上**已存在**的 secret 一律跳过。重跑不会轮换，不会让已有导出包失效。
- 未提供环境变量时，只为缺失的项生成新值。生成的 KEK / pepper / 签名私钥 / 公钥**先**写入 `~/.mb-browser/secrets/<worker>-<UTC时间>.env`（0600，位于仓库外），再上传。不打印到 stdout；公钥另外打印在 standalone 构建命令里。转存密码管理器后删除该文件。
- 签名私钥已存在而被跳过时，构建 standalone 要用当初生成时保存的公钥。

也可显式提供原值（四个环境变量要么全给、要么全不给，KEK / pepper 同样适用）：

```bash
LICENSE_KEK=... \
LICENSE_KEY_PEPPER=... \
LICENSE_SIGNING_PRIVATE_KEY=... \
MB_PACKAGE_LICENSE_PUBLIC_KEY=... \
pnpm cf:put-license-secrets
```

本地：`pnpm dev:api` 写入 `apps/api/.dev.vars`（gitignored）；`pnpm dev:server` 用进程环境变量。

> 轮换 `LICENSE_KEY_PEPPER` 会使已有 license key 失效；轮换 `LICENSE_KEK` 会使已有 DEK 无法解包。两者都需要迁移/重发，当前不支持热轮换。
> 脚本只在显式 `--rotate LICENSE_KEK` / `--rotate LICENSE_KEY_PEPPER` 时覆盖，且会打印后果并要求输入 `ROTATE`；非交互环境须加 `--yes`。

## 2. 构建 Windows 壳

```bash
MB_PACKAGE_LICENSE_PUBLIC_KEY="<spki>" \
MB_PACKAGE_LICENSE_SERVER_ORIGIN="https://<api-host>" \
pnpm --filter @mb-browser/standalone pack:win
```

产物：`apps/standalone/dist/win-unpacked/`。

信任根：

- 公钥与许可服务 origin 都在**构建时**注入。
- 打包后的壳（`app.isPackaged`）**忽略**运行时的 `MB_PACKAGE_LICENSE_PUBLIC_KEY`、`MB_PACKAGE_LICENSE_SERVER_ORIGIN` 与 `MB_PACKAGE_ROOT`；这些覆盖只在开发态（`electron-vite dev`）生效。
- 导出包 manifest 里的 `license.serverUrl` 必须与注入的 origin **同源**（协议 + 主机 + 端口），否则拒绝启动：`license_server_not_allowed`。构建时漏了 `MB_PACKAGE_LICENSE_SERVER_ORIGIN` 的打包壳会一律拒绝启动。
- `MB_PACKAGE_LICENSE_SERVER_ORIGIN` 填导出时 Desktop / CLI 连接的 API 地址的 origin。该地址会写入 manifest。
- 打包后的壳同样**忽略** `MB_PACKAGE_ALLOW_RUNTIME_DOWNLOAD` 与 `MB_PROXY_CORE_BIN`：包内缺运行时就拒绝启动，代理内核只用包内随带的那一个。这两个变量只在开发态有效。
- Electron fuses（`electron-builder.yml` 的 `electronFuses`；Desktop 的构建配置相同）：关闭 `runAsNode`、`enableNodeOptionsEnvironmentVariable`、`enableNodeCliInspectArguments`，打包后的 exe 不能被 `ELECTRON_RUN_AS_NODE` / `NODE_OPTIONS` / `--inspect` 当作通用 Node 运行时或调试目标。验证方法：对打包后的 exe 设置 `ELECTRON_RUN_AS_NODE=1` 运行 `-e "console.log(1)"`，应启动应用本身而不是执行脚本。

## 3. 导出加密包

Desktop：Browser 更多操作 →「导出为本地应用」，选择启动次数/到期日与机器绑定，选择输出目录。

CLI（需要 admin 或该 Browser 的 owner）：

```bash
pnpm build:cli
pnpm cli browsers export-package <browserId> --out <空目录> \
  --max-launches 10 --expires-at 2027-12-31T23:59:59.999Z \
  --mode strict --bind single
```

导出的目录只含加密 payload、manifest、license.key；不含 Electron 壳与运行时。

导出顺序与失败处理：

1. **本地检查**（签发许可之前）：输出目录为空、源 profile 存在、系统临时目录与输出目录所在卷的空间都 ≥ profile 大小 × 1.1 + 64 MiB（两者在**同一个卷**时合并计算：≥ profile 大小 × 2.1 + 64 MiB，因为明文 staging 与密文同时存在）、strict 模式、代理内核可执行文件存在（绑定 core 档案时）。任一失败都不会在服务端留下许可。
2. 签发许可。
3. 组包：明文 profile、`storage-state.json`、`launch/config.json`（含代理密钥）只写到系统临时目录下的私有目录（`mb-export-stage-*`，0700），密文直接写入输出目录。无论成败，临时目录都会删除。
4. 组包失败时：清空输出目录，并调用 `POST /api/browsers/:id/package-licenses/:licenseId/abandon` 撤销刚签发的许可。该接口只对**从未激活**、且由本人签发（或 admin）的许可生效。撤销失败不覆盖原始错误，但会记一条 warn 日志（`package.export.license_abandon_fail`）并把许可 id 带给调用方：Desktop 在导出对话框里提示「请到 Admin 手动吊销」，CLI 在 stderr 打印同样的提示。
5. 中断：
   - Desktop 退出时会先中止进行中的导出，等它删除临时目录、清空输出目录、撤销许可（最多等 15 秒，超时记 `desktop.package_export.abort_timeout`），再退出。CLI 收到 Ctrl-C / SIGTERM 时同样先清理再退出，错误码 `package_export_aborted`。
   - 进程崩溃或被强杀时来不及清理。**Desktop 每次启动**都会删除系统临时目录下遗留的 `mb-export-stage-*` / `mb-export-ext-*` / `mb-export-proxy-*`；**CLI 每次导出前**做同样的清扫。
   - 清扫怎么判断「遗留」：每个导出临时目录里有属主文件 `.mb-export-owner`（内容是导出进程的 pid），导出期间每 20 秒刷新一次它的修改时间。属主进程还在、且心跳在 10 分钟以内 → 不删，不论目录多旧，也不论是 Desktop 还是 CLI 在清扫；属主进程已不在，或心跳停了超过 10 分钟 → 删。没有属主文件或读不懂的目录按旧规则：Desktop 直接删，CLI 只删超过 1 小时的。因此跑了几个小时的导出不会再被另一个导出或 Desktop 启动误删。

## 4. 组装单应用

```bash
node scripts/assemble-standalone-win.mjs \
  --shell apps/standalone/dist/win-unpacked \
  --package <导出的包目录> \
  --chromium "$HOME/.cloakbrowser/chromium-145.0.7632.109.2" \
  --mihomo apps/desktop/vendor/proxy-core/mihomo.exe \
  --out "dist/MB Browser - <name>" \
  --zip
```

- `--chromium` 必填：打包后的壳不下载 CloakBrowser，缺了只能在用户机器上报错，所以组装时直接拒绝。
- `--mihomo`：导出时会在 manifest 写 `requirements.proxyCore`（Browser 绑定了节点档案，或用的是带账号口令的 SOCKS5 时为 `true`，这两种都要经本地内核）。为 `true` 时必须提供，否则组装失败；为 `false` 时可省略。没有这个字段的旧包脚本无法判断，只打印提醒。
- mihomo 用 `pnpm proxy:core:fetch` 拉取的那一份（与 `scripts/proxy-core.lock.json` 校验过的同一个文件）。

产物约 900 MB（Electron 壳 + CloakBrowser + mihomo + profile）。解压到**当前用户可写**的固定目录后运行 exe；首次启动写入 `data/.mb-install-root`，之后移动目录会被拒绝（`--rebind` 显式重绑）。

## 5. 运行行为

- `strict`：每次启动联网调 `/api/package-licenses/activate`，服务端原子扣 1 次并返回机器包装的 DEK；离线不能启动。
- 启动顺序：
  1. **本地预检**：manifest、安装根、license key、机器指纹、运行标记可读且内容合法、上次的 Chromium 已退出（有运行标记时才查）、加密索引、包内 Chromium / mihomo（manifest 声明了运行时就检查文件在不在；`requirements.proxyCore` 为 `true` 却没带 mihomo 也在这里失败）、磁盘空间 ≥ 明文 × 1.1 + 64 MiB（崩溃后残留在磁盘上的明文计入可用空间）。失败**不扣次数**，错误码如 `package_runtime_missing`、`package_proxy_core_missing`、`package_disk_space_insufficient`、`package_payload_invalid`、`package_recovery_failed`、`package_browser_still_running`。
  2. 授权（扣 1 次）。
  3. 崩溃恢复。
  4. 解密。
  5. 会话预检。
  6. 启动代理与浏览器。

  第 3–6 步失败仍会消耗本次次数（两步计数已回退，理由见 [ADR-022](../adr/022-portable-package-license.md) 修订记录）。

  许可已耗尽或到期、且上次崩溃留下明文（`.mb-run` = `running`）时，壳会申请一次恢复专用授权（`purpose: 'recover'`，不计数、不能启动）把明文回写为密文，然后以 `package_license_unusable_after_recovery` 报错退出——明文不会留在盘上；吊销不给恢复授权，明文留在本机需人工处置；恢复被拒（如从未成功启动过的许可、或不是在本机启动过的许可）或回写失败时原错误照旧抛出，现场保留。
- `lease`：服务端契约保留，但 v1 客户端未实现离线租约消费；当前导出入口会拒绝 lease，只能使用 strict。
- 首次启动会把源机器密文 Cookies 隔离到 `.mb-cookie-quarantine`，并注入 `storage-state.json`；之后使用本机新 Cookies。
- 隔离目录随密文保留：`data/browsers/<id>/.mb-cookie-quarantine/<时间戳>/` 会被加密进 `data/.payload`，退出时不再随明文一起消失。只保留最近一次隔离的那一份。壳不会自动把它恢复回去；需要找回被隔离的 Cookies 时，在浏览器运行期间从该目录取出（文件名里的 `__` 对应原路径的 `/`）。
- 退出时把明文 profile 重新加密回 `data/.payload` 并删除明文；崩溃后下次启动先恢复再启动。
- 回写前确认 Chromium 已退出：关闭浏览器后最多等 15 秒让使用该 profile 目录的进程自己退出，仍在就终止（先请求退出，2 秒后强制），再复查。复查时还有进程 → 报 `package_browser_still_running`，**不回写、不清明文**，`data/.mb-run` 保持 `running`，下次启动再恢复。下次启动的本地预检做同样的事（等 5 秒 → 终止 → 复查），仍有残留进程就在授权之前拒绝，不扣次数。进程的等待与终止与 Desktop 的 Stop 路径用的是同一套实现。
- 运行标记 `data/.mb-run` 带阶段：`running`（明文可能比密文新）→ 回写成功后改为 `sealed` → 清明文 → 删标记。恢复时 `sealed` 只清理残余明文、绝不再回写；`running` 且无明文直接删标记。解密中途失败会立即清掉已解出的明文。
- 落盘顺序：回写时每个改写的 `.enc` 先 fsync 再 rename，所在目录与加密索引也刷盘；之后才写 `sealed` 标记（标记本身也是 fsync 后 rename）；最后才删明文。断电后不会出现「明文已删、密文还没落盘」。
- 运行标记损坏时失败关闭：标记存在，但内容不是 `{"phase":"running"}` 或 `{"phase":"sealed"}`（空文件、半截 JSON、没有 `phase` 的旧格式）→ 报 `package_recovery_failed`，密文、索引、明文、标记都不动，不扣次数。此时壳无法判断明文是否已回写，需要人工处理，二选一：
  - 要保留上次会话的改动，且确认 `data/browsers/` 下的明文是完整的（上次不是在「正在清理」阶段中断）：把 `data/.mb-run` 的内容改成 `{"phase":"running"}`，再启动，壳会把明文回写。
  - 放弃上次会话的改动、回到上一次成功保存的状态：删除 `data/` 下的 `browsers`、`.mb-extensions`、`auth`、`launch` 四个明文目录和 `data/.mb-run`，**不要动** `data/.payload`，再启动。
  - 拿不准时选第二种：对残缺的明文执行回写，会把缺失文件对应的密文一并删掉。
- 运行标记读不到时：只有「文件不存在」才当作没有标记。其他读取错误（Windows 上杀软 / 索引器短暂占用导致的 `EPERM` / `EBUSY` 等）会短间隔重试 4 次，仍失败则报 `package_recovery_failed` 并**不清理任何东西**——崩溃后尚未回写的明文还在，排除占用后再启动即可恢复。该检查在授权之前，不扣次数。
- 密文回写是「写同目录临时文件 → rename」，回写中途失败或崩溃不会损坏已有的 `.enc`；`data/.payload/files` 下偶尔残留的 `*.tmp` 可以安全删除。
- 解密出的每个文件、加密索引、运行标记的 rename 在 Windows 上遇到 `EPERM` / `EBUSY` / `EACCES`（杀软、索引器短暂占用）都会重试；以前只有密文回写会重试，解密在扣次之后，一次占用就白扣一次。
- 次数/到期先到为准；机器绑定默认 single，换机启动会被拒绝。
- Windows 机器指纹：读注册表 `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`，此前因路径转义错误实际一直回退到 SMBIOS UUID。**升级到修复后的壳不需要 Admin 操作**：新壳在授权被 `machine_mismatch` 拒绝时，会算出本机按旧算法的指纹（SMBIOS UUID、系统盘序列号）随请求重试一次，服务端发现绑定值命中其中之一即自动改绑到新指纹，旧激活行标记为 `revoked`。失败的那次不扣次数。
- 指纹来源的失败处理：来源按 MachineGuid → SMBIOS UUID → 系统盘序列号的顺序，只有前一个**确实不存在**（命令跑起来了并自己以非零码退出，例如 `reg.exe` 找不到该值）才看下一个。命令起不来、超时或被终止属于「这一次没问到」：重试 3 次，仍失败则报 `fingerprint_unavailable` 并拒绝启动（在授权之前，不扣次数），**不回落**到下一个来源——否则同一台机器会算出另一个指纹，`single` 绑定下被拒，`none` 绑定下被当成换机并隔离当前 Cookies。遇到该错误稍后重试即可。
- 同一迁移对本地 profile 的处理：`data/.mb-package-host` 里记的是旧算法的指纹时，壳同样用旧指纹比对，命中即视为**同一台机器**——不隔离 Cookies，也不回灌导出时的 `storage-state.json`，只把主机文件更新为新指纹。真正换机（旧指纹也对不上）仍按原流程隔离并回灌。旧指纹查询只在指纹对不上时发生（每个来源起一次 PowerShell）。**待 Windows 实机验证**；`legacyMachineHashes` 的支持计划在旧壳淘汰后移除。

## 6. 管理

Admin →「导出许可」可以列表、查看激活/启动记录、吊销、重置机器。

API（脚本/自动化）：

```bash
# 列表（仅 admin）
curl -H "Authorization: Bearer <admin-jwt>" \
  "$API/api/admin/package-licenses?browserId=<id>"

# 吊销
curl -X POST -H "Authorization: Bearer <admin-jwt>" \
  "$API/api/admin/package-licenses/<licenseId>/revoke"

# 重置机器绑定（允许换机）
curl -X POST -H "Authorization: Bearer <admin-jwt>" \
  "$API/api/admin/package-licenses/<licenseId>/reset-machine" \
  -H 'content-type: application/json' -d '{}'
```

`reset-machine` 可以带 `activationId` 或 `machineHash` 只重置某一台：指定的激活不属于这张许可时返回 404 `package_license_not_found`，什么都不改；只有命中的机器正是当前绑定的那台才清空绑定。不带参数（`{}`）仍是撤销全部激活并清空绑定。

许可服务的三项密钥任一缺失或不可用时，签发与激活接口返回 503 `server_misconfigured`，激活接口同时记一条 `package.license.deny` 的 warn 日志，底层原因在日志的 `err` 里。此时不绑定机器、不扣次数。

激活时服务端自身出错不消耗次数：密钥导入与 DEK 解包在扣次之前完成；扣次与启动记录在同一个事务里；扣次之后的步骤（为本机包装 DEK、签名）失败时会把这次扣减退回，因这次扣减变成 `exhausted` 的许可改回 `active`。退回本身失败时记 `package.license.refund_fail` 的 error 日志，需要人工把 `launch_count` 减回去。

## 7. 已知边界

- profile 在运行期必然是明文；有本机权限的用户仍可在会话中拷走数据。
- 保存的密码（Login Data）跨机不可用；Cookies 靠 storage-state 注入。
- macOS 运行时仍是 Chromium 145，Windows 是 146；跨平台会话恢复要等两端运行时版本统一。
- 包内含 license.key、Cookie 与代理密钥；按密码文件管理，不要放公共网盘。
- 首次启动和 strict 每次启动都需要能访问许可服务。
- 设计取舍（ADR-022 §6.2）：
  - DEK 不轮换：成功启动过一次的用户原则上可以离线解密；
  - 机器绑定由客户端自报；
  - 吊销不影响已在运行的实例。

## 8. Windows 实机验证清单

以下行为建议在发布前于 Windows 实机上各做一遍。准备：按 §2–§4 组装一个单应用，许可设 `--max-launches 10`。每一步前后在 Admin →「导出许可」核对启动次数。

| # | 条目 | 步骤 | 期望 |
|---|------|------|------|
| 1 | 正常退出 | 启动，登录一个站点并加一个书签，关闭浏览器窗口；用任务管理器观察 `chrome.exe` | 壳在所有 `chrome.exe` 退出之后才结束；再次启动，书签与登录态都在。`data\.app\logs\standalone.log` 有 `phase=finalizing` 与 `closed reason=browser-closed` |
| 2 | 关闭耗时与弹窗 | 同上，留意从关窗到壳退出的时间，以及是否闪出 PowerShell 控制台窗口 | 多出的等待约 1–3 秒（进程查询每次起一个 PowerShell）；不应有可见的控制台窗口。若有，记录下来（查询实现在 `packages/core/src/browser/process-query.ts`，Desktop 的 Stop 路径同样受影响） |
| 3 | 壳被杀、Chromium 残留 | 启动后在任务管理器里只结束壳进程（`MB Browser.exe`），保留 `chrome.exe`；立刻再启动 | 残留的 `chrome.exe` 被终止，随后正常恢复并启动，上次会话的改动保留；启动次数只加 1 |
| 4 | 终止不掉 | 第 3 步的基础上，用另一个高权限进程挂起 `chrome.exe`（如 Process Explorer 的 Suspend）使其无法退出，再启动 | 报 `package_browser_still_running`，启动次数不变，`data\browsers\` 明文与 `data\.mb-run` 都在；恢复该进程并结束它之后再启动 → 正常恢复 |
| 5 | 进程查询不可用 | 用组策略或杀软规则禁止 `powershell.exe` 后启动、关闭 | 记录实际行为。进程查询失败时会被当作「没有进程」（`process-query.ts` 的既有行为），此时「回写前确认进程退出」的保护不生效 |
| 6 | 落盘 | 把单应用放到 exFAT 的 U 盘上，启动、改动数据、关闭；壳退出后立刻拔盘（不点「安全弹出」），重新插入后启动 | 正常启动，改动都在；不出现 `package_recovery_failed` 或解密失败。再做一次：在壳退出**之前**（`phase=finalizing` 期间）拔盘 → 重新插入后启动应进入恢复（`running`）或只清理（`sealed`），不丢上一次已保存的数据 |
| 7 | 标记损坏 | 启动后强杀壳与全部 `chrome.exe`，把 `data\.mb-run` 清空成 0 字节，再启动 | 报 `package_recovery_failed`，启动次数不变，`data\.payload` 与明文都没变；按 §5 的人工处理步骤操作后可以启动 |
| 8 | 指纹 | 正常启动一次记下 Admin 里的机器哈希；再用杀软规则或临时改名让 `reg.exe` 无法执行后启动 | 报 `fingerprint_unavailable`，启动次数不变，Admin 里没有新的激活记录；恢复 `reg.exe` 后再启动，机器哈希与第一次相同。另外确认 `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid` 在值不存在时的退出码是 1（「来源不存在」的判断依据） |
| 9 | 隔离目录 | 用 `--bind none` 导出一个包，在机器 A 上登录站点后关闭；把整个目录拷到机器 B，`--rebind` 启动 | B 上启动后 `data\browsers\<id>\.mb-cookie-quarantine\<时间戳>\` 里有 A 的 Cookies；关闭再启动，该目录仍在（从密文里解出来的） |
| 10 | 解密重试 | 先运行下面的脚本（模拟杀软：`data` 下每出现一个解密临时文件就独占打开 50 毫秒），再启动单应用；重复 5 次 | 每次都正常启动，每次启动次数只加 1。脚本靠时序碰撞，属于尽力模拟；对照组是去掉 `renameWithRetry` 的旧壳，同样的脚本下应能复现偶发的解密失败 |
| 11 | 并行导出 | 同时跑两个 CLI 导出（各自的 Browser 与输出目录），第二个在第一个开始之后启动；再在第一个进行中启动 Desktop | 两个导出都成功；`%TEMP%` 下第一个导出的 `mb-export-stage-*` 没有被第二个导出或 Desktop 启动删掉。强杀一个导出进程后再跑一次导出 → 它遗留的目录被清掉 |

第 10 步的占用脚本（在单独的 PowerShell 窗口里运行，验证完关闭该窗口）：

```powershell
$root = "<单应用目录>\resources\package\data"
$w = New-Object System.IO.FileSystemWatcher $root -Property @{ IncludeSubdirectories = $true; Filter = '*.tmp-*' }
Register-ObjectEvent $w Created -Action {
  try {
    $fs = [System.IO.File]::Open($Event.SourceEventArgs.FullPath, 'Open', 'Read', 'None')
    Start-Sleep -Milliseconds 50
    $fs.Close()
  } catch {}
} | Out-Null
$w.EnableRaisingEvents = $true
```

解密中途失败不会留下运行标记，已解出的明文会被清掉，直接再启动即可（这一次的启动次数已消耗，签发即计数）。
