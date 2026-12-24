-- 010_obs_token_expiry.sql
-- OBS Browser Source token 過期、輪換、撤銷機制
-- 為 obs_sources 表新增 expires_at（過期時間）與 revoked_at（撤銷時間）欄位
-- 預設 token 有效期 90 天，可由使用者設定

-- 1. 新增欄位（SQLite 不支援 IF NOT EXISTS 於 ADD COLUMN，若欄位已存在會報錯，忽略即可）
ALTER TABLE obs_sources ADD COLUMN expires_at TEXT;
ALTER TABLE obs_sources ADD COLUMN revoked_at TEXT;

-- 2. 為既有 token 設定預設過期時間（建表 90 天后）
UPDATE obs_sources
SET expires_at = datetime(created_at, '+90 days')
WHERE expires_at IS NULL AND token IS NOT NULL AND token <> '';

-- 3. 建立索引：加速「過期 token 掃描」與「有效 token 查詢」
-- SQLite 不支援部分索引 WHERE，使用普通索引
CREATE INDEX IF NOT EXISTS obs_sources_expires_at_idx ON obs_sources (expires_at);
CREATE INDEX IF NOT EXISTS obs_sources_revoked_at_idx ON obs_sources (revoked_at);

-- 4. 建立視圖：有效的 overlay sources（未過期、未撤銷、已啟用）
DROP VIEW IF EXISTS valid_obs_sources;
CREATE VIEW valid_obs_sources AS
SELECT *
FROM obs_sources
WHERE enabled = 1
  AND (expires_at IS NULL OR expires_at > datetime('now'))
  AND (revoked_at IS NULL OR revoked_at > datetime('now'));

-- 5. 註解：token 有效期預設 90 天，最長 365 天，最短 1 天
-- SQLite 不支援 COMMENT ON COLUMN，這裡僅作記錄
-- expires_at: Token 過期時間，NULL 表示永不過期（不建議），預設建立後 90 天
-- revoked_at: Token 撤銷時間，NULL 表示未撤銷