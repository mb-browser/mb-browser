-- 0006: 元数据 / 配置审计可跨 Browser 删除保留，并与用户删除解耦（ADR-018 审计完整性）
-- 与 0005 相同：browser_id ON DELETE SET NULL + browser_name 快照；user_id 去掉 FK（保留 username 快照）。

CREATE TABLE browser_metadata_audit_new (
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
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO browser_metadata_audit_new (
  id, browser_id, browser_name, user_id, username, action, changed_fields_json,
  before_json, after_json, client, instance_id, created_at
)
SELECT
  old.id,
  old.browser_id,
  COALESCE((SELECT b.name FROM browsers b WHERE b.id = old.browser_id), ''),
  old.user_id,
  old.username,
  old.action,
  old.changed_fields_json,
  old.before_json,
  old.after_json,
  old.client,
  old.instance_id,
  old.created_at
FROM browser_metadata_audit old;

DROP TABLE browser_metadata_audit;
ALTER TABLE browser_metadata_audit_new RENAME TO browser_metadata_audit;

CREATE INDEX IF NOT EXISTS idx_browser_metadata_audit_browser_created
  ON browser_metadata_audit(browser_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_browser_metadata_audit_browser_user_created
  ON browser_metadata_audit(browser_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_browser_metadata_audit_created
  ON browser_metadata_audit(created_at);

CREATE TABLE browser_config_audit_new (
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
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO browser_config_audit_new (
  id, browser_id, browser_name, user_id, username, action, changed_fields_json,
  before_json, after_json, client, instance_id, created_at
)
SELECT
  old.id,
  old.browser_id,
  COALESCE((SELECT b.name FROM browsers b WHERE b.id = old.browser_id), ''),
  old.user_id,
  old.username,
  old.action,
  old.changed_fields_json,
  old.before_json,
  old.after_json,
  old.client,
  old.instance_id,
  old.created_at
FROM browser_config_audit old;

DROP TABLE browser_config_audit;
ALTER TABLE browser_config_audit_new RENAME TO browser_config_audit;

CREATE INDEX IF NOT EXISTS idx_browser_config_audit_browser_created
  ON browser_config_audit(browser_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_browser_config_audit_browser_user_created
  ON browser_config_audit(browser_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_browser_config_audit_created
  ON browser_config_audit(created_at);
