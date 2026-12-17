-- chitai-live D1 Schema Extension: Console crypto deposits (deposit page)
-- Pairs with groq-router /api/deposit/* and its scheduled() deposit watcher.
-- Safe to re-run (CREATE TABLE IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS console_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  web_token TEXT NOT NULL,                  -- console owner token (e.g. usr_xxx / adm_xxx)
  coin TEXT NOT NULL,                       -- LTC | DOGE | SOL | USDT_SOL
  amount_usd REAL NOT NULL,                 -- points value to credit (1 point = US$1)
  amount_crypto REAL NOT NULL,
  required_confirmations INTEGER NOT NULL DEFAULT 2,
  tx_id TEXT,
  tx_confirmations INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | confirming | confirmed | orphan | failed
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_console_deposits_status ON console_deposits(status);
CREATE INDEX IF NOT EXISTS idx_console_deposits_web_token ON console_deposits(web_token);
CREATE INDEX IF NOT EXISTS idx_console_deposits_coin_status ON console_deposits(coin, status);

-- Master deposit addresses (editable via SQL; rotation does not need redeploy)
INSERT OR REPLACE INTO system_config(key,value,description,updated_at) VALUES
  ('deposit_address_LTC',    'LfENhm8S2vSamihdLsDifXQWxZRC8WJ7zg', 'LTC master deposit address', datetime('now')),
  ('deposit_address_DOGE',   'DRkDicKeyZnBN3vKb2hoitPZ88SQcaRH3p', 'DOGE master deposit address', datetime('now')),
  ('deposit_address_SOL',    '4SbUiZH3cptdjt421Aq6Ad9BhZ3JPD9XxkbSceeL7deq', 'SOL native + USDT-SPL master deposit (USDT mint Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8nPa)', datetime('now'));
