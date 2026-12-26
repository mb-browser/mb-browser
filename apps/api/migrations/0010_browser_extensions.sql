-- ADR-020：Browser 扩展登记表（内容寻址单份拷贝 + 跨机稳定 ID）。
-- R2 对象键 extensions/<sha256>.zip 与 staging 不入本表；对象回收见后台清理。

CREATE TABLE IF NOT EXISTS browser_extensions (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  original_sha256 TEXT NOT NULL,
  public_key_b64 TEXT,
  chromium_extension_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (browser_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_browser_extensions_browser_id ON browser_extensions(browser_id);
CREATE INDEX IF NOT EXISTS idx_browser_extensions_original_sha ON browser_extensions(original_sha256);
