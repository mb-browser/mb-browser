-- ADR-020 trust v1：扩展 manifest 权限/风险快照（用于 UI 提示与 allowlist 策略）。
-- 只追加列；0001 基线不变。旧行默认空数组，不回溯解析 R2 包。

ALTER TABLE browser_extensions ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE browser_extensions ADD COLUMN optional_permissions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE browser_extensions ADD COLUMN host_permissions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE browser_extensions ADD COLUMN content_script_matches_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE browser_extensions ADD COLUMN risk_flags_json TEXT NOT NULL DEFAULT '[]';