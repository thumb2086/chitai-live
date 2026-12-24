-- 010_chat_features.sql
-- T-27 聊天室疊加層：身分組、徽章、表情與名字顏色。
--
-- chat_log 是 dashboard／overlay 的聊天顯示紀錄：
--   role   owner | moderator | vip | subscriber | member | viewer
--   badges JSON 陣列 [{ id, label }]（平台徽章，例如 broadcaster/moderator/subscriber）
--   emotes JSON 陣列 [{ id, name, start, end }]（start/end 是訊息字元的含頭含尾索引）
--   color  平台給的名字顏色（#RRGGBB）
--
-- 平台匯入的聊天存在 chat_messages，同樣的資訊放在既有的 metadata JSON 裡，
-- 不需要在這裡加欄位。
--
-- 注意：SQLite 的 ALTER TABLE ADD COLUMN 沒有 IF NOT EXISTS，
-- 這個檔只能套用一次；重跑會得到 duplicate column name，那是預期錯誤。

ALTER TABLE chat_log ADD COLUMN role TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_log ADD COLUMN badges TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_log ADD COLUMN emotes TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_log ADD COLUMN color TEXT NOT NULL DEFAULT '';

-- 慢速模式會查「同一個發言者最近一則訊息」。
CREATE INDEX IF NOT EXISTS idx_chat_log_sender
  ON chat_log(user_id, platform, user_name, created_at);

-- 聊天室疊加層會讀平台匯入的聊天（chat_messages）。
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_time
  ON chat_messages(user_id, created_at);
