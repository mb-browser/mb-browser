-- 0028: 用户私有代理档案（ADR-021 修订：私有档案）
-- owner_user_id 为空 = 团队档案（Admin 维护、按分配可见）；非空 = 该用户自己建的私有档案，
-- 只有本人与 Admin 能看到、编辑、绑定，不参与分配。用户删除时其私有档案随之删除
-- （browsers.proxy_profile_id 是 ON DELETE SET NULL，绑定会自动解除）。

ALTER TABLE proxy_profiles ADD COLUMN owner_user_id TEXT NULL REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_proxy_profiles_owner ON proxy_profiles(owner_user_id);
