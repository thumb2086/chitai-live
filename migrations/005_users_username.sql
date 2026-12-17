-- 005_users_username.sql
-- 公開個人頁 (GET /api/v1/user/by-username/:username) 與 003 的 view 都引用
-- users.username，但 001 的 users 沒有這個欄位。
--
-- ⚠️ 生產 D1 已於先前的遷移手動加過此欄位（schema drift，沒有 unique index）。
--    所以在本機/生產重跑這支時，第一行會報 "duplicate column name"，
--    那代表欄位已在，屬預期；真正要套的是後兩行。
--    新環境（全新 D1）照順序跑即可。

ALTER TABLE users ADD COLUMN username TEXT;
UPDATE users SET username = name WHERE username IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);
