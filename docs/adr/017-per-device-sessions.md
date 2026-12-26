# ADR-017：每设备 / 每客户端独立会话

- **状态**：已接受
- **关联**：[ADR-005](./005-jwt-only-auth.md)

## 背景

当前鉴权使用 `users.session_version` 做**全局单会话**：任一端重新登录都会递增版本号，使其它端旧 token 立即失效。

实际后果：

- Desktop 与 CLI 不能同时使用；
- 同一账号在多台设备登录会互相踢下线；
- 调试与日常运维需要反复登录。

发布前无需兼容旧数据，本地 D1 可重置，因此不做兼容层，直接采用目标模型。

## 决策

1. **新增 `sessions` 表**，一条记录代表一个「客户端实例会话」：

   ```text
   id, user_id, client_type, machine_id, audience,
   created_at, last_seen_at, expires_at, revoked_at
   ```

2. **会话键**为 `client_type:machine_id`：

   | 客户端 | clientType | machineId |
   |--------|------------|-----------|
   | Desktop | `desktop` | `settings.machineId` |
   | CLI | `cli` | 同一 settings 文件 |
   | Admin Web | `admin` | localStorage 持久 UUID |
   | 其它 REST | `api` | 请求方自报，缺省 `unknown` |

   - 同一会话键的新登录**替换**旧会话；
   - 不同会话键互不影响（解决 Desktop + CLI、多设备互踢）。

3. **JWT 使用 `sid`**：access/refresh claims 去掉全局 `sv`，改为 session id；中间件校验 `sessions` 行未撤销且未过期。

4. **Refresh token 绑定 session**：`refresh_tokens` 增加 `session_id`；刷新只在当前 session 内轮换，不修改全局版本。

5. **登出只撤销当前 session**；改密、禁用用户、删除用户撤销该用户**全部** session。

6. **旧 token 全部失效**：不做迁移，本地 D1 重置后重新登录。

7. `users.session_version` 停止使用，并在后续 schema squash 时删除。

## 后果

### 正面

- Desktop、CLI、多设备可以并行，符合实际工作流。
- 会话可单独撤销，安全边界更清晰。
- 鉴权模型从“用户级开关”变为“会话级记录”，后续可扩展设备列表 / 下线其它设备。

### 负面

- 所有客户端必须携带 `clientType` 与 `machineId`；旧 token 作废。
- 每次请求多一次 session 校验；`last_seen_at` 需要节流更新。
- Admin Web 需要持久 client id（localStorage）。

## 曾考虑的替代方案

- **限制每用户 N 个 session**：实现简单，但仍会随机互踢，且无法表达“Desktop 与 CLI 各自一个”。
- **为每个端创建子账号**：不改鉴权，但增加管理负担，破坏“一个用户多端”的产品语义。
- **保持全局单会话**：安全但已被实际工作流证明不可用。

## 修订：滑动续期与 refresh 重放检测

原决策中 access / refresh / session 三者 TTL 相同，`sessions.expires_at` 只在登录时写一次。结果是登录满 TTL（默认 2 小时）后即使持续 refresh 也一律 401，Desktop 长时间运行中途被踢。另外 refresh 轮换的「查、删、插」三步不是原子的，重放已轮换的 token 也只返回 401。修订如下：

1. **滑动续期 + 绝对上限**：refresh 成功时 `expires_at = min(now + tokenTtl, created_at + sessionMaxAge)`。`sessionMaxAge` 是新增的 app setting `session_max_age_seconds`，默认 30 天，限幅 1–365 天，可在 Admin「会话与令牌」设置。超过绝对上限时 refresh 返回 `401 session_expired`，必须重新登录。
2. **refresh 一次性 + 重放检测**：消费是带条件的单条 `UPDATE refresh_tokens SET rotated_at = now WHERE ... AND rotated_at IS NULL RETURNING`，并发只有一次成功。行保留为墓碑（迁移 `0016`）：
   - 10 秒宽限期内再次出现，视为同一客户端并发，只拒绝；
   - 之后再出现，或库中已无该行（签名仍有效），视为重放：撤销整个会话，记 `auth.refresh.replay`。
   - 墓碑在过期后随下一次签发清理。
   - 客户端必须串行 refresh：core 有进程内 single-flight；Desktop 单实例锁保证跨进程；CLI 用独立会话文件，不与 Desktop 共用同一个 refresh token。
3. **登出凭 access token**：`POST /logout` 撤销 JWT 中的 `sid`，不再要求 body 带 refresh token。Desktop、Admin、CLI 登出都会先调用它，失败不阻塞本地清理。
4. **登录限流不锁真实用户**：失败锁定键改为 (用户名, 客户端 IP)；按用户名的全局计数只告警。refresh 限流移到验签之后、按会话计数。详见 [security.md](../security.md)。
5. **畸形 JWT 返回 401**，不再 500。

## 修订：refresh 校验前移与宽限期重签

上一修订第 2 条的实现先消费 token（写 `rotated_at`），之后才校验会话、audience、用户状态并签发；宽限期内的重复使用只返回 401。结果是：消费之后任一步失败，或 200 响应在网络上丢失，客户端手里只剩一个已消费的旧 token——10 秒内重试得 401，10 秒后重试被判重放并撤销会话。网络抖动一次就会把用户踢下线。修订如下：

1. **校验前移**：会话有效、audience 匹配、用户存在且未禁用、Admin 角色，全部在消费之前完成。被这些校验拒绝的请求不消费 token。
2. **签发失败撤回消费**：消费之后的签发若抛错，把这一行的 `rotated_at` 置回 `NULL` 再向上抛，旧 token 仍可重试。
3. **宽限期内重新签发**：`rotated_at` 之后 10 秒（`REFRESH_REUSE_GRACE_SECONDS`）内用同一个旧 token 再次请求，不再返回 401，而是为同一会话再签发一对 token。`rotated_at` 不更新，宽限期从第一次消费起算，不会被重试续长。宽限期之外，或库中已无该行，仍按重放处理并撤销整个会话。

**安全取舍**：宽限期内持有旧 token 的任何一方（包括窃取者）都能再换出一对有效 token，窗口为 10 秒；每次重新签发仍受按会话 30 次/分钟的限流约束。窗口之外，任何旧 token 的复用仍会撤销整个会话，窃取者与合法客户端同时失效，这一检测能力没有变化。这是用一个很小的窗口换取对网络抖动的容忍。

**对并发的影响**：同一客户端并发两次 refresh，现在两次都成功并各自拿到一对 token（原先是一成功一 401）；token 行仍只被消费一次。客户端仍应串行 refresh，只保存最后写入的那一对。

## 参考

- [ADR-005](./005-jwt-only-auth.md)
