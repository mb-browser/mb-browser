-- 0018: 代理档案分配制
-- 档案默认只有管理员可见；管理员把档案分配给用户后，该用户才能在列表里看到它并绑到自己可管理的 Browser。
-- 档案或用户删除时分配随之删除；分配人删除后保留记录，created_by 置空。

CREATE TABLE IF NOT EXISTS proxy_profile_grants (
  profile_id TEXT NOT NULL REFERENCES proxy_profiles(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (profile_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_proxy_profile_grants_user ON proxy_profile_grants(user_id);
