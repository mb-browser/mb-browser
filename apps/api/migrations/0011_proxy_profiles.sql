-- ADR-021：代理档案（endpoint = HTTP/SOCKS5；core = 本地内核翻译 VLESS 等）
-- 只追加；浏览器通过 proxy_profile_id 绑定，未绑定则沿用 legacy proxy_* 列。

CREATE TABLE IF NOT EXISTS proxy_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('endpoint', 'core')),
  -- 加密后的完整配置（endpoint: server/username/password/bypass；core: protocol + link）
  config_json_enc TEXT NOT NULL,
  -- 列表展示用（非密钥；server 内嵌 userinfo 已剥离/脱敏）
  display_server TEXT NULL,
  protocol TEXT NULL,
  has_secret INTEGER NOT NULL DEFAULT 0,
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_proxy_profiles_created_by ON proxy_profiles(created_by_user_id);

ALTER TABLE browsers ADD COLUMN proxy_profile_id TEXT NULL REFERENCES proxy_profiles(id) ON DELETE SET NULL;