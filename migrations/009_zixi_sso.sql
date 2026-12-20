-- 009 ZIXI SSO：把 ZIXI 身分連結到熾台用戶
--
-- 唯一鍵是 zixi_user_id（= ZIXI userinfo 的 sub = zixi-earth users.id），
-- 不是 username：ZIXI 的使用者名稱可以改，id 不會。
-- 只存身分關聯與顯示名稱；ZIXI 的 access token 不落地在本站資料庫
-- （需要時由 callback 當下用完即丟，避免多一個可外洩的長效憑證）。
ALTER TABLE users ADD COLUMN zixi_user_id TEXT;
ALTER TABLE users ADD COLUMN zixi_username TEXT;
ALTER TABLE users ADD COLUMN zixi_linked_at TEXT;

-- 一個 ZIXI 身分只能綁一個本地帳號（partial index：NULL 不受限）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_zixi_user_id
  ON users(zixi_user_id) WHERE zixi_user_id IS NOT NULL;
