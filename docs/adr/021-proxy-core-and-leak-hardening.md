# ADR-021：Browser 代理内核（VLESS 等）与泄漏硬化

- **状态**：已接受（已实施；仅手动单节点设置，不做订阅导入/自动更新；供应链硬化见 [Desktop 发布硬化 runbook](../runbooks/desktop-release-hardening.md)）
- **修订**：无
- **被修订**：无
- **关联**：[ADR-007](./007-browser-config.md)（browser config 与代理字段）· [ADR-002](./002-cloakbrowser-external-window.md)（CloakBrowser 外置窗口）

## 背景

现状（已核对代码）：

- 代理模型只有 `proxy_server` / `proxy_username` / `proxy_password_enc` / `proxy_bypass`（[ADR-007](./007-browser-config.md)），经 `resolveLaunchConfig` 原样传给 CloakBrowser（`packages/core/src/browser/resolve-launch-config.ts`）。
- 能力上限 = **Chromium 原生支持的协议**：HTTP/HTTPS 代理与 SOCKS4/5。**VLESS / VMess / Trojan / Shadowsocks / Hysteria 均不可用**。
- 没有本地代理内核编排，也没有 WebRTC / DNS 泄漏硬化（启动参数中不存在 `webrtc-ip-handling-policy` 等）。

产品诉求：**让受管 Browser 使用 VLESS 等带伪装传输的节点**，同时保持「一个 Browser 一个出口身份」的隔离；Clash Verge 那种系统级 TUN/系统代理会让所有 Browser 共享同一出口，属于反模式。

事实约束：**Chromium 不会说 VLESS**。这类协议必须由本地"翻译器"（mihomo / sing-box 等内核）转成 loopback 上的 HTTP 或 SOCKS5 端口，浏览器连本地端口即可。这与 Clash Verge 的架构一致，差别只在"每 Browser 一个独立端口/进程"，而非全局一个出口。

## 决策

### 1. 模型：代理档案（proxy profile）

新增 D1 表 `proxy_profiles`：

```sql
CREATE TABLE proxy_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('endpoint', 'core')),
  -- endpoint: 现有 http(s)/socks5 参数；core: 单个协议节点（不含订阅）
  config_json_enc TEXT NOT NULL,      -- 加密存储（CONFIG_ENCRYPTION_KEY）
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

- `kind = 'endpoint'`：等价现状（`server/username/password/bypass`），用于 HTTP/SOCKS5 代理服务商；
- `kind = 'core'`：`{ protocol: 'vless', node: <单节点白名单字段> }`（v1 不含订阅；见 §5）；
- Browser 配置增加 `proxyProfileId`（为空则沿用现有 `proxy_server` 字段，**完全向后兼容**）。

### 2. 运行时：每 Browser 一个内核进程与端口

新增 core 模块 `proxy-core.ts`（命名对齐现有 `extensions-materialize.ts`）：

1. `start` 在扩展物化之后、启动 Chromium 之前：
   - 从 profile 生成**最小 mihomo 配置**：只有一个 `outbound`（或 `proxy-providers` 选中的单节点）、`mixed-port: <随机 loopback 端口>`、`allow-lan: false`、禁用 external-controller；
   - 写入实例目录（`<browsersRoot>/<browserId>/.proxy-core/config.yaml`，仅该实例使用），启动内核；
   - **端口就绪探测**（TCP + HTTP 探测，超时即失败）；
   - 将 `http://127.0.0.1:<port>` 作为 `BrowserLaunchConfig.proxy.server` 传给 CloakBrowser。
2. Stop / 崩溃 / `stopAllInstances` / 应用退出：终止该实例的内核子进程（复用现有 shutdown 链路与 `process-exit` 的有界终止策略）。
3. 失败语义：内核起不来或端口不通 = **Browser 启动失败**（与扩展物化一致的 fail-fast，不静默直连——静默直连是身份泄漏）。

### 3. 防泄漏硬化（现状缺口）

- Chromium 参数追加：`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`（纵深防御；该 flag 在 stock Chromium 145/148 与 Chrome 157 上未阻断 STUN，生产 CloakBrowser 由构建级禁用 WebRTC 兜底，回归：`pnpm check:cloak-webrtc`）；
- DNS：浏览器 → 本地 HTTP 代理 → 内核对域名解析（mihomo `dns.enable: true`），确保**无本地 DNS 泄漏**；不启用内核的 TUN 模式。默认 DoH 列表为 `doh.pub / AliDNS / 1.1.1.1`（`MB_PROXY_DNS_SERVERS` / `MB_PROXY_SERVER_DNS_SERVERS` 可覆盖）；域名型节点启动前做 DoH A 记录预检，失败即中止；
- 端口仅绑定 `127.0.0.1`，`allow-lan: false`。

### 4. 出口与指纹一致性

- 启动前**经该代理内核**探测出口 IP（复用现有 geo 查询模板，例如 ipinfo），把结果喂给既有 geo 解析（[ADR-007](./007-browser-config.md) 的 geo 模式），保证 timezone/locale 与出口 IP 对齐；
- geo 查询采用配置模板 + 内置 provider 并发（ipinfo / ipwho.is / ipapi.co / freeipapi），先返回可用结果者获胜；`MB_GEO_FALLBACK=off` 可关闭；全部失败 → 启动失败；
- 代理探测失败 → 启动失败（同上，不静默直连）。

### 5. 凭证与内核供应链

- profile 的 `config_json_enc` 含 UUID/密码，使用现有 `encryptSecret` 加密；
- 日志沿用 `summarizeProxy` 的脱敏规则（不打印 UUID/密码/Reality key）；
- 内核二进制：**固定版本 + archive sha256 + 解包后 binarySha256**；Desktop 启动前按随包 `proxy-core.lock.json` 校验，缺失/不匹配 fail-closed；`MB_PROXY_CORE_BIN` 仅为开发覆盖、绕过 hash，生产禁止；
- 不做订阅导入/自动更新；节点由 Admin 手动录入（`vless://` 分享链接或单个 `proxies:` YAML），原始 YAML 不入库，解析后的白名单字段加密存储。

### 6. 权限

- **管理（增删改）**：v1 **仅 Admin**（代理档案属团队共享基础设施，先收敛权限；创建者级授权以后再加）；
- **列表**：所有已登录用户可读（脱敏视图，供 Desktop 选择绑定）；
- Browser 绑定 profile：沿用 [ADR-018](./018-browser-ownership-and-shared-pool.md) 的 manage 权限（owner/Admin）；
- 使用（启动）沿用 use 权限，与 Browser 一致。

> **修订**：本节第 2 条「列表：所有已登录用户可读」已被分配制取代，见文末[修订：分配制与取凭据审计](#修订分配制与取凭据审计)；第 1 条「仅 Admin」已放宽为用户可建私有档案，见[修订：多协议、SOCKS5 认证与私有档案](#修订多协议socks5-认证与私有档案)。

## 后果

### 正面

- 支持 VLESS/VMess/Trojan/SS/Hysteria2，且**每个 Browser 独立出口与独立进程**，符合多身份隔离的产品定位；
- 现有 HTTP/SOCKS5 用法保持不变（`proxyProfileId` 可空）；
- 明确堵上 WebRTC/DNS 两个常见泄漏面；
- 失败即启动失败，杜绝"代理坏了静默直连"这种最危险的身份泄漏。

### 负面

- Desktop 体积增加（内核二进制 ~15–30MB/平台），需要版本管理与 checksum 校验；
- 每 Browser 一个内核进程：内存与端口开销上升（内核常驻约 30–80MB；可在后续按需优化为"按 profile 复用进程 + 每浏览器独立端口"）；
- 需要新的配置 UI（单节点 link / YAML、连通性测试），以及针对内核生命周期的测试（进程泄漏、端口占用、崩溃回收）；
- 仅做手动单节点设置，不实现订阅导入/自动更新（减少凭证轮换与订阅拉取面）。

## 曾考虑的替代方案

1. **TUN / 系统代理（Clash Verge 默认形态）**：实现最简单，但所有 Browser 共享出口，破坏身份隔离 → 否。
2. **每 Browser 直接实现 VLESS 客户端**：Chromium 不可能，且等于自研代理协议栈 → 否。
3. **要求用户自装 Clash，填 `127.0.0.1:7890`**：现状已可（作为 endpoint），但需要用户手工维护端口与启停，无法按 Browser 隔离/回收 → 作为兼容路径保留，不作为产品形态。
4. **只支持 HTTP/SOCKS5**：放弃伪装传输诉求 → 与产品目标不符。

## 实施拆分（建议三个批次）

1. **契约 + 配置**：`proxy_profiles` 表 + shared 类型/路由 + 加密存取 + Admin/Desktop 配置面（先只支持 `endpoint` 与单一 `vless` 节点手动录入）；
2. **core 编排**：`proxy-core.ts`（生成配置/起停/端口探测/失败语义）+ WebRTC 参数 + geo 经代理探测 + 单元测试；
3. **内核与硬化**：mihomo 打包/校验 + 单节点设置（link / 单节点 YAML）+ 泄漏回归（本地 `direct` outbound 的 E2E 覆盖进程生命周期；真实 VLESS 节点做一次人工冒烟）。

> 不在本 ADR 范围：登录 2FA（TOTP）与限速加固——另立 ADR/迭代。

## 实施落点

- D1 `0011_proxy_profiles.sql`：`proxy_profiles`（`config_json_enc` 加密 + `display_server/protocol/has_secret` 脱敏列）+ `browsers.proxy_profile_id`（`ON DELETE SET NULL`）；`0012_remove_dead_geo_template.sql` 清理失效的非默认 geo 模板。
- shared：`ProxyProfileKind/Config/Summary`、`ProxyProfileInput/UpdateInput`、`API_ROUTES.proxyProfiles`；`BrowserConfigPublic.proxyProfile` 与 `UpdateBrowserConfigInput.proxyProfileId`。
- api：`lib/proxy-profiles.ts`（校验：endpoint 禁止内嵌 userinfo、core 协议白名单与链接前缀；加密存取；`readProxyProfileConfig` 供启动链解密）+ `routes/proxy-profiles.ts`；`GET /api/browsers/:id/proxy-profile`（use 权限，解密下发）；`GET /api/proxy-profiles/:id`（仅 admin，解密详情供编辑）。
- core `browser/proxy-core.ts`：VLESS 链接解析（tcp/ws/grpc、tls/reality/flow）→ 最小 mihomo 配置（JSON 即合法 YAML，`mixed-port` 只绑 127.0.0.1、`allow-lan:false`、DNS DoH 引导）→ 起进程 + 端口就绪探测（10s）+ 失败即抛错 + 停止时杀进程树并删除实例配置目录；Windows `terminate` 等待子进程 exit（2s 兜底），`stop()` 返回后端口不再短暂可连。
- `BrowserController.start`：绑定的 `endpoint` 档案覆盖 legacy proxy 字段；`core` 档案把本地内核端口注入 `proxy.server`；**任何一步失败都中止启动**；实例停止/放弃/启动失败/强制清理四处均回收内核（`managed.proxyCore`）。
- geo：`resolveLaunchConfigFromApi` 先读绑定档案——endpoint 档案的启动代理与 geo 探测都改用档案；core 档案忽略 legacy 代理并在内核就绪**之后**经本地端口重新解析 geo（`resolveAutoGeoForProxy`），失败即中止启动；`fallback-templates.ts` + `GeoResolver.lookupMany` 多 provider 并发，带 connect timeout/retry。
- locale：CloakBrowser 只透传 `--lang` / `--fingerprint-locale`，`navigator.language` 仍跟随系统；`buildLaunchArgs` 显式补 `--lang=<locale>` + `--accept-lang=<locale>` 与 geo 保持一致。
- 内核获取与供应链：`scripts/fetch-proxy-core.mjs` + `scripts/proxy-core.lock.json` 固定 mihomo 版本与三端 archive sha256 + 解包后 `binarySha256`/`binarySize`（来源：GitHub Release asset digest），生成随包 lock；`proxy-core-bin.ts` 解析顺序 `MB_PROXY_CORE_BIN` → 打包资源 `resources/proxy-core/` → 开发态 `vendor/proxy-core/`，启动前校验 lock，缺失/不匹配 fail-closed；`pnpm check:binaries` 同时检查 mihomo 与 CloakBrowser。
- UI：Admin **Proxy Profiles** 页（列表/新建/编辑/删除；core v1 仅开放 vless，支持**分享链接**或粘贴单个 `proxies` 节点 YAML，前端只提交白名单字段，**原始 YAML 不入库**，API 再次白名单校验）；Desktop 配置面板「代理档案」选择器，绑定后旧代理字段禁用并提示。
- 回归：`pnpm check:cloak-webrtc`（期望 0 ICE 候选）；opt-in E2E `apps/desktop/e2e/proxy-profile-real-node.spec.ts` 覆盖 Admin API 建档案 → 绑定 → 上传扩展 → Desktop 真实启动 → 扩展标记 + 出口 IP + geo → Stop。
- 发布顺序：先应用 `0011` / `0012`，再发布 Worker/Admin，最后更新 Desktop（否则启动链会因缺列失败）。

验证覆盖 Windows / macOS / Linux（真实 VLESS 节点）：出口与 geo 一致、WebRTC 0 ICE 候选、无本地 DNS 解析事务、Stop 后端口/PID/配置目录/mihomo 进程全部回收。

## 修订：分配制与取凭据审计

发布前无需兼容旧行为，不保留。

**问题**：§6 让所有登录用户都能列出全部档案。任何用户可以自建一个 Browser、绑上任意档案，再通过 `GET /api/browsers/:id/proxy-profile` 取到明文节点凭据——管理端详情接口的「仅 Admin」形同虚设。

**决定**：

1. **档案默认只有 Admin 可见**。新表 `proxy_profile_grants`（`profile_id`、`user_id`、`created_at`、`created_by`，迁移 `0018`）记录「档案分配给了谁」。档案或用户删除时分配随之删除。
2. **列表**：非 admin 只得到分配给自己的档案。
3. **绑定**：把 Browser 的 `proxyProfileId` 改成另一个档案时，调用方除了对 Browser 有 manage 权限，还必须是 admin 或已被分配该档案，否则 `403 proxy_profile_not_granted`。
4. **使用不看分配**：档案一旦绑在 Browser 上，对该 Browser 有 use 权限的人（owner、被分享者、共享池用户）都能通过 `…/proxy-profile` 拿到完整配置。客户端要在本机起代理内核，这是启动的前提，无法只给「使用权」而不给凭据。
5. **撤销分配不解绑**：已经绑定该档案的 Browser 保持绑定，仍可启动，保存其他配置（`proxyProfileId` 不变）也不受影响；但该用户看不到这个档案，不能再把它绑到别的 Browser，解绑之后也绑不回来。要让某个 Browser 停用该出口，由 Admin 解绑或换档案。
6. **取凭据必留痕**：`…/proxy-profile` 每次成功返回、`…/launch-secrets` 每次返回非空口令，都在返回前写一条 `browser_access_audit`（`action = proxy_credentials_read`：谁、何时、哪个 Browser、哪个档案）。写审计失败则请求失败。Admin「操作日志」可按该动作筛选。一次启动会读两次档案（解析启动配置 + 起内核），因此产生两条记录。
7. Admin 不受分配限制；不允许给 admin 建分配记录（降级后不应意外带着权限）。

**没有解决的**：被分配的用户、以及任何对已绑定 Browser 有 use 权限的人，仍然能拿到明文节点凭据并带走。分配制收窄的是「谁能拿到」，审计提供的是「事后能查到谁拿过」。彻底解决需要每人一份凭据（节点侧子账号）或自建中继，本轮不做，记为后续选项。

## 修订：检测与诊断

**问题**：内核文件校验失败、节点 Reality 握手超时，用户都只看到一句笼统提示（「代理内核启动后未能就绪」「无法经代理查询出口地区」），定位不了卡在哪一步。内核以 `stdio: 'ignore'` 启动，真正的原因（配置报错、dial 超时）随进程一起丢掉；geo 失败信息里只有 undici 的 `fetch failed`，CONNECT 502、连接重置等原因藏在 `cause` 里。

**决定**：

1. **内核日志进内存**：`startProxyCore` 改为管道读取 stdout / stderr，进程内环形缓冲最近 50 行（每行只留 `level` + `msg`，去掉 UUID 与 URL 凭据，不落盘）。`ProxyCoreHandle.logTail()` 随时可取；启动失败（`proxy_core_spawn_failed` / `proxy_core_start_failed`）的错误信息附最后 3 行，`ProxyCoreError.logTail` 带完整尾部。内核已就绪、但经它做 geo 查询失败时，`BrowserController` 也把内核最近日志拼进错误信息（`appendProxyCoreLogTail`）。
2. **报错带原因**：geo 每个 provider 的失败用 `describeErrorChain` 展开 `cause` 链。Desktop 对 `geo_lookup_failed`、`proxy_core_start_failed`、`proxy_core_spawn_failed` 三个码在本地化提示后附技术详情（去凭据、截断）；其余启动链错误码仍只显示文案。
3. **本机运行环境状态**（Desktop 设置面板）：打开设置时自动检测、可手动刷新。代理内核与 CloakBrowser 各走启动链同一套 lock 校验（`inspectProxyCoreBinary` / `inspectCloakBrowserBinary`），错误类带 `reason`，归为 正常（版本）/ 文件缺失 / 校验不一致 / 当前平台不支持，并按「哪个内核 + 什么原因」给出处理办法。CloakBrowser 未下载显示「待下载」（首次启动自动下载）。经 IPC `runtime:status`，类型在 shared `RuntimeEnvironmentStatus`。
4. **测试代理档案**（Desktop 配置面板，代理档案下拉旁）：core 档案临时起一个内核（目录 `.mb-proxy-core/test-<uuid>`，结束即回收），经节点并发访问三家探测地址（gstatic / Cloudflare / Apple 的 captive 检测地址），任一返回 HTTP 响应即算连通、取最先成功的耗时为延迟，再用该 Browser 的 geo 模板 + 兜底 provider 查出口 IP / 国家 / 时区；endpoint 档案跳过内核阶段。测试内核不归 BrowserManager 管，单独登记：应用退出、登出、切换服务器时停掉进行中的测试（`stopActiveProxyTests`），进程未经优雅关停直接退出时由 exit 钩子同步 kill，不留下无鉴权的本地代理端口。结果分四个阶段：内核文件 → 内核启动 → 连接节点 → 出口查询，失败报告卡在哪一步、错误码、详情与内核日志尾部。节点域名 DoH 预检失败归到「连接节点」。逻辑在 core `testBrowserProxyProfile`，类型在 shared `ProxyProfileTestResult`，经 IPC `browsers:proxy-test`。
5. **测试取凭据照常审计**：测试走启动同款 `GET /api/browsers/:id/proxy-profile`，带 `?purpose=test`，每次测试写一条 `proxy_credentials_read`，`details.purpose` 区分 `launch` / `test`（只进审计，不影响权限；Admin 操作日志对测试读取加「测试」标签）。因此只能测**已保存**的绑定档案；下拉里改了未保存时按钮禁用并提示先保存——不为测试新开一个按档案 id 取凭据的接口。
6. Admin 端不提供测试按钮：Worker 上跑不了本地内核，且 Admin 测出的出口不代表用户机器的网络。

**没有解决的**：三家探测地址若都被节点出口屏蔽，仍会报为「连接节点」失败（详情会列出每个地址的失败原因）。`purpose` 由客户端自报，只用于区分用途，不是安全边界。

## 修订：多协议、SOCKS5 认证与私有档案

**问题**：

1. API 白名单接受 vmess / trojan / ss / hysteria2，但 Admin 只能录 VLESS，运行时也只会生成 VLESS 出站——其余协议保存得进去、启动必失败。
2. 带账号口令的 SOCKS5（档案或 Browser 自定义代理）必定启动失败：Chromium 不支持 SOCKS5 认证，Playwright 直接抛 `Browser does not support socks5 proxy authentication`。
3. 用户自己买的节点只能找 Admin 建档案、再分配给自己，自助场景走不通；Browser 自定义代理也测不了。

**决定**：

1. **五种协议一套解析器**：`@mb-browser/shared` 的 `proxy-nodes.ts`（纯函数，Admin / API / core 共用）负责 VLESS、VMess（v2rayN base64 JSON）、Trojan、Shadowsocks（SIP002 / 旧式整段 base64；obfs、v2ray-plugin；只收 AEAD 与 2022 加密）、Hysteria2（`hysteria2://` / `hy2://`，端口跳跃、salamander 混淆、带宽）的分享链接解析与节点字段白名单（`normalizeProxyNode`），以及与 mihomo 出站之间的双向转换（`clashProxyToNode` / `proxyNodeToClash`）。API 存档前、core 起内核前各校验一次；传输层只收 tcp / ws / grpc，其它（h2、http 伪装、xhttp 等）明确拒绝而不是静默忽略。Admin 不再选协议，粘贴链接或单节点 YAML 后自动识别。
2. **带认证的 SOCKS5 经本地内核转换**：endpoint 档案或自定义代理只要是 `socks5://` / `socks5h://` / `socks://` 且带用户名或口令，就和 core 档案一样起一个 mihomo（上游为 `type: socks5` 出站），浏览器连本地 HTTP 端口（`socks5UpstreamForEndpoint`）。Desktop 启动、导出包启动、测试代理三条路径一致；没有内核文件时报 `proxy_core_binary_*`，不降级为直连。此时 bypass 列表不生效（流量全部交给内核）。HTTP(S) 代理与无认证 SOCKS 仍由浏览器直连代理。
3. **测试也覆盖自定义代理**：未绑定档案时，「测试」测该 Browser 已保存的自定义代理；口令经 `GET …/launch-secrets?purpose=test` 读取，同样写 `proxy_credentials_read` 审计并标 `purpose`。测试结果的 `profileId` / `profileName` 可为 `null`。
4. **私有档案**：`proxy_profiles.owner_user_id`（迁移 `0028`）。
   - 为空 = **团队档案**：Admin 维护，按分配可见（前一修订不变）。
   - 非空 = 该用户的**私有档案**：任何登录用户（含 admin）可在 Desktop 配置面板新建（链接或 HTTP/SOCKS5；`POST` 带 `scope: 'private'`，非 admin 缺省即私有，admin 缺省为团队档案），只有本人与 Admin 能列出、读详情、编辑、删除、绑定；**不参与分配**（`400 proxy_profile_private`），想给别人用应由 Admin 另建团队档案。
   - 每人最多 50 个（`409 proxy_profile_limit`）；试用账号受 `proxy_profiles` 功能开关约束（ADR-023）。
   - 用户删除时其私有档案级联删除，`browsers.proxy_profile_id` 随之置空。
   - 对非 admin，档案不存在与无权限一律 `404`（详情 / 编辑 / 删除）或 `403 proxy_profile_not_granted`（绑定），不透露档案 id 是否存在。
   - 使用不看归属（同前一修订第 4 条）：私有档案绑到 Browser 后，对该 Browser 有 use 权限的人（被分享者、共享池用户）启动时同样拿得到凭据。用户分享自己的 Browser，即等于把这条出口交给对方使用。
5. Admin 列表加「归属」列，私有档案不显示「分配」。

**没有解决的**：订阅导入、多节点 / 自动选优仍不做。传输层只覆盖 tcp / ws / grpc。真实节点各协议的出口验证需要人工跑 `proxy-profile-real-node.spec.ts`（`E2E_PROXY_LINK` 接受任一协议）；自动化覆盖为本机起 mihomo 入站的协议往返测试（`proxy-core.protocols.test.ts`，`MB_PROXY_CORE_IT_BIN` 开启）。

## 参考

- [ADR-002](./002-cloakbrowser-external-window.md) CloakBrowser 外置窗口 · [ADR-007](./007-browser-config.md) 代理/geo 配置 · [ADR-018](./018-browser-ownership-and-shared-pool.md) 权限面
- 现状实现：`packages/core/src/browser/resolve-launch-config.ts`、`apps/api/src/lib/browser-config.ts`、`packages/desktop/src/main/cloak-browser-launcher.ts`
- 上游内核文档：mihomo（Clash Meta）configuration / VLESS outbound