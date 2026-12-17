-- chitai-live D1 Schema Extension: Dynamic Configuration System
-- Depends on: 001_initial_schema.sql, 002_crypto_payments.sql

-- ========== 供應商配置 ==========
CREATE TABLE IF NOT EXISTS provider_config (
  provider TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_free_provider INTEGER NOT NULL DEFAULT 0,
  base_url TEXT,
  api_key_env TEXT,
  rpm_limit INTEGER DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_provider_config_enabled ON provider_config(enabled);

-- ========== 模型配置 ==========
CREATE TABLE IF NOT EXISTS model_config (
  model_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL REFERENCES provider_config(provider) ON DELETE CASCADE,
  display_name TEXT,
  is_free INTEGER NOT NULL DEFAULT 0,
  input_per_1k REAL NOT NULL DEFAULT 0,
  output_per_1k REAL NOT NULL DEFAULT 0,
  rpm_limit INTEGER,
  rpd_limit INTEGER,
  min_tier TEXT NOT NULL DEFAULT 'free',
  max_tier TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  tags TEXT DEFAULT '[]',
  context_window INTEGER,
  config_json TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_model_config_provider ON model_config(provider);
CREATE INDEX IF NOT EXISTS idx_model_config_enabled ON model_config(enabled);
CREATE INDEX IF NOT EXISTS idx_model_config_is_free ON model_config(is_free);
CREATE INDEX IF NOT EXISTS idx_model_config_min_tier ON model_config(min_tier);

-- ========== 階層配置 ==========
CREATE TABLE IF NOT EXISTS tier_config (
  tier TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  daily_free_tokens INTEGER NOT NULL DEFAULT 50000,
  monthly_free_tokens INTEGER NOT NULL DEFAULT 500000,
  rpm_limit INTEGER NOT NULL DEFAULT 30,
  rpd_limit INTEGER NOT NULL DEFAULT 1000,
  billing_limit_usd REAL NOT NULL DEFAULT 0,
  spread_discount_pct REAL NOT NULL DEFAULT 0,
  can_use_paid_models INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 0,
  config_json TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ========== 用戶額度用量 ==========
CREATE TABLE IF NOT EXISTS user_quotas (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'free' REFERENCES tier_config(tier),
  daily_free_tokens_used INTEGER NOT NULL DEFAULT 0,
  daily_reset_date TEXT NOT NULL DEFAULT (date('now')),
  monthly_free_tokens_used INTEGER NOT NULL DEFAULT 0,
  monthly_reset_date TEXT NOT NULL DEFAULT (strftime('%Y-%m-01', 'now')),
  total_paid_input_tokens INTEGER NOT NULL DEFAULT 0,
  total_paid_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_paid_usd_spent REAL NOT NULL DEFAULT 0,
  billing_cycle_start TEXT,
  billing_cycle_end TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_user_quotas_tier ON user_quotas(tier);
CREATE INDEX IF NOT EXISTS idx_user_quotas_daily_reset ON user_quotas(daily_reset_date);
CREATE INDEX IF NOT EXISTS idx_user_quotas_monthly_reset ON user_quotas(monthly_reset_date);

-- ========== 系統全域配置 ==========
CREATE TABLE IF NOT EXISTS system_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ========== 預設資料：供應商 ==========
INSERT OR REPLACE INTO provider_config (provider, display_name, is_free_provider, base_url, api_key_env, rpm_limit, enabled, config_json) VALUES
('groq', 'Groq', 1, 'https://api.groq.com/openai/v1', 'GROQ_KEYS', 30, 1, '{}'),
('nvidia', 'NVIDIA NIM', 0, 'https://integrate.api.nvidia.com/v1', 'NVIDIA_API_KEY', 30, 1, '{}'),
('openrouter', 'OpenRouter', 0, 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY', 30, 1, '{}');

-- ========== 預設資料：階層 ==========
INSERT OR REPLACE INTO tier_config (tier, display_name, daily_free_tokens, monthly_free_tokens, rpm_limit, rpd_limit, billing_limit_usd, spread_discount_pct, can_use_paid_models, priority, config_json) VALUES
('free', '免費版', 50000, 500000, 30, 1000, 0, 0, 0, 0, '{}'),
('basic', '基礎版', 100000, 1000000, 60, 5000, 100, 0, 1, 10, '{}'),
('vip', 'VIP版', 500000, 5000000, 200, 20000, 10000, 5, 1, 20, '{}'),
('admin', '管理員', 9999999, 99999999, 999, 99999, 999999, 10, 1, 99, '{}');

-- ========== 預設資料：系統配置 ==========
INSERT OR REPLACE INTO system_config (key, value, description) VALUES
('global_spread_pct', '2.5', '全域溢價百分比'),
('free_model_surcharge_pct', '0', '免費模型附加費百分比 (0=不收費)'),
('default_tier', 'free', '新用戶預設階層'),
('maintenance_mode', '0', '維護模式 0/1'),
('quota_reset_hour', '0', '每日免費額度重置小時 (UTC)'),
('quota_reset_timezone', 'UTC', '重置時區');

-- ========== 預設資料：模型 (從 groq-router 同步) ==========
-- Groq Free Models
INSERT OR REPLACE INTO model_config (model_id, provider, display_name, is_free, input_per_1k, output_per_1k, rpm_limit, rpd_limit, min_tier, max_tier, enabled, tags, context_window, config_json) VALUES
('qwen/qwen3-32b', 'groq', 'Qwen3 32B', 1, 0, 0, 30, 1000, 'free', NULL, 1, '["chat"]', 32768, '{}'),
('openai/gpt-oss-120b', 'groq', 'GPT-OSS 120B', 1, 0, 0, 30, 1000, 'free', NULL, 1, '["chat"]', 131072, '{}'),
('openai/gpt-oss-20b', 'groq', 'GPT-OSS 20B', 1, 0, 0, 30, 1000, 'free', NULL, 1, '["chat"]', 131072, '{}'),
('allam-2-7b', 'groq', 'ALLaM 2 7B', 1, 0, 0, 30, 1000, 'free', NULL, 1, '["chat"]', 8192, '{}'),
('meta-llama/llama-3.1-8b-instant', 'groq', 'Llama 3.1 8B Instant', 1, 0, 0, 30, 1000, 'free', NULL, 1, '["chat"]', 131072, '{}'),
('gemma2-9b-it', 'groq', 'Gemma 2 9B IT', 1, 0, 0, 30, 1000, 'free', NULL, 1, '["chat"]', 8192, '{}');

-- Groq Paid Models
INSERT OR REPLACE INTO model_config (model_id, provider, display_name, is_free, input_per_1k, output_per_1k, rpm_limit, rpd_limit, min_tier, max_tier, enabled, tags, context_window, config_json) VALUES
('llama-3.1-70b-versatile', 'groq', 'Llama 3.1 70B Versatile', 0, 0.59, 0.79, 30, 1000, 'basic', NULL, 1, '["chat", "coding"]', 131072, '{}'),
('llama-3.1-8b-instant', 'groq', 'Llama 3.1 8B Instant (Paid)', 0, 0.05, 0.08, 30, 1000, 'basic', NULL, 1, '["chat"]', 131072, '{}'),
('mixtral-8x7b-32768', 'groq', 'Mixtral 8x7B', 0, 0.24, 0.24, 30, 1000, 'basic', NULL, 1, '["chat", "coding"]', 32768, '{}'),
('gemma-7b-it', 'groq', 'Gemma 7B IT', 0, 0.07, 0.07, 30, 1000, 'basic', NULL, 1, '["chat"]', 8192, '{}');

-- NVIDIA Models (All Paid)
INSERT OR REPLACE INTO model_config (model_id, provider, display_name, is_free, input_per_1k, output_per_1k, rpm_limit, rpd_limit, min_tier, max_tier, enabled, tags, context_window, config_json) VALUES
('nvidia/nemotron-3-ultra', 'nvidia', 'Nemotron 3 Ultra', 0, 2.0, 2.0, 30, 1000, 'basic', NULL, 1, '["chat", "reasoning"]', 128000, '{}'),
('nvidia/llama-3.1-nemotron-70b', 'nvidia', 'Nemotron 70B', 0, 1.5, 1.5, 30, 1000, 'basic', NULL, 1, '["chat", "reasoning"]', 128000, '{}');

-- OpenRouter Models
INSERT OR REPLACE INTO model_config (model_id, provider, display_name, is_free, input_per_1k, output_per_1k, rpm_limit, rpd_limit, min_tier, max_tier, enabled, tags, context_window, config_json) VALUES
('openrouter/anthropic/claude-3.5-sonnet', 'openrouter', 'Claude 3.5 Sonnet', 0, 3.0, 15.0, 30, 1000, 'basic', NULL, 1, '["chat", "coding", "vision"]', 200000, '{}'),
('openrouter/anthropic/claude-3.5-haiku', 'openrouter', 'Claude 3.5 Haiku', 0, 0.8, 4.0, 30, 1000, 'basic', NULL, 1, '["chat", "coding", "vision"]', 200000, '{}'),
('openrouter/anthropic/claude-3-opus', 'openrouter', 'Claude 3 Opus', 0, 15.0, 75.0, 30, 1000, 'vip', NULL, 1, '["chat", "coding", "vision"]', 200000, '{}'),
('openrouter/google/gemini-pro-1.5', 'openrouter', 'Gemini 1.5 Pro', 0, 1.25, 5.0, 30, 1000, 'basic', NULL, 1, '["chat", "coding", "vision"]', 2000000, '{}'),
('openrouter/google/gemini-flash-1.5', 'openrouter', 'Gemini 1.5 Flash', 0, 0.075, 0.3, 30, 1000, 'basic', NULL, 1, '["chat", "coding", "vision"]', 2000000, '{}'),
('openrouter/meta-llama/llama-3.1-405b', 'openrouter', 'Llama 3.1 405B', 0, 2.7, 9.0, 30, 1000, 'vip', NULL, 1, '["chat", "coding"]', 131072, '{}'),
('openrouter/meta-llama/llama-3.1-70b', 'openrouter', 'Llama 3.1 70B', 0, 0.8, 0.9, 30, 1000, 'basic', NULL, 1, '["chat", "coding"]', 131072, '{}'),
('openrouter/mistralai/mistral-large', 'openrouter', 'Mistral Large', 0, 2.0, 6.0, 30, 1000, 'basic', NULL, 1, '["chat", "coding"]', 128000, '{}'),
('openrouter/mistralai/mistral-nemo', 'openrouter', 'Mistral Nemo', 0, 0.15, 0.15, 30, 1000, 'basic', NULL, 1, '["chat", "coding"]', 128000, '{}'),
('openrouter/qwen/qwen-2.5-72b', 'openrouter', 'Qwen 2.5 72B', 0, 0.4, 0.4, 30, 1000, 'basic', NULL, 1, '["chat", "coding"]', 131072, '{}'),
('openrouter/qwen/qwen-2.5-7b', 'openrouter', 'Qwen 2.5 7B', 1, 0.07, 0.07, 30, 1000, 'free', NULL, 1, '["chat", "coding"]', 131072, '{}');

-- ========== 觸發器：自動更新 updated_at ==========
CREATE TRIGGER IF NOT EXISTS trg_provider_config_updated
AFTER UPDATE ON provider_config
BEGIN
  UPDATE provider_config SET updated_at = datetime('now') WHERE provider = NEW.provider;
END;

CREATE TRIGGER IF NOT EXISTS trg_model_config_updated
AFTER UPDATE ON model_config
BEGIN
  UPDATE model_config SET updated_at = datetime('now') WHERE model_id = NEW.model_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_tier_config_updated
AFTER UPDATE ON tier_config
BEGIN
  UPDATE tier_config SET updated_at = datetime('now') WHERE tier = NEW.tier;
END;

CREATE TRIGGER IF NOT EXISTS trg_user_quotas_updated
AFTER UPDATE ON user_quotas
BEGIN
  UPDATE user_quotas SET updated_at = datetime('now') WHERE user_id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_system_config_updated
AFTER UPDATE ON system_config
BEGIN
  UPDATE system_config SET updated_at = datetime('now') WHERE key = NEW.key;
END;

-- ========== 視圖：用戶完整額度資訊 ==========
CREATE VIEW IF NOT EXISTS v_user_quota_summary AS
SELECT 
  u.id AS user_id,
  u.username,
  u.email,
  uq.tier,
  tc.display_name AS tier_name,
  tc.daily_free_tokens,
  tc.monthly_free_tokens,
  tc.rpm_limit,
  tc.rpd_limit,
  tc.billing_limit_usd,
  tc.spread_discount_pct,
  tc.can_use_paid_models,
  uq.daily_free_tokens_used,
  uq.monthly_free_tokens_used,
  (tc.daily_free_tokens - uq.daily_free_tokens_used) AS daily_free_remaining,
  (tc.monthly_free_tokens - uq.monthly_free_tokens_used) AS monthly_free_remaining,
  uq.total_paid_usd_spent,
  ub.balance_usd,
  ub.locked_usd,
  (ub.balance_usd - ub.locked_usd) AS available_usd,
  uq.daily_reset_date,
  uq.monthly_reset_date
FROM users u
LEFT JOIN user_quotas uq ON u.id = uq.user_id
LEFT JOIN tier_config tc ON uq.tier = tc.tier
LEFT JOIN user_balances ub ON u.id = ub.user_id;

-- ========== 視圖：模型完整資訊 (含供應商) ==========
CREATE VIEW IF NOT EXISTS v_model_full AS
SELECT 
  m.model_id,
  m.provider,
  p.display_name AS provider_name,
  p.is_free_provider,
  p.enabled AS provider_enabled,
  m.display_name,
  m.is_free,
  m.input_per_1k,
  m.output_per_1k,
  m.rpm_limit,
  m.rpd_limit,
  m.min_tier,
  m.max_tier,
  m.enabled AS model_enabled,
  m.tags,
  m.context_window,
  m.config_json,
  (m.enabled = 1 AND p.enabled = 1) AS fully_enabled
FROM model_config m
JOIN provider_config p ON m.provider = p.provider;