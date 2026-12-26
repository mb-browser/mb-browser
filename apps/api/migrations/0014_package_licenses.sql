-- ADR-022：导出包的服务端许可与硬约束。
-- 浏览器数据仍完全本地；本表只保存许可、机器绑定、启动授权与审计元数据。
-- strict 模式每次启动预扣 1 次并返回 DEK；lease 模式一次预扣 N 次。
-- 只追加；0001 基线不变。

CREATE TABLE IF NOT EXISTS package_licenses (
  id TEXT PRIMARY KEY,
  -- 导出包的稳定标识（manifest.packageId）
  package_id TEXT NOT NULL UNIQUE,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  -- license key 只存 HMAC-SHA256 摘要；明文只在校验时短暂存在
  license_key_hash TEXT NOT NULL UNIQUE,
  -- NULL = 不限次数 / 不限期；两者都存在时任一满足即拒绝
  max_launches INTEGER NULL CHECK (max_launches IS NULL OR max_launches > 0),
  launch_count INTEGER NOT NULL DEFAULT 0 CHECK (launch_count >= 0),
  expires_at TEXT NULL,
  -- strict：每次启动联网预扣 1 次；lease：一次预扣 N 次、租约内离线扣减
  mode TEXT NOT NULL DEFAULT 'strict' CHECK (mode IN ('strict', 'lease')),
  -- 单次授权窗口：strict 默认 300 秒；lease 模式按配置
  lease_seconds INTEGER NOT NULL DEFAULT 300 CHECK (lease_seconds > 0),
  -- 每次授权预扣的次数：strict = 1；lease = N
  lease_launches INTEGER NOT NULL DEFAULT 1 CHECK (lease_launches > 0),
  bind_mode TEXT NOT NULL DEFAULT 'single' CHECK (bind_mode IN ('single', 'none')),
  -- single 模式首次激活绑定的机器哈希；NULL = 尚未绑定。重置机器时清空。
  bound_machine_hash TEXT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'exhausted', 'expired')),
  -- 服务端 KEK 包装后的 DEK；客户端永远拿不到裸 DEK 的持久副本
  wrapped_dek TEXT NOT NULL,
  dek_nonce TEXT NOT NULL,
  note TEXT NULL,
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  revoked_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_package_licenses_browser ON package_licenses(browser_id);
CREATE INDEX IF NOT EXISTS idx_package_licenses_status_expiry
  ON package_licenses(status, expires_at);

CREATE TABLE IF NOT EXISTS package_license_activations (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES package_licenses(id) ON DELETE CASCADE,
  -- 机器指纹哈希；不上传原始 MachineGuid / SMBIOS
  machine_hash TEXT NOT NULL,
  machine_label TEXT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (license_id, machine_hash)
);

CREATE INDEX IF NOT EXISTS idx_package_license_activations_license
  ON package_license_activations(license_id, status);

CREATE TABLE IF NOT EXISTS package_license_launches (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES package_licenses(id) ON DELETE CASCADE,
  activation_id TEXT NOT NULL REFERENCES package_license_activations(id) ON DELETE CASCADE,
  machine_hash TEXT NOT NULL,
  launches_granted INTEGER NOT NULL CHECK (launches_granted > 0),
  launch_count_after INTEGER NOT NULL CHECK (launch_count_after >= 0),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT NULL,
  user_agent TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_package_license_launches_license
  ON package_license_launches(license_id, issued_at);
CREATE INDEX IF NOT EXISTS idx_package_license_launches_activation
  ON package_license_launches(activation_id, issued_at);