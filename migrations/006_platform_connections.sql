-- 006_platform_connections.sql
-- index.ts 的 by-username 端點會查 platform_connections，
-- 但任何 migration 都沒建過（只存在於某次手動建立的線上 D1）。
CREATE TABLE IF NOT EXISTS platform_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  channel_id TEXT,
  channel_name TEXT,
  channel_avatar TEXT,
  connected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE (user_id, platform)
);
