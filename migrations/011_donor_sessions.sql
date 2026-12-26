-- 011_donor_sessions.sql
-- 斗內頁 custody 流程的觀眾 session（R22）。
--
-- 語意：匿名觀眾在斗內頁用 ZIXI 帳號 OAuth 登入後，chitai-api
-- 保管他的 ZIXI access token（oat），之後的餘額查詢與斗內扣款都
-- 由 API 代打（觀眾的瀏覽器從不接觸 oat）。
--
-- 安全：
--   · oat 只存 AES-256-GCM 加密後的值（oat_enc），金鑰由 Worker secret
--     DONOR_SESSION_SECRET 推導——資料庫外洩不會直接洩 token。
--   · cookie 只存隨機 session id + HMAC 簽名，不存 oat、不存可推導
--     oat 的任何東西。
--   · creator_user_id 綁在 session 上：斗內時不收前端指定的收款人。
--
-- 這個檔只能套用一次：SQLite 的 ADD COLUMN 沒有 IF NOT EXISTS，
-- 但 CREATE TABLE IF NOT EXISTS 可重跑。

CREATE TABLE IF NOT EXISTS donor_sessions (
  id            TEXT PRIMARY KEY,          -- 隨機 UUID（= cookie 的值）
  creator_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  zixi_sub      TEXT NOT NULL,            -- = zixi users.id（userinfo 的 sub）
  zixi_username TEXT NOT NULL DEFAULT '',
  oat_enc       TEXT NOT NULL,            -- AES-256-GCM：v1:<iv b64>:<密文+tag b64>
  oat_expires_at INTEGER NOT NULL,        -- zixi oat 的到期時間（ms epoch）
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL          -- session 到期 = oat 到期（對齊 30 天）
);

CREATE INDEX IF NOT EXISTS idx_donor_sessions_creator ON donor_sessions(creator_user_id);
CREATE INDEX IF NOT EXISTS idx_donor_sessions_sub ON donor_sessions(zixi_sub);
