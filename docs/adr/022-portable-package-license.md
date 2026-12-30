# ADR-022：导出包的服务端许可与硬约束

- **状态**：已接受
- **修订**：见文末「修订记录」（崩溃恢复持久性、服务端失败退次、恢复专用授权、activate 按 nonce 幂等、代理内核需求写进 manifest）
- **被修订**：无

## 背景

Desktop 支持把单个 Browser 导出为脱离云端的独立应用（Windows 先行）。导出物包含
Chromium profile、扩展、`storage-state.json`、冻结的启动配置与代理档案；它此后不再
参与同步、锁、心跳或接管。

导出物会交给外部用户。产品要求对它施加硬约束：最多启动 N 次、或到某个日期失效，
两者先到为准。仅靠客户端本地计数无法满足：外部用户控制机器，可以改文件、复制目录、
回拨时钟、直接运行包内 Chromium，或逆向启动器。

本 ADR 只解决“许可与硬约束”，不改变 Browser 数据模型；浏览器数据仍然完全本地。

## 决策

### 1. 信任根放在服务端

硬约束必须由服务端裁决。导出包启动时向许可服务申请一次“启动授权”；服务端在同一个
原子操作里完成：

- 校验 license 状态、有效期、剩余次数；
- 校验机器绑定；
- 扣减次数；
- 返回本次启动所需的 profile 解密密钥（DEK）。

服务端拒绝时，客户端拿不到 DEK，无法解密 profile。

### 2. 包体加密

- 导出时生成随机 256-bit DEK，用 AES-256-GCM 按文件加密 profile、扩展、
  `storage-state.json`、`launch/config.json` 等敏感载荷；
- 每个文件使用独立 nonce，AAD 绑定相对路径，防止文件互换；
- 运行期把载荷解密到临时工作目录，退出时重新加密并清理；
- 启动顺序为：
  1. **本地预检**：manifest、安装根、license key、机器指纹、加密索引、包内运行时、磁盘空间。不需要 DEK，失败不扣次数。
  2. **授权**：服务端扣 1 次并返回 DEK。
  3. **恢复**：用 DEK 把上次崩溃留下的明文回写为密文。
  4. **解密**。
  5. **解密后预检**：会话、launch 与代理配置。
  6. **启动浏览器**。

  崩溃恢复需要 DEK，所以排在授权之后。第 5、6 步失败仍会消耗本次次数（两步计数曾实现后回退，理由见文末「修订记录」）。授权被拒且原因是许可已耗尽 / 到期（`package_license_exhausted` / `package_license_expired`）时，若存在 `running` 的运行标记，客户端改申请一次 **恢复专用授权**（`purpose: 'recover'`，不计数、不能启动）只用来回写明文，随后以 `package_license_unusable_after_recovery` 结束——浏览器无法启动，但明文不会留盘。吊销不给恢复授权，明文留本机由人工处置。
- 运行标记带 `running` / `sealed` 阶段：先回写密文、标记 sealed，再清明文；sealed 状态的恢复只清理、不回写，避免把不完整明文当成权威状态删掉密文。
- 回写前确认 Chromium 进程已退出；回写的密文与索引刷盘之后才写 sealed 标记；运行标记内容不合法时失败关闭。详见文末「修订记录」。

包内不保存明文 DEK；DEK 由服务端用 `LICENSE_KEK` 包装后存 D1。

### 3. 启动授权模式

- **strict（默认）**：每次启动都联网授权，服务端按 1 次扣减并返回 DEK。DEK 只驻留
  内存，不落盘。离线无法启动。
- **lease（可选）**：服务端一次发放 N 次 / T 天的签名租约，客户端在租约内离线扣减；
  服务端按 N 次预扣，保证总次数不会超额。租约到期必须联网续租。

硬约束以 strict 为准。lease 的服务端契约与表结构已保留，但 v1 导出客户端尚未实现离线租约消费，导出入口会拒绝 lease；等客户端实现后再开放。

### 4. 计数与到期

- `max_launches`、`expires_at` 均可空；两者都存在时任一满足即拒绝；
- **签发即计数**：`activate` 在同一事务里写启动记录并以条件 `UPDATE` 原子扣减，不会超发；
- **恢复专用授权不计次**：`purpose: 'recover'` 只给「已成功启动过 ≥ 1 次（`launch_count > 0`）且已耗尽或到期」的许可，签发 `purpose: 'recover'`、`launchesGranted: 0` 的令牌，不产生启动记录、不改 `launch_count`；仍可用或从未启动过的许可拒绝（`package_license_recover_denied`），吊销拒绝（`package_license_revoked`）；只给在本机启动过的许可（本机或其旧算法指纹须有 `active` 激活记录，`single` 模式须仍有绑定），恢复路径不做新绑定；客户端的恢复请求主动携带旧指纹。依据见 §6.2「DEK 不轮换」；
- 到期判断使用服务端时间；strict 模式下客户端时钟不参与授权；
- lease 模式下租约 `expires_at` 取 `min(now + lease_ttl, license.expires_at)`，把时钟
  回拨的影响限制在租约窗口内。

### 5. 机器绑定与 license key

- license key 为 32 字节随机值，只返回一次；服务端存 HMAC-SHA256 摘要；
- 默认 `bind_mode = single`：首次激活绑定机器指纹，之后必须一致；
- 机器指纹优先使用 Windows `MachineGuid`，缺失时依次回退 SMBIOS UUID / 系统盘序列号；只上传哈希，不上传原始值；
  - 此前注册表路径的反斜杠未转义，`reg.exe` 必然失败，实际一直使用 SMBIOS UUID。修复后，Windows 指纹从 SMBIOS 变为 MachineGuid。**迁移**：激活请求可带 `legacyMachineHashes`（本机按旧算法的指纹哈希，最多 4 个）；绑定值命中其中之一时，服务端在同一条条件 UPDATE 里改绑到新指纹。客户端只在收到 `machine_mismatch` 后才计算并重试一次。这不引入新的信任假设（机器绑定本来就是客户端自报，见下文设计边界）。该字段在旧壳淘汰后移除。
- Admin 可吊销 license、重置机器绑定、查看激活与启动记录；
- license key 内嵌在导出包中，便于接收方直接启动；机器绑定与服务端计数负责约束共享。

### 6. 授权令牌

服务端返回 ECDSA P-256 签名的启动令牌，包含 `licenseId`、`packageId`、`machineHash`、
本次授权次数、剩余次数、license 到期时间、租约到期时间、服务端时间。客户端内置公钥
校验，用于展示与 lease 模式下的离线判断；strict 模式仍以服务端返回 DEK 为最终授权。

令牌载荷可选 `purpose: 'launch' | 'recover'`：正常启动令牌**不带**该字段（载荷与既有格式一致）；恢复专用令牌带 `purpose: 'recover'` 且 `launchesGranted = 0`。客户端校验规则：`purpose` 只接受缺省 / `'launch'` / `'recover'`；`recover` 要求 `launchesGranted === 0`、跳过 license 到期检查（租约检查保留），普通令牌要求 `launchesGranted > 0`。客户端以 `claims.purpose === 'recover'` 判定 `recoveryOnly`，此类令牌绝不允许启动浏览器。

### 6.1 壳的信任根

- 许可公钥与许可服务 origin 都在**构建期注入**（`MB_PACKAGE_LICENSE_PUBLIC_KEY` / `MB_PACKAGE_LICENSE_SERVER_ORIGIN`）。打包后（`app.isPackaged`）运行时一律忽略同名环境变量，也不接受 `MB_PACKAGE_ROOT`。
- manifest 中的 `license.serverUrl` 是包内未认证的明文，必须与注入的 origin **同源**，否则拒绝启动（`license_server_not_allowed`）。打包构建缺少注入的 origin 时同样拒绝（fail closed）。
- 否则用户可抓下一次合法响应，把 manifest 指向本地假服务、用自己的公钥验签，从而绕过次数、到期与吊销。

### 6.2 设计边界（已接受的取舍，不是缺陷）

- **DEK 不轮换**：成功启动过一次的用户，原则上可以离线保存 DEK 并解密 profile。这与「运行期明文可被拷走」等价。
- **机器绑定是客户端自报**：指纹哈希由客户端计算上传，改客户端即可伪造。它用于约束随手共享，不是硬件级保证。
- **吊销不影响已运行的实例**：吊销只拒绝之后的授权，正在运行的浏览器不会被中止。

### 7. 数据边界

许可服务只接收：license key、`packageId`、机器指纹哈希、机器标签、客户端版本、IP、
User-Agent。不上传 profile、Cookie、浏览记录、代理密钥或任何 Browser 内容。

## 后果

### 正面

- 次数与到期由服务端原子裁决，外部用户无法通过改本地文件、回拨时钟或复制目录绕过；
- profile 加密后，直接运行包内 Chromium 无法读取数据；
- 吊销、机器重置、使用审计都有服务端记录；
- Browser 数据仍完全本地，符合“导出后与同步链路断离”。

### 负面

- strict 模式每次启动必须联网；无网络不可用；
- 运行期 profile 必然以明文存在，无法阻止有权限的用户在会话中拷走数据；
- 服务端持有 DEK，许可服务成为可用性与安全性的单点；
- 解密/重加密大 profile 有启动与退出开销，需要崩溃恢复；
- 许可服务需要独立的密钥管理（`LICENSE_KEK`、签名私钥）与公网稳定性。

## 曾考虑的替代方案

- **纯离线本地计数**：实现简单，但改文件、复制目录、回拨时钟、直接运行 Chromium 都能
  绕过；只能作为“防误用”，不满足外部用户的硬约束。
- **硬件加密狗 / TPM 封印**：可减少对服务端计数的依赖，但 Windows 外部用户硬件不可控，
  发放与售后成本高；仍无法解决可信时间。
- **每次启动在线但不加密 profile**：次数可控，但用户可直接运行包内 Chromium 使用数据，
  限制失去意义。
- **完全在线、不落地 profile**：需要远程浏览器或流式渲染，产品形态完全不同。

## 修订记录

### activate 按 nonce 幂等（网络重试）

- **同一 nonce 只扣一次（§4）**：启动记录新增 `request_nonce`，`(license_id, request_nonce)` 部分唯一索引（迁移 `0023`）。已有该 nonce 的启动记录时，按记录重新签发同一张令牌（同一 `jti`；次数上限与许可到期时间取签发时的快照，迁移 `0024`，`0025` 回填旧记录），不再扣次；这一步在可用性检查之前，首个请求用掉最后一次时重试仍能拿到令牌。许可已吊销返回 `403 package_license_revoked`，包不匹配返回 403；此外重放只限发起它的机器、原租约有效期内、绑定与激活仍有效，否则返回 `409 package_license_nonce_reused`，客户端换新 nonce 按一次新的启动申请（计次，只换一次）。同一 nonce 的并发请求靠只针对 nonce 唯一索引的 `ON CONFLICT ... DO NOTHING` + 按记录存在扣次保证只扣一次；重放签好令牌后给记录打 `replayed_at`，首个请求之后失败的退次会跳过已重放的记录（令牌已交付）；标记不到（记录已被退次删掉）则丢弃重放的令牌、按新请求扣次。
- **客户端重试**：`activate` 遇到网络错误、单次超时（缺省 15s，standalone 8s）、`408/429/502/503/504`、响应体传输中断时用同一个 body（同一 nonce）退避重试；业务拒绝不重试。每次申请有总时限（缺省 120s，standalone 45s），到时按连不上许可服务报错；带旧指纹的重试与崩溃恢复授权是各自独立的申请，各有一份时限（它们都要先收到服务端的业务拒绝才会发生）。「签发即计数」不变：成功交付令牌后客户端侧的失败仍消耗次数。

### 恢复专用授权；两步计数回退

- **两步计数（§4，已回退）**：曾改为 `activate` 登记 pending、浏览器拉起后 `/confirm` 才计数，后回退为签发即计数（收益小、引入并发超发、撤销完全信任客户端）。迁移 `0020` 加的列与索引由 `0022` 删除。
- **恢复路径不做新绑定**：恢复只给本机已有 `active` 激活记录的许可，`single` 模式须仍有绑定；管理员重置绑定后的新机器拿不到 DEK。
- **恢复专用授权（§2、§4、§6）**：新增 `purpose: 'recover'`。只有「已成功启动过 ≥ 1 次且已耗尽或到期」的许可能拿到恢复令牌；不计数、不产生启动记录、不能启动浏览器；吊销与从未启动过的许可一律拒绝（`package_license_recover_denied` / `package_license_revoked`）。客户端在正常 `activate` 因耗尽/到期被拒且存在 `running` 运行标记时，用它回写崩溃残留明文后以 `package_license_unusable_after_recovery` 结束。

### 崩溃恢复持久性、失败关闭与退次

以下修订不保留对旧格式与旧行为的兼容。

- **回写的持久性**：§2「先回写密文、标记 sealed，再清明文」补上落盘要求——本次改写的 `.enc`（fsync 后 rename）、它们所在的目录、加密索引都刷盘之后，才写 sealed 标记；标记本身也是 fsync 后 rename。否则在无日志的可移动介质上断电，可能出现明文已删而密文未落盘。
- **运行标记失败关闭**：标记存在但内容不是 `running` / `sealed` 之一（空文件、半截 JSON、没有 `phase`）时，启动在授权之前失败（`package_recovery_failed`），密文、索引、明文都不动。原先「无法解析按 running 处理」会对可能残缺的明文回写，并删掉缺失文件的密文。没有 `phase` 的旧格式标记不再接受。
- **回写前确认进程退出**：`context.close()` 返回不代表 Chromium 已退出。回写与清理之前，壳等待使用该 profile 目录的进程退出，超时则终止，复查仍有进程时不回写也不清理（`package_browser_still_running`），留给下次启动恢复。下次启动的本地预检（授权之前）在有运行标记时做同样的检查。实现复用 Desktop Stop 路径的进程等待与终止。
- **服务端失败不消耗次数**：§1 的「同一个原子操作」细化为——只依赖服务端密钥的步骤（导入签名私钥、用 KEK 解包 DEK）先于机器绑定与扣次；扣次与启动记录在一个事务里；之后的步骤失败时补偿退回本次扣减，因本次扣减变为 `exhausted` 的许可改回 `active`（期间被吊销的保持吊销）。§4「计数在签发授权时扣减」不变：服务端成功交付授权之后，客户端侧的失败仍消耗次数。
- **指纹来源不回落到瞬时失败**：§5 的「缺失时依次回退」限定为来源**确实不存在**。查询命令起不来、超时或被终止时重试，仍失败则报 `fingerprint_unavailable` 并拒绝启动，不使用下一个来源。
- **隔离的 Cookies 随密文保留**：导出包运行期的明文在退出时整目录删除，`.mb-cookie-quarantine` 若不进密文即永久丢失。包内 payload 现在包含该目录，只保留最近一次隔离的那一份。导出时仍不带源机的隔离目录；云端同步的排除规则不变。
- **许可密钥未配置**：签发与激活返回 503 `server_misconfigured`，不再是未分类的 500。
- **代理内核需求写进 manifest**：启动配置是加密的，授权之前看不到包要不要代理内核，过去「需要内核却没随带」要到授权之后才报 `package_proxy_core_missing`，白扣一次。manifest 新增不含密钥的 `requirements.proxyCore`（导出时按与启动相同的规则算出：core 档案或带认证的 SOCKS5），启动预检在授权之前据此拦截；组装脚本据此要求 `--mihomo`，并且总是要求 `--chromium`。缺省按 `false` 读取。
- **按目标重置机器**：`reset-machine` 带 `activationId` / `machineHash` 而没有命中任何激活时返回 404、不修改；只有命中的是当前绑定的机器才清空绑定。

## 参考

- [ADR-016](./016-cross-os-portable-auth.md) 跨 OS 登录与 storageState
- [ADR-020](./020-browser-extension-persistence.md) 扩展内容寻址与物化
- [ADR-021](./021-proxy-core-and-leak-hardening.md) 本地代理内核
- [ARCHITECTURE.md](../../ARCHITECTURE.md) 分层与数据布局
- `apps/api/migrations/0014_package_licenses.sql`