-- mb-browser D1 schema (final baseline: ADR-011 / ADR-012 / ADR-015 / ADR-017)
-- 0001 是唯一基线：sessions、refresh_tokens.session_id、app_logs、user_preferences、
-- 限流表与各项 seed 均已并入；后续 schema 变更请新增 0002+，不要改写本文件。
-- Fresh install only. Reset local D1 (apps/api/.wrangler/state/v3/d1) before applying
-- when upgrading from an older local database.

-- ---------------------------------------------------------------------------
-- Auth
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  nickname TEXT,
  avatar TEXT,
  role TEXT NOT NULL DEFAULT 'admin',
  permissions TEXT NOT NULL DEFAULT '["*:*:*"]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires_at ON refresh_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session_id ON refresh_tokens(session_id);

-- ADR-017: per-device / per-client sessions（无兼容层：旧 refresh token 无 session_id 直接失效）
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_type TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'client',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_user_client_machine
  ON sessions(user_id, client_type, machine_id);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO app_settings (key, value) VALUES ('token_ttl_seconds', '7200');

-- ---------------------------------------------------------------------------
-- Geo lookup templates (ADR-007)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS geo_lookup_templates (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  url TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  headers_json TEXT,
  field_map_json TEXT NOT NULL,
  locale_map_json TEXT,
  response_data_path TEXT,
  success_code_path TEXT,
  success_code_value TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_geo_lookup_templates_default
  ON geo_lookup_templates(is_default)
  WHERE is_default = 1;

INSERT OR IGNORE INTO geo_lookup_templates (
  id,
  name,
  is_default,
  url,
  method,
  headers_json,
  field_map_json,
  locale_map_json,
  response_data_path,
  success_code_path,
  success_code_value
) VALUES (
  'tpl-ipinfo-default',
  'ipinfo.io (default)',
  1,
  'https://ipinfo.io/json',
  'GET',
  NULL,
  '{"ip":"ip","timezone":"timezone","countryCode":"country","city":"city"}',
  '{"US":"en-US","GB":"en-GB","DE":"de-DE","FR":"fr-FR","JP":"ja-JP","CN":"zh-CN","KR":"ko-KR","TW":"zh-TW","HK":"zh-HK","SG":"en-SG","AU":"en-AU","CA":"en-CA","IN":"en-IN","BR":"pt-BR","MX":"es-MX","NL":"nl-NL","SE":"sv-SE","NO":"nb-NO","DK":"da-DK","FI":"fi-FI","IT":"it-IT","ES":"es-ES","RU":"ru-RU","PL":"pl-PL","TR":"tr-TR","TH":"th-TH","VN":"vi-VN","ID":"id-ID","MY":"ms-MY","PH":"en-PH"}',
  NULL,
  NULL,
  NULL
);


-- ---------------------------------------------------------------------------
-- Browser groups (ADR-009 schema; API TBD)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS browser_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browser_groups_sort
  ON browser_groups(sort_order, name);

-- ---------------------------------------------------------------------------
-- Browsers: metadata + launch config (ADR-007/008)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS browsers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  r2_prefix TEXT NOT NULL,
  notes TEXT,
  group_id TEXT REFERENCES browser_groups(id) ON DELETE SET NULL,
  user_agent TEXT,
  fingerprint_seed TEXT,
  proxy_server TEXT,
  proxy_username TEXT,
  proxy_password_enc TEXT,
  proxy_bypass TEXT,
  geo_mode TEXT NOT NULL DEFAULT 'auto_lookup',
  timezone TEXT,
  locale TEXT,
  geo_lookup_template_id TEXT REFERENCES geo_lookup_templates(id),
  geo_resolved_at TEXT,
  geo_resolved_ip TEXT,
  humanize INTEGER NOT NULL DEFAULT 0,
  viewport_json TEXT,
  config_version INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browsers_name ON browsers(name);
CREATE INDEX IF NOT EXISTS idx_browsers_group_id ON browsers(group_id);

-- ---------------------------------------------------------------------------
-- Runtime: instances, sync locks, sync log
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stopped',
  pid INTEGER,
  last_heartbeat_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_instances_browser_id ON instances(browser_id);
CREATE INDEX IF NOT EXISTS idx_instances_machine_id ON instances(machine_id);
CREATE INDEX IF NOT EXISTS idx_instances_platform ON instances(platform);

CREATE TABLE IF NOT EXISTS sync_locks (
  browser_id TEXT PRIMARY KEY NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  holder_instance_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_locks_expires_at ON sync_locks(expires_at);

CREATE TABLE IF NOT EXISTS sync_log (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sync_log_browser_id ON sync_log(browser_id);
CREATE INDEX IF NOT EXISTS idx_sync_log_created_at ON sync_log(created_at);

-- ---------------------------------------------------------------------------
-- Platform R2 credentials (ADR-004/008; not per-browser)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cloudflare_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  account_id TEXT NOT NULL,
  r2_bucket TEXT NOT NULL,
  r2_endpoint TEXT,
  r2_prefix TEXT NOT NULL DEFAULT 'browsers/',
  access_key_id TEXT NOT NULL DEFAULT '',
  secret_access_key TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  use_worker_proxy INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cloudflare_accounts_default ON cloudflare_accounts(is_default);

INSERT OR IGNORE INTO cloudflare_accounts (
  id, name, account_id, r2_bucket, r2_endpoint, r2_prefix,
  access_key_id, secret_access_key, is_default, use_worker_proxy, status
) VALUES (
  'local-default',
  'Local Dev (Worker proxy)',
  'local',
  'mb-browsers',
  NULL,
  'browsers/',
  '',
  '',
  1,
  1,
  'active'
);

-- ---------------------------------------------------------------------------
-- History snapshots (ADR-006/010)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS browser_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  size_bytes INTEGER,
  source_instance_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browser_snapshots_browser_created
  ON browser_snapshots(browser_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Browser config audit (ADR-007)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS browser_config_audit (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  username TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'browser_config_update',
  changed_fields_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  client TEXT,
  instance_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browser_config_audit_browser_created
  ON browser_config_audit(browser_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_browser_config_audit_browser_user_created
  ON browser_config_audit(browser_id, user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Tags + metadata audit (ADR-008)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS browser_tag_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browser_tag_definitions_active_sort
  ON browser_tag_definitions(is_active, sort_order, label);

CREATE TABLE IF NOT EXISTS browser_tag_assignments (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES browser_tag_definitions(id) ON DELETE CASCADE,
  PRIMARY KEY (browser_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_browser_tag_assignments_tag
  ON browser_tag_assignments(tag_id);

CREATE TABLE IF NOT EXISTS browser_metadata_audit (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  username TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'metadata_update',
  changed_fields_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  client TEXT,
  instance_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browser_metadata_audit_browser_created
  ON browser_metadata_audit(browser_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_browser_metadata_audit_browser_user_created
  ON browser_metadata_audit(browser_id, user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Default platform tags (ADR-008 / ADR-014)
-- ---------------------------------------------------------------------------

INSERT OR IGNORE INTO browser_tag_definitions (
  id,
  slug,
  label,
  color,
  sort_order,
  is_active
) VALUES
  ('tag-platform-mac', 'platform:mac', 'macOS', '#0071e3', 10, 1),
  ('tag-platform-win', 'platform:win', 'Windows', '#0078d4', 20, 1),
  ('tag-platform-linux', 'platform:linux', 'Linux', '#fcc624', 30, 1);

-- ---------------------------------------------------------------------------
-- Ops: rate limiting / lockouts + snapshot retention seed
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS login_lockouts (
  username TEXT PRIMARY KEY NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER
);

INSERT OR IGNORE INTO app_settings (key, value) VALUES ('snapshot_max_count', '20');

-- ---------------------------------------------------------------------------
-- Worker hot logs + monthly archives
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS app_logs (
  id TEXT PRIMARY KEY NOT NULL,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  name TEXT NOT NULL,
  msg TEXT NOT NULL,
  ctx_json TEXT,
  browser_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_app_logs_ts ON app_logs(ts);
CREATE INDEX IF NOT EXISTS idx_app_logs_level ON app_logs(level);
CREATE INDEX IF NOT EXISTS idx_app_logs_browser_id ON app_logs(browser_id);

INSERT OR IGNORE INTO app_settings (key, value) VALUES ('log_persist_levels', 'warn,error');

-- ---------------------------------------------------------------------------
-- User UI preferences (theme / locale / accent)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
