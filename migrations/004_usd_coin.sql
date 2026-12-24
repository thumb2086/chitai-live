-- 004_usd_coin.sql
-- /pay（USD 餘額消費）會寫入 coin='USD' 的交易紀錄，但 002 的 CHECK 不含 'USD'，
-- 且 /pay 原本也沒帶 amount_crypto（NOT NULL）→ 扣了餘額、紀錄卻插不進去。
-- SQLite 不能改 CHECK，只能重建表（此表沒有其他表引用它，可安全 DROP/RENAME）。

CREATE TABLE crypto_transactions_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('deposit', 'withdrawal', 'payment', 'refund', 'fee')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirming', 'confirmed', 'completed', 'failed', 'cancelled', 'expired')),
  coin TEXT NOT NULL CHECK (coin IN ('BTC', 'LTC', 'DOGE', 'SOL', 'USDT_ERC20', 'USDT_TRC20', 'USDC', 'ETH', 'USD')),
  amount_crypto REAL NOT NULL,
  amount_usd REAL NOT NULL,
  usd_rate REAL NOT NULL,
  spread_pct REAL NOT NULL DEFAULT 0,
  spread_usd REAL NOT NULL DEFAULT 0,
  network TEXT,
  tx_hash TEXT,
  address TEXT,
  confirmations INTEGER DEFAULT 0,
  required_confirmations INTEGER DEFAULT 1,
  fee_crypto REAL DEFAULT 0,
  fee_usd REAL DEFAULT 0,
  provider TEXT,
  provider_tx_id TEXT,
  metadata TEXT,
  completed_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

INSERT INTO crypto_transactions_new SELECT * FROM crypto_transactions;
DROP TABLE crypto_transactions;
ALTER TABLE crypto_transactions_new RENAME TO crypto_transactions;

CREATE INDEX IF NOT EXISTS idx_crypto_tx_user ON crypto_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_status ON crypto_transactions(status);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_coin ON crypto_transactions(coin);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_type ON crypto_transactions(type);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_hash ON crypto_transactions(tx_hash);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_address ON crypto_transactions(address);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_created ON crypto_transactions(created_at);
