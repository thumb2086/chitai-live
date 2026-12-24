-- chitai-live D1 Schema Extension: Crypto Payments & User Balances
-- �q 001_initial_schema.sql �E���ӨӡA

-- ========== �X�P�m�d�t�t�T (Crypto Deposits/Withdrawals) ==========
CREATE TABLE IF NOT EXISTS crypto_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('deposit', 'withdrawal', 'payment', 'refund', 'fee')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirming', 'confirmed', 'completed', 'failed', 'cancelled', 'expired')),
  coin TEXT NOT NULL CHECK (coin IN ('BTC', 'LTC', 'DOGE', 'SOL', 'USDT_ERC20', 'USDT_TRC20', 'USDC', 'ETH')),
  amount_crypto REAL NOT NULL,           -- �]�s�A��ɧL�C (e.g., 0.001 BTC)
  amount_usd REAL NOT NULL,              -- �]�s�A�P�@ USD �P�@
  usd_rate REAL NOT NULL,                -- �P�@ �X �P�@ �S���o (�P�@/coin)
  spread_pct REAL NOT NULL DEFAULT 0,    -- �S�S�X�h�P�@% (e.g., 2.5 = 2.5%)
  spread_usd REAL NOT NULL DEFAULT 0,    -- �S�S�X�h�P�@�C�] (USD)
  network TEXT,                          -- BTC, LTC, DOGE, SOL, ERC20, TRC20, etc.
  tx_hash TEXT,                          -- �}�ߨS�]�O�X�P�@
  address TEXT,                          -- �P�@�D�X�u�D (deposit address or withdrawal destination)
  confirmations INTEGER DEFAULT 0,       -- ���P�@�f�e�V
  required_confirmations INTEGER DEFAULT 1, -- �i���i�X�f�e�V
  fee_crypto REAL DEFAULT 0,             -- �S�o�C�] (crypto)
  fee_usd REAL DEFAULT 0,                -- �S�o�C�] (USD)
  provider TEXT,                         -- coinbase, coinpayments, nowpayments, blockchain, internal
  provider_tx_id TEXT,                   -- �W�O provider �O�X�P�@ ID
  metadata TEXT,                         -- JSON �榡�s�x�B�~���
  completed_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_crypto_tx_user ON crypto_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_status ON crypto_transactions(status);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_coin ON crypto_transactions(coin);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_type ON crypto_transactions(type);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_hash ON crypto_transactions(tx_hash);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_address ON crypto_transactions(address);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_created ON crypto_transactions(created_at);

-- ========== �X�P�m���C�d (User USD Balance) ==========
CREATE TABLE IF NOT EXISTS user_balances (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_usd REAL NOT NULL DEFAULT 0,        -- �}�v�T�T USD �P�@
  locked_usd REAL NOT NULL DEFAULT 0,         -- �a�l�S�X�h�P�@
  total_deposited_usd REAL NOT NULL DEFAULT 0, -- �f���I�X�P�@ USD
  total_withdrawn_usd REAL NOT NULL DEFAULT 0, -- �P�X�I�X�P�@ USD
  total_spent_usd REAL NOT NULL DEFAULT 0,    -- �P�X�P�X USD
  last_deposit_at TEXT,
  last_withdrawal_at TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ========== �P�@�X�h (Exchange Rates) ==========
CREATE TABLE IF NOT EXISTS exchange_rates (
  coin TEXT PRIMARY KEY CHECK (coin IN ('BTC', 'LTC', 'DOGE', 'SOL', 'USDT', 'USDC', 'ETH')),
  usd_rate REAL NOT NULL,          -- 1 coin = X USD
  spread_pct REAL NOT NULL DEFAULT 2.5,  -- �S�S% (e.g., 2.5 = 2.5%)
  min_deposit_usd REAL NOT NULL DEFAULT 1.0,   -- �i���i�X�P�@ USD
  max_deposit_usd REAL NOT NULL DEFAULT 10000, -- �I�[�i�X�P�@ USD
  min_withdrawal_usd REAL NOT NULL DEFAULT 5.0, -- �i���o�X�P�@ USD
  max_withdrawal_usd REAL NOT NULL DEFAULT 5000, -- �I�[�o�X�P�@ USD
  withdrawal_fee_usd REAL NOT NULL DEFAULT 0.5, -- �o�X�S�o USD
  withdrawal_fee_pct REAL NOT NULL DEFAULT 0,  -- �o�X�S�o%
  is_active INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'coingecko',    -- coingecko, coinmarketcap, binance, manual
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- �w�I�j�_�H�_�G�e (default rates with spread)
INSERT OR IGNORE INTO exchange_rates (coin, usd_rate, spread_pct, min_deposit_usd, max_deposit_usd, min_withdrawal_usd, max_withdrawal_usd, withdrawal_fee_usd, withdrawal_fee_pct, source) VALUES
  ('BTC', 95000, 2.5, 5.0, 10000, 10.0, 5000, 1.0, 0.5, 'coingecko'),
  ('LTC', 75, 2.0, 2.0, 5000, 5.0, 1000, 0.5, 0.3, 'coingecko'),
  ('DOGE', 0.15, 3.0, 1.0, 2000, 5.0, 500, 0.5, 1.0, 'coingecko'),
  ('SOL', 180, 2.0, 2.0, 5000, 5.0, 1000, 0.5, 0.3, 'coingecko'),
  ('USDT', 1.0, 0.5, 1.0, 10000, 5.0, 10000, 0.2, 0.1, 'coingecko'),
  ('USDC', 1.0, 0.5, 1.0, 10000, 5.0, 10000, 0.2, 0.1, 'coingecko'),
  ('ETH', 3200, 2.0, 5.0, 10000, 10.0, 5000, 1.0, 0.5, 'coingecko');

-- ========== �W�O�X�P�@ Provider Config ==========
CREATE TABLE IF NOT EXISTS payment_providers (
  id TEXT PRIMARY KEY CHECK (id IN ('coinbase', 'coinpayments', 'nowpayments', 'blockchain', 'nowpayments', 'internal')),
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  supported_coins TEXT NOT NULL,  -- JSON array: ["BTC","LTC","DOGE","SOL"]
  supports_deposit INTEGER NOT NULL DEFAULT 1,
  supports_withdrawal INTEGER NOT NULL DEFAULT 1,
  api_config TEXT,  -- JSON: {api_key, secret, webhook_secret, ...}
  fee_pct REAL NOT NULL DEFAULT 0,      -- provider fee %
  fee_fixed_usd REAL NOT NULL DEFAULT 0, -- provider fixed fee USD
  min_deposit_usd REAL NOT NULL DEFAULT 1,
  max_deposit_usd REAL NOT NULL DEFAULT 50000,
  min_withdrawal_usd REAL NOT NULL DEFAULT 10,
  max_withdrawal_usd REAL NOT NULL DEFAULT 10000,
  webhook_secret TEXT,
  callback_url TEXT,
  is_testnet INTEGER NOT NULL DEFAULT 0,
  config_json TEXT,  -- additional provider-specific config
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO payment_providers (id, name, supported_coins, supports_deposit, supports_withdrawal, fee_pct, fee_fixed_usd) VALUES
  ('coinbase', 'Coinbase Commerce', '["BTC","LTC","DOGE","SOL","USDC","ETH"]', 1, 0, 1.0, 0),
  ('coinpayments', 'CoinPayments.net', '["BTC","LTC","DOGE","SOL","USDT","USDC","ETH"]', 1, 1, 0.5, 0),
  ('nowpayments', 'NOWPayments', '["BTC","LTC","DOGE","SOL","USDT","USDC","ETH"]', 1, 1, 0.5, 0),
  ('internal', 'Internal (Manual/Exchange)', '["BTC","LTC","DOGE","SOL","USDT","USDC","ETH"]', 1, 1, 0, 0);

-- ========== �S�S�X�h�P�@ Config ==========
CREATE TABLE IF NOT EXISTS spread_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_spread_pct REAL NOT NULL DEFAULT 2.5,
  min_spread_pct REAL NOT NULL DEFAULT 0.5,
  max_spread_pct REAL NOT NULL DEFAULT 10.0,
  free_model_surcharge_pct REAL NOT NULL DEFAULT 5.0,  -- �U��model RPM �S�S% (e.g., 5% = 5% surcharge)
  vip_spread_discount_pct REAL NOT NULL DEFAULT 0,     -- VIP �S�S�h�D%
  volume_discount_thresholds TEXT, -- JSON: [{"usd":1000,"discount":0.5},{"usd":10000,"discount":1.0}]
  updated_at TEXT DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO spread_config (id, default_spread_pct, min_spread_pct, max_spread_pct, free_model_surcharge_pct, vip_spread_discount_pct, volume_discount_thresholds) VALUES
  (1, 2.5, 0.5, 10.0, 5.0, 0.0, '[{"usd":1000,"discount":0.5},{"usd":10000,"discount":1.0},{"usd":50000,"discount":1.5}]');

-- ========== �P�@�I�X�P�@ (User Crypto Addresses) ==========
CREATE TABLE IF NOT EXISTS user_deposit_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  coin TEXT NOT NULL CHECK (coin IN ('BTC','LTC','DOGE','SOL','USDT','USDC','ETH')),
  network TEXT NOT NULL,  -- BTC, LTC, DOGE, SOL, ERC20, TRC20, etc.
  address TEXT NOT NULL,
  label TEXT,  -- user-defined label
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(user_id, coin, network)
);

CREATE INDEX IF NOT EXISTS idx_deposit_addr_user ON user_deposit_addresses(user_id);
CREATE INDEX IF NOT EXISTS idx_deposit_addr_coin ON user_deposit_addresses(coin);

-- ========== Trigger: Update user_balances.updated_at ==========
CREATE TRIGGER IF NOT EXISTS trigger_user_balances_updated_at
  AFTER UPDATE ON user_balances
  FOR EACH ROW
  WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE user_balances SET updated_at = datetime('now') WHERE user_id = NEW.user_id;
END;

-- ========== Trigger: Update exchange_rates.updated_at ==========
CREATE TRIGGER IF NOT EXISTS trigger_exchange_rates_updated_at
  AFTER UPDATE ON exchange_rates
  FOR EACH ROW
  WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE exchange_rates SET updated_at = datetime('now') WHERE coin = NEW.coin;
END;

-- ========== Trigger: Auto-create user_balances on user insert ==========
CREATE TRIGGER IF NOT EXISTS trigger_create_user_balance
  AFTER INSERT ON users
  FOR EACH ROW
BEGIN
  INSERT OR IGNORE INTO user_balances (user_id, balance_usd, locked_usd, total_deposited_usd, total_withdrawn_usd, total_spent_usd)
  VALUES (NEW.id, 0, 0, 0, 0, 0);
END;