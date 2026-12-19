-- 008_caption_segments.sql
-- 即時字幕片段：字幕頁把 final 結果 POST 進來，
-- OBS 字幕疊加層（/overlay/subtitles/<token>）再讀最近 30 段顯示。
--
-- 為什麼放 D1 而不是 KV：
--   · 疊加層要「最近 N 段」的排序查詢，KV 沒有。
--   · 每段一列；D1 免費額度每日 10 萬次寫入，正常直播用量遠低於上限。
-- 清理策略：每位使用者只保留最近 500 段（寫入時順手刪最舊）。

CREATE TABLE IF NOT EXISTS caption_segments (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  is_final INTEGER NOT NULL DEFAULT 1,
  started_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_caption_segments_user_created
  ON caption_segments(user_id, created_at);
