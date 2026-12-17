/**
 * Shared configuration types for chitai-live ecosystem
 * Used by: apps/api, apps/groq-api, frontend admin
 */

// ========== 供應商配置 ==========
export interface ProviderConfig {
  provider: string;
  display_name: string;
  is_free_provider: boolean;
  base_url: string | null;
  api_key_env: string | null;
  rpm_limit: number;
  enabled: boolean;
  config_json: Record<string, any>;
  updated_at: string;
}

// ========== 模型配置 ==========
export interface ModelConfig {
  model_id: string;
  provider: string;
  display_name: string | null;
  is_free: boolean;
  input_per_1k: number;
  output_per_1k: number;
  rpm_limit: number | null;
  rpd_limit: number | null;
  min_tier: TierName;
  max_tier: TierName | null;
  enabled: boolean;
  tags: string[];
  context_window: number | null;
  config_json: Record<string, any>;
  updated_at: string;
}

// 合併供應商資訊的完整模型視圖
export interface ModelFull extends ModelConfig {
  provider_name: string;
  provider_enabled: boolean;
  is_free_provider: boolean;
  fully_enabled: boolean;
}

// ========== 階層配置 ==========
export type TierName = 'free' | 'basic' | 'vip' | 'admin';

export interface TierConfig {
  tier: TierName;
  display_name: string;
  daily_free_tokens: number;
  monthly_free_tokens: number;
  rpm_limit: number;
  rpd_limit: number;
  billing_limit_usd: number;
  spread_discount_pct: number;
  can_use_paid_models: boolean;
  priority: number;
  config_json: Record<string, any>;
  updated_at: string;
}

// ========== 用戶額度 ==========
export interface UserQuota {
  user_id: number;
  tier: TierName;
  daily_free_tokens_used: number;
  daily_reset_date: string;
  monthly_free_tokens_used: number;
  monthly_reset_date: string;
  total_paid_input_tokens: number;
  total_paid_output_tokens: number;
  total_paid_usd_spent: number;
  billing_cycle_start: string | null;
  billing_cycle_end: string | null;
  updated_at: string;
}

// 用戶完整額度摘要 (含 tier config, balance)
export interface UserQuotaSummary {
  user_id: number;
  username: string | null;
  email: string | null;
  tier: TierName;
  tier_name: string;
  daily_free_tokens: number;
  monthly_free_tokens: number;
  rpm_limit: number;
  rpd_limit: number;
  billing_limit_usd: number;
  spread_discount_pct: number;
  can_use_paid_models: boolean;
  daily_free_tokens_used: number;
  monthly_free_tokens_used: number;
  daily_free_remaining: number;
  monthly_free_remaining: number;
  total_paid_usd_spent: number;
  balance_usd: number | null;
  locked_usd: number | null;
  available_usd: number | null;
  daily_reset_date: string;
  monthly_reset_date: string;
}

// ========== 系統配置 ==========
export interface SystemConfig {
  key: string;
  value: string;
  description: string | null;
  updated_at: string;
}

// 系統配置鍵值類型
export type SystemConfigKey =
  | 'global_spread_pct'
  | 'free_model_surcharge_pct'
  | 'default_tier'
  | 'maintenance_mode'
  | 'quota_reset_hour'
  | 'quota_reset_timezone';

export const SYSTEM_CONFIG_DEFAULTS: Record<SystemConfigKey, string> = {
  global_spread_pct: '2.5',
  free_model_surcharge_pct: '0',
  default_tier: 'free',
  maintenance_mode: '0',
  quota_reset_hour: '0',
  quota_reset_timezone: 'UTC',
};

// ========== 計費相關 ==========
export interface ModelPricing {
  model_id: string;
  is_free: boolean;
  input_per_1k: number;
  output_per_1k: number;
  rpm_limit: number | null;
  rpd_limit: number | null;
  min_tier: TierName;
}

export interface BillingEstimate {
  model_id: string;
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  base_cost_usd: number;
  spread_usd: number;
  total_cost_usd: number;
  is_free: boolean;
  free_tokens_used: number;
  free_tokens_remaining: number;
}

export interface ChargeResult {
  ok: boolean;
  error?: string;
  cost_usd?: number;
  locked_usd?: number;
  free_tokens_used?: number;
  free_tokens_remaining?: number;
}

export interface FinalizeResult {
  ok: boolean;
  error?: string;
  actual_cost_usd?: number;
  refund_usd?: number;
}

// ========== 管理員操作 ==========
export interface AdminConfigUpdate {
  // Provider
  provider?: Partial<Pick<ProviderConfig, 'is_free_provider' | 'enabled' | 'rpm_limit' | 'config_json'>>;
  // Model
  model?: Partial<Pick<ModelConfig, 'is_free' | 'input_per_1k' | 'output_per_1k' | 'min_tier' | 'max_tier' | 'enabled' | 'rpm_limit' | 'rpd_limit' | 'config_json'>>;
  // Tier
  tier?: Partial<Pick<TierConfig, 'daily_free_tokens' | 'monthly_free_tokens' | 'rpm_limit' | 'rpd_limit' | 'billing_limit_usd' | 'spread_discount_pct' | 'can_use_paid_models' | 'config_json'>>;
  // System
  system?: Partial<Record<SystemConfigKey, string>>;
}

export interface QuotaAdjustment {
  user_id: number;
  daily_free_tokens_delta?: number;
  monthly_free_tokens_delta?: number;
  reason: string;
}

// ========== 查詢過濾 ==========
export interface ModelFilter {
  provider?: string;
  is_free?: boolean;
  min_tier?: TierName;
  enabled?: boolean;
  tags?: string[];
  search?: string;
}

export interface ProviderFilter {
  enabled?: boolean;
  is_free_provider?: boolean;
}