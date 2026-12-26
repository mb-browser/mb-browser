# ADR-016：跨 OS 登录靠 portable storageState，不靠密文 Cookies

- **状态**：已接受
- **修订**：无
- **被修订**：无

## 背景

Chromium `Default/Cookies` 经 `OSCrypt` 按平台加密（macOS Keychain / Linux libsecret·`peanuts`）。增量 sync 可以原样同步该文件，但目标 OS **无法解密**，表现为「标签能恢复、站点要重新登录」。

Playwright `context.storageState()` 导出的是明文 Cookie JSON，本仓库已有周期/关窗上传到 R2 `storage-state.json`，但启动时只要本地已有 profile 就**不再下载/注入**。

## 决策

1. **跨 OS 登录权威源**为云端 `storage-state.json`，不是 profile 内密文 Cookies。
2. 本地戳记 `.mb-cookie-platform` 记录「当前 Cookie 库所属 OS」：
   - 戳记平台 ≠ 本机 → 隔离密文 Cookie 文件到 `.mb-cookie-quarantine/`，再下载 storageState，经 launch `storageState` + `addCookies` 注入。
   - 无戳记但有云端 storageState → 软注入（不 quarantine），便于升级迁移。
   - 同平台 → 继续用本地 Cookies。
3. 启动成功后写回本机平台戳记；quarantine 目录不进 sync。
4. **Clone** 时复制源 Browser 的 `storage-state.json`（若存在），否则 Linux Clone 只有密文 Cookies、仍无法恢复登录。
5. UI 在成功注入时提示：已尝试恢复；Cloudflare 等仍可能因指纹变化要求再登。

不采用：目标机用源 OS 密钥解密再重加密；也不把「同 id 跨主版本 Sessions」当作可支持路径（见跨 OS Clone + Chromium 主版本护栏）。

## 后果

### 正面

- 跨 OS 有可测、可控的登录恢复路径，复用现有 R2 对象。
- 密文 Cookie 冲突被 quarantine 隔离，降低「注入了仍像没登」的概率。

### 负面

- 依赖关窗前/周期上传 storageState；仅关窗且未到周期时可能偏旧。
- localStorage / IndexedDB 等不全在 storageState 内；站点风控与指纹变化仍可能要再登。

## 曾考虑的替代方案

- 自管加密 Cookie 包：与 storageState 能力重叠，多一条编解码失败面。
- 产品接受各 OS 各登一次：体验不满足。

## 参考

- [ADR-006](./006-incremental-browser-sync.md) 增量 sync
- [ADR-014](./014-browser-clone-unique-id.md) Clone 唯一 id
