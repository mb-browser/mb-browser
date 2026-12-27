-- ADR-025：PostgreSQL 基线 schema，等价于 SQLite 迁移 0001–0026 全部应用后的结果。
-- 由 SQLite 最终 schema 机械翻译：INTEGER → BIGINT（epoch 毫秒等超出 int4），
-- DEFAULT datetime('now') → 同格式的 UTC 文本（'YYYY-MM-DD HH:MM:SS'）；时间列仍为 TEXT、布尔仍为 0/1。
-- 表按外键依赖排序。之后的迁移与 migrations/ 成对新增，编号一致。

CREATE TABLE browser_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  sort_order BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE geo_lookup_templates (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  is_default BIGINT NOT NULL DEFAULT 0,
  url TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  headers_json TEXT,
  field_map_json TEXT NOT NULL,
  locale_map_json TEXT,
  response_data_path TEXT,
  success_code_path TEXT,
  success_code_value TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  nickname TEXT,
  avatar TEXT,
  role TEXT NOT NULL DEFAULT 'admin',
  permissions TEXT NOT NULL DEFAULT '["*:*:*"]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
, trial_expires_at TEXT);

CREATE TABLE proxy_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('endpoint', 'core')),
  -- 加密后的完整配置（endpoint: server/username/password/bypass；core: protocol + link）
  config_json_enc TEXT NOT NULL,
  -- 列表展示用（非密钥；server 内嵌 userinfo 已剥离/脱敏）
  display_server TEXT NULL,
  protocol TEXT NULL,
  has_secret BIGINT NOT NULL DEFAULT 0,
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE browsers (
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
  humanize BIGINT NOT NULL DEFAULT 0,
  viewport_json TEXT,
  config_version BIGINT NOT NULL DEFAULT 1,
  created_by_user_id TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
, owner_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL, proxy_profile_id TEXT NULL REFERENCES proxy_profiles(id) ON DELETE SET NULL);

CREATE TABLE admin_messages (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL,
  from_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  from_username TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  resolved_at TEXT,
  resolved_by_user_id TEXT NULL
, read_at TEXT NULL, read_by_user_id TEXT NULL, reply_body TEXT NULL, replied_at TEXT NULL, replied_by_user_id TEXT NULL, user_read_at TEXT NULL);

CREATE TABLE app_logs (
  id TEXT PRIMARY KEY NOT NULL,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  name TEXT NOT NULL,
  msg TEXT NOT NULL,
  ctx_json TEXT,
  browser_id TEXT,
  created_at TEXT NOT NULL
, event TEXT, trace_id TEXT, user_id TEXT, instance_id TEXT, route TEXT, status BIGINT, duration_ms BIGINT, err_json TEXT, archived_at TEXT);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE "browser_access_audit" (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_username TEXT NOT NULL DEFAULT '',
  from_user_id TEXT NULL,
  from_username TEXT NULL,
  to_user_id TEXT NULL,
  to_username TEXT NULL,
  details_json TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE "browser_config_audit" (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'browser_config_update',
  changed_fields_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  client TEXT,
  instance_id TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE browser_extensions (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  original_sha256 TEXT NOT NULL,
  public_key_b64 TEXT,
  chromium_extension_id TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL, permissions_json TEXT NOT NULL DEFAULT '[]', optional_permissions_json TEXT NOT NULL DEFAULT '[]', host_permissions_json TEXT NOT NULL DEFAULT '[]', content_script_matches_json TEXT NOT NULL DEFAULT '[]', risk_flags_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE (browser_id, sha256)
);

CREATE TABLE "browser_metadata_audit" (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'metadata_update',
  changed_fields_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  client TEXT,
  instance_id TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE browser_shares (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  PRIMARY KEY (browser_id, user_id)
);

CREATE TABLE browser_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  size_bytes BIGINT,
  source_instance_id TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE browser_tag_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  color TEXT,
  sort_order BIGINT NOT NULL DEFAULT 0,
  is_active BIGINT NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE browser_tag_assignments (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES browser_tag_definitions(id) ON DELETE CASCADE,
  PRIMARY KEY (browser_id, tag_id)
);

CREATE TABLE cloudflare_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  account_id TEXT NOT NULL,
  r2_bucket TEXT NOT NULL,
  r2_endpoint TEXT,
  r2_prefix TEXT NOT NULL DEFAULT 'browsers/',
  access_key_id TEXT NOT NULL DEFAULT '',
  secret_access_key TEXT NOT NULL DEFAULT '',
  is_default BIGINT NOT NULL DEFAULT 0,
  use_worker_proxy BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE instances (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stopped',
  pid BIGINT,
  last_heartbeat_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
, user_id TEXT);

CREATE TABLE login_lockouts (
  username TEXT PRIMARY KEY NOT NULL,
  fail_count BIGINT NOT NULL DEFAULT 0,
  locked_until BIGINT
, window_started_at BIGINT);

CREATE TABLE oauth_flows (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('state', 'code')),
  provider TEXT NOT NULL,
  client TEXT NOT NULL CHECK (client IN ('desktop', 'admin')),
  intent TEXT NOT NULL CHECK (intent IN ('login', 'link')),
  redirect_uri TEXT NOT NULL,
  client_state TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  -- 服务端与提供方之间的 PKCE verifier 与回调地址（仅 state 行）
  provider_verifier TEXT,
  callback_uri TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  -- intent='link' 的 code 行：待绑定的身份（JSON：id / login / avatarUrl）
  identity_json TEXT,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE package_licenses (
  id TEXT PRIMARY KEY,
  -- 导出包的稳定标识（manifest.packageId）
  package_id TEXT NOT NULL UNIQUE,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  -- license key 只存 HMAC-SHA256 摘要；明文只在校验时短暂存在
  license_key_hash TEXT NOT NULL UNIQUE,
  -- NULL = 不限次数 / 不限期；两者都存在时任一满足即拒绝
  max_launches BIGINT NULL CHECK (max_launches IS NULL OR max_launches > 0),
  launch_count BIGINT NOT NULL DEFAULT 0 CHECK (launch_count >= 0),
  expires_at TEXT NULL,
  -- strict：每次启动联网预扣 1 次；lease：一次预扣 N 次、租约内离线扣减
  mode TEXT NOT NULL DEFAULT 'strict' CHECK (mode IN ('strict', 'lease')),
  -- 单次授权窗口：strict 默认 300 秒；lease 模式按配置
  lease_seconds BIGINT NOT NULL DEFAULT 300 CHECK (lease_seconds > 0),
  -- 每次授权预扣的次数：strict = 1；lease = N
  lease_launches BIGINT NOT NULL DEFAULT 1 CHECK (lease_launches > 0),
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
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE package_license_activations (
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

CREATE TABLE package_license_launches (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES package_licenses(id) ON DELETE CASCADE,
  activation_id TEXT NOT NULL REFERENCES package_license_activations(id) ON DELETE CASCADE,
  machine_hash TEXT NOT NULL,
  launches_granted BIGINT NOT NULL CHECK (launches_granted > 0),
  launch_count_after BIGINT NOT NULL CHECK (launch_count_after >= 0),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT NULL,
  user_agent TEXT NULL
, request_nonce TEXT NULL, max_launches_at_issue BIGINT NULL, license_expires_at_at_issue TEXT NULL, replayed_at TEXT NULL);

CREATE TABLE proxy_profile_grants (
  profile_id TEXT NOT NULL REFERENCES proxy_profiles(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  created_by TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (profile_id, user_id)
);

CREATE TABLE rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  window_started_at BIGINT NOT NULL,
  count BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE refresh_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
, rotated_at TEXT);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_type TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'client',
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  last_seen_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE sync_lock_revocations (
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  action TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY (browser_id, instance_id)
);

CREATE TABLE sync_locks (
  browser_id TEXT PRIMARY KEY NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  holder_instance_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  expires_at TEXT NOT NULL
, holder_user_id TEXT, renewed_at TEXT);

CREATE TABLE "sync_log" (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NULL REFERENCES browsers(id) ON DELETE SET NULL,
  browser_name TEXT NOT NULL DEFAULT '',
  instance_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE takeover_requests (
  id TEXT PRIMARY KEY NOT NULL,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  from_instance_id TEXT NOT NULL,
  to_instance_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested',
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  decided_at TEXT
, forced BIGINT NOT NULL DEFAULT 0, force_reason TEXT);

CREATE TABLE user_identities (
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  last_login_at TEXT,
  PRIMARY KEY (provider, provider_user_id)
);

CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX idx_admin_messages_from_user
  ON admin_messages(from_user_id, created_at DESC);
CREATE INDEX idx_admin_messages_status
  ON admin_messages(status, created_at);
CREATE INDEX idx_app_logs_browser_id ON app_logs(browser_id);
CREATE INDEX idx_app_logs_event ON app_logs(event);
CREATE INDEX idx_app_logs_level ON app_logs(level);
CREATE INDEX idx_app_logs_trace_id ON app_logs(trace_id);
CREATE INDEX idx_app_logs_ts ON app_logs(ts);
CREATE INDEX idx_app_logs_unarchived_ts ON app_logs(ts) WHERE archived_at IS NULL;
CREATE INDEX idx_app_logs_user_id ON app_logs(user_id);
CREATE INDEX idx_browser_access_audit_browser
  ON browser_access_audit(browser_id, created_at);
CREATE INDEX idx_browser_access_audit_created
  ON browser_access_audit(created_at);
CREATE INDEX idx_browser_config_audit_browser_created
  ON browser_config_audit(browser_id, created_at DESC);
CREATE INDEX idx_browser_config_audit_browser_user_created
  ON browser_config_audit(browser_id, user_id, created_at DESC);
CREATE INDEX idx_browser_config_audit_created
  ON browser_config_audit(created_at);
CREATE INDEX idx_browser_extensions_browser_id ON browser_extensions(browser_id);
CREATE INDEX idx_browser_extensions_original_sha ON browser_extensions(original_sha256);
CREATE INDEX idx_browser_groups_sort
  ON browser_groups(sort_order, name);
CREATE INDEX idx_browser_metadata_audit_browser_created
  ON browser_metadata_audit(browser_id, created_at DESC);
CREATE INDEX idx_browser_metadata_audit_browser_user_created
  ON browser_metadata_audit(browser_id, user_id, created_at DESC);
CREATE INDEX idx_browser_metadata_audit_created
  ON browser_metadata_audit(created_at);
CREATE INDEX idx_browser_shares_user_id ON browser_shares(user_id);
CREATE INDEX idx_browser_snapshots_browser_created
  ON browser_snapshots(browser_id, created_at DESC);
CREATE INDEX idx_browser_tag_assignments_tag
  ON browser_tag_assignments(tag_id);
CREATE INDEX idx_browser_tag_definitions_active_sort
  ON browser_tag_definitions(is_active, sort_order, label);
CREATE INDEX idx_browsers_group_id ON browsers(group_id);
CREATE INDEX idx_browsers_name ON browsers(name);
CREATE INDEX idx_browsers_owner_user_id ON browsers(owner_user_id);
CREATE INDEX idx_cloudflare_accounts_default ON cloudflare_accounts(is_default);
CREATE UNIQUE INDEX idx_geo_lookup_templates_default
  ON geo_lookup_templates(is_default)
  WHERE is_default = 1;
CREATE INDEX idx_instances_browser_id ON instances(browser_id);
CREATE INDEX idx_instances_machine_id ON instances(machine_id);
CREATE INDEX idx_instances_platform ON instances(platform);
CREATE INDEX idx_oauth_flows_expires_at ON oauth_flows(expires_at);
CREATE INDEX idx_package_license_activations_license
  ON package_license_activations(license_id, status);
CREATE INDEX idx_package_license_launches_activation
  ON package_license_launches(activation_id, issued_at);
CREATE INDEX idx_package_license_launches_license
  ON package_license_launches(license_id, issued_at);
CREATE UNIQUE INDEX idx_package_license_launches_request_nonce
  ON package_license_launches(license_id, request_nonce)
  WHERE request_nonce IS NOT NULL;
CREATE INDEX idx_package_licenses_browser ON package_licenses(browser_id);
CREATE INDEX idx_package_licenses_status_expiry
  ON package_licenses(status, expires_at);
CREATE INDEX idx_proxy_profile_grants_user ON proxy_profile_grants(user_id);
CREATE INDEX idx_proxy_profiles_created_by ON proxy_profiles(created_by_user_id);
CREATE INDEX idx_refresh_tokens_expires_at ON refresh_tokens(expires_at);
CREATE INDEX idx_refresh_tokens_session_id ON refresh_tokens(session_id);
CREATE INDEX idx_refresh_tokens_user_id ON refresh_tokens(user_id);
CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);
CREATE UNIQUE INDEX idx_sessions_user_client_machine
  ON sessions(user_id, client_type, machine_id);
CREATE INDEX idx_sessions_user_id ON sessions(user_id);
CREATE INDEX idx_sync_lock_revocations_revoked_at ON sync_lock_revocations(revoked_at);
CREATE INDEX idx_sync_locks_expires_at ON sync_locks(expires_at);
CREATE INDEX idx_sync_log_browser_id ON sync_log(browser_id);
CREATE INDEX idx_sync_log_created_at ON sync_log(created_at);
CREATE INDEX idx_takeover_requests_browser_status
  ON takeover_requests(browser_id, status);
CREATE UNIQUE INDEX idx_user_identities_user_provider ON user_identities(user_id, provider);
CREATE INDEX idx_users_status ON users(status);
CREATE INDEX idx_users_username ON users(username);

-- 种子数据（与 SQLite 迁移写入的一致；时间列用默认值）
INSERT INTO app_settings (key, value) VALUES ('token_ttl_seconds', '7200');
INSERT INTO app_settings (key, value) VALUES ('snapshot_max_count', '20');
INSERT INTO app_settings (key, value) VALUES ('log_persist_levels', 'warn,error');
INSERT INTO geo_lookup_templates (id, name, is_default, url, method, headers_json, field_map_json, locale_map_json, response_data_path, success_code_path, success_code_value) VALUES ('tpl-ipinfo-default', 'ipinfo.io (default)', 1, 'https://ipinfo.io/json', 'GET', NULL, '{"ip":"ip","timezone":"timezone","countryCode":"country","city":"city"}', '{"US":"en-US","GB":"en-GB","DE":"de-DE","FR":"fr-FR","JP":"ja-JP","CN":"zh-CN","KR":"ko-KR","TW":"zh-TW","HK":"zh-HK","SG":"en-SG","AU":"en-AU","CA":"en-CA","IN":"en-IN","BR":"pt-BR","MX":"es-MX","NL":"nl-NL","SE":"sv-SE","NO":"nb-NO","DK":"da-DK","FI":"fi-FI","IT":"it-IT","ES":"es-ES","RU":"ru-RU","PL":"pl-PL","TR":"tr-TR","TH":"th-TH","VN":"vi-VN","ID":"id-ID","MY":"ms-MY","PH":"en-PH"}', NULL, NULL, NULL);
INSERT INTO cloudflare_accounts (id, name, account_id, r2_bucket, r2_endpoint, r2_prefix, access_key_id, secret_access_key, is_default, use_worker_proxy, status) VALUES ('local-default', 'Local Dev (Worker proxy)', 'local', 'mb-browsers', NULL, 'browsers/', '', '', 1, 1, 'active');
INSERT INTO browser_tag_definitions (id, slug, label, color, sort_order, is_active) VALUES ('tag-platform-mac', 'platform:mac', 'macOS', '#0071e3', 10, 1);
INSERT INTO browser_tag_definitions (id, slug, label, color, sort_order, is_active) VALUES ('tag-platform-win', 'platform:win', 'Windows', '#0078d4', 20, 1);
INSERT INTO browser_tag_definitions (id, slug, label, color, sort_order, is_active) VALUES ('tag-platform-linux', 'platform:linux', 'Linux', '#fcc624', 30, 1);
