-- 0027: ADR-025 去掉 Cloudflare 命名
-- - cloudflare_accounts → storage_targets：一行描述客户端如何访问对象存储（直传预签名 / 经服务端中转）；
--   服务端自身读写哪种存储由入口注入的 ObjectStore 端口决定，不在表里
-- - account_id 换算成 R2 的 S3 endpoint（已填 r2_endpoint 的沿用）；use_worker_proxy → upload_mode
-- - browsers.r2_prefix → storage_prefix
-- - 备份状态键 d1_backup_last_* → db_backup_last_*

CREATE TABLE storage_targets (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  endpoint TEXT,
  region TEXT NOT NULL DEFAULT 'auto',
  bucket TEXT NOT NULL,
  prefix TEXT NOT NULL DEFAULT 'browsers/',
  access_key_id TEXT NOT NULL DEFAULT '',
  secret_access_key TEXT NOT NULL DEFAULT '',
  upload_mode TEXT NOT NULL DEFAULT 'proxy' CHECK (upload_mode IN ('direct', 'proxy')),
  is_default BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS'))
);

INSERT INTO storage_targets (
  id, name, endpoint, region, bucket, prefix,
  access_key_id, secret_access_key, upload_mode, is_default, status, created_at, updated_at
)
SELECT
  id,
  CASE WHEN id = 'local-default' AND name = 'Local Dev (Worker proxy)' THEN 'Local (server proxy)' ELSE name END,
  COALESCE(r2_endpoint, CASE WHEN account_id NOT IN ('', 'local') THEN 'https://' || account_id || '.r2.cloudflarestorage.com' END),
  'auto',
  r2_bucket,
  r2_prefix,
  access_key_id,
  secret_access_key,
  CASE WHEN use_worker_proxy = 1 THEN 'proxy' ELSE 'direct' END,
  is_default,
  status,
  created_at,
  updated_at
FROM cloudflare_accounts;

DROP INDEX IF EXISTS idx_cloudflare_accounts_default;
DROP TABLE cloudflare_accounts;
CREATE INDEX idx_storage_targets_default ON storage_targets(is_default);

ALTER TABLE browsers RENAME COLUMN r2_prefix TO storage_prefix;

UPDATE app_settings SET key = 'db_backup_last_at' WHERE key = 'd1_backup_last_at';
UPDATE app_settings SET key = 'db_backup_last_ok' WHERE key = 'd1_backup_last_ok';
