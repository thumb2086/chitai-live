-- 008_chat_import.sql
-- 平台聊天自動匯入（apps/chat-worker）需要的欄位與對照表。
--
-- chat_messages 原本是「站內直播間聊天」：只有 stream_id / user_id，
-- 沒有來源平台、頻道，也沒有外部訊息 id（無法去重）。
-- 這裡只新增 nullable 欄位，既有的 INSERT / SELECT 行為不變。
--
-- 注意：SQLite 的 ALTER TABLE ADD COLUMN 沒有 IF NOT EXISTS，
-- 這個檔只能套用一次；重跑會得到 duplicate column name，那是預期錯誤。

ALTER TABLE chat_messages ADD COLUMN platform TEXT;
ALTER TABLE chat_messages ADD COLUMN channel_name TEXT;
ALTER TABLE chat_messages ADD COLUMN source_user_name TEXT;
ALTER TABLE chat_messages ADD COLUMN source_message_id TEXT;

-- 同一則平台訊息只寫一次：Twitch IRC 重連、YouTube 分頁重抓都會重播舊訊息。
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_source_message
  ON chat_messages(platform, source_message_id)
  WHERE source_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_platform_channel
  ON chat_messages(platform, channel_name, created_at);

-- chat_messages.stream_id 是 NOT NULL + 外鍵。外部聊天沒有站內直播間，
-- 所以每個平台頻道配一間「匯入用」的 streams 列（第一次匯入時建立）並記在這裡。
-- last_chat_id / last_cursor 是 YouTube liveChat 的分頁接續點：
-- 不存的話每分鐘都拿到同一頁，新訊息會全部漏掉。
CREATE TABLE IF NOT EXISTS chat_import_targets (
  platform TEXT NOT NULL,
  channel_name TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stream_id INTEGER NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
  last_chat_id TEXT,
  last_cursor TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (platform, channel_name)
);
