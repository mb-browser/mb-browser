-- 0026: ADR-023 GitHub OAuth 登录与试用账号
-- - users.trial_expires_at：非空即试用账号，到期在鉴权中间件判断（ISO 时间）
-- - user_identities：第三方身份 → 本地账号；按提供方的不可变数字 id 识别，login 仅展示
-- - oauth_flows：OAuth 短期状态（start 写的 state 记录 10 分钟、callback 发的一次性登录码 60 秒）
-- 试用配额（trial.*）的默认值在代码里，app_settings 只存管理员改过的值。

ALTER TABLE users ADD COLUMN trial_expires_at TEXT;

CREATE TABLE IF NOT EXISTS user_identities (
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT,
  PRIMARY KEY (provider, provider_user_id)
);

-- 每个账号每个提供方最多绑定一个身份
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_identities_user_provider ON user_identities(user_id, provider);

-- kind='state'：id = 发给提供方的 state（随机）；kind='code'：id = 一次性登录码的 SHA-256。
-- intent='link' 时 user_id 是发起绑定的已登录用户；intent='login' 的 code 行 user_id 是登录到的账号。
-- 时间列为毫秒时间戳，便于原子地「未过期且未消费」条件更新。
CREATE TABLE IF NOT EXISTS oauth_flows (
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
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_flows_expires_at ON oauth_flows(expires_at);
