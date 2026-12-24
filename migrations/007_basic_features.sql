-- 007_basic_features.sql
-- 把 dashboard 的「基本功能」從 UI 外殼接到 D1：
--   平台連線、聊天室、斗內目標／通知、直播指令、抽獎、OBS 疊加層 token。
--
-- 注意：
--   · platform_connections 早在 006 之前就被人手動建在線上 D1，
--     所以 006 的 CREATE TABLE IF NOT EXISTS 其實是 no-op（沒有 UNIQUE、沒有 token 欄位）。
--     這裡用 ALTER TABLE 補齊，並補上 (user_id, platform) 唯一索引。
--   · 這個檔只能套用一次：SQLite 的 ADD COLUMN 沒有 IF NOT EXISTS。
--     重跑會得到 duplicate column name，那是預期錯誤，不是資料損壞。

-- ========== 平台連線：OAuth token 與頻道數據 ==========
ALTER TABLE platform_connections ADD COLUMN access_token TEXT;
ALTER TABLE platform_connections ADD COLUMN refresh_token TEXT;
ALTER TABLE platform_connections ADD COLUMN token_expires_at TEXT;
ALTER TABLE platform_connections ADD COLUMN followers INTEGER;
ALTER TABLE platform_connections ADD COLUMN live_viewers INTEGER;
ALTER TABLE platform_connections ADD COLUMN updated_at TEXT;

-- OAuth upsert 的衝突目標（套用前已確認線上沒有重複的 user_id+platform）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_connections_user_platform
  ON platform_connections(user_id, platform);

-- ========== 每位使用者的設定 ==========
CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  donation_min_amount INTEGER NOT NULL DEFAULT 0,
  donation_sound TEXT NOT NULL DEFAULT '',
  chat_settings TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ========== 斗內目標與紀錄 ==========
CREATE TABLE IF NOT EXISTS donation_goals (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '🎯',
  current INTEGER NOT NULL DEFAULT 0,
  goal INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  video_url TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_donation_goals_user ON donation_goals(user_id);

-- donation_records 只放「這個 dashboard 自己產生」的斗內紀錄（模擬／外部寫入）。
-- 鏈上斗內的正式帳本在 crypto_transactions / 既有 donations 表，不要混用。
CREATE TABLE IF NOT EXISTS donation_records (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  donor_name TEXT NOT NULL DEFAULT '匿名',
  amount INTEGER NOT NULL,
  token TEXT NOT NULL DEFAULT 'ZXC',
  message TEXT NOT NULL DEFAULT '',
  tx_hash TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_donation_records_user ON donation_records(user_id, created_at);

-- ========== 聊天記錄（dashboard 自己的，不是 streams 的 chat_messages）==========
-- 舊 Prisma 的 ChatMessage 是「每個使用者一間聊天室」，
-- 而 D1 既有的 chat_messages 綁在 stream_id 上（直播間聊天）。
-- 兩者是不同生命週期，混用會讓 stream 刪除時把 dashboard 聊天也 CASCADE 掉。
CREATE TABLE IF NOT EXISTS chat_log (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL DEFAULT 'dashboard',
  user_name TEXT NOT NULL,
  message TEXT NOT NULL,
  avatar_url TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_log_user ON chat_log(user_id, created_at);

-- ========== 直播指令 ==========
CREATE TABLE IF NOT EXISTS live_commands (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  response TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_live_commands_user ON live_commands(user_id, sort_order);

-- ========== 抽獎 ==========
CREATE TABLE IF NOT EXISTS giveaways (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  keyword TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  winner TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_giveaways_user ON giveaways(user_id, created_at);

CREATE TABLE IF NOT EXISTS giveaway_entrants (
  id TEXT PRIMARY KEY,
  giveaway_id TEXT NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE (giveaway_id, name)
);
CREATE INDEX IF NOT EXISTS idx_giveaway_entrants_giveaway ON giveaway_entrants(giveaway_id, created_at);

-- ========== OBS 疊加層來源（token 授權 /overlay-data/<key>?token=）==========
CREATE TABLE IF NOT EXISTS obs_sources (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE (user_id, source_key)
);
CREATE INDEX IF NOT EXISTS idx_obs_sources_token ON obs_sources(token);

-- ========== 追隨／訂閱事件（follower-alert 疊加層）==========
CREATE TABLE IF NOT EXISTS follower_events (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'follow',
  name TEXT NOT NULL,
  tier TEXT,
  months INTEGER,
  message TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_follower_events_user ON follower_events(user_id, created_at);

-- ========== 通用功能設定（scoreboard 等尚無專屬表的功能）==========
CREATE TABLE IF NOT EXISTS feature_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature_key TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, feature_key)
);
