/**
 * Configuration cache with TTL for D1-backed dynamic config
 * Used by: apps/api (Worker), apps/groq-api (Worker)
 */

import type {
  ProviderConfig,
  ModelConfig,
  ModelFull,
  TierConfig,
  UserQuota,
  UserQuotaSummary,
  SystemConfig,
  SystemConfigKey,
  ModelFilter,
  ProviderFilter,
  ModelPricing,
} from './types';

// R31 型別債：DB 列的 config_json/tags 是 TEXT 字串；
// types.ts 的介面是「已 parse」的應用層形狀。查詢用 row 型別，
// 出口才 JSON.parse 成介面。
type ProviderConfigRow = Omit<ProviderConfig, 'config_json'> & { config_json: string };
type ModelFullRow = Omit<ModelFull, 'config_json' | 'tags'> & { config_json: string; tags: string | null };
type TierConfigRow = Omit<TierConfig, 'config_json'> & { config_json: string };
type ModelConfigRow = Omit<ModelConfig, 'config_json' | 'tags'> & { config_json: string; tags: string | null };

// Cloudflare Worker Env type (minimal)
export interface Env {
  DB: D1Database;
  // GROQ_ROUTER?: any; // Service Binding
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
}

export interface D1PreparedStatement {
  bind(...values: any[]): D1PreparedStatement;
  first<T = any>(): Promise<T | null>;
  all<T = any>(): Promise<{ results: T[]; success: boolean }>;
  run(): Promise<{ success: boolean; meta: any }>;
}

interface CacheEntry<T> {
  data: T;
  expiry: number;
}

export class ConfigCache {
  private cache = new Map<string, CacheEntry<any>>();
  private readonly DEFAULT_TTL = 30_000; // 30 seconds
  private readonly LONG_TTL = 5 * 60_000; // 5 minutes for tier/system config

  constructor(private env: Env, private customTTL?: Map<string, number>) {}

  // ========== Generic cache helper ==========
  private async getOrFetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    ttl?: number
  ): Promise<T> {
    const now = Date.now();
    const entry = this.cache.get(key);
    
    if (entry && entry.expiry > now) {
      return entry.data;
    }

    const data = await fetcher();
    const expiry = now + (ttl ?? this.customTTL?.get(key) ?? this.DEFAULT_TTL);
    this.cache.set(key, { data, expiry });
    return data;
  }

  invalidate(key: string): void {
    this.cache.delete(key);
  }

  invalidatePattern(pattern: string): void {
    const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    for (const key of this.cache.keys()) {
      if (regex.test(key)) {
        this.cache.delete(key);
      }
    }
  }

  invalidateAll(): void {
    this.cache.clear();
  }

  // ========== Provider Config ==========
  async getProviders(filter?: ProviderFilter): Promise<ProviderConfig[]> {
    const cacheKey = `providers:${JSON.stringify(filter || {})}`;
    return this.getOrFetch(cacheKey, async () => {
      let sql = 'SELECT * FROM provider_config WHERE 1=1';
      const params: any[] = [];
      
      if (filter?.enabled !== undefined) {
        sql += ' AND enabled = ?';
        params.push(filter.enabled ? 1 : 0);
      }
      if (filter?.is_free_provider !== undefined) {
        sql += ' AND is_free_provider = ?';
        params.push(filter.is_free_provider ? 1 : 0);
      }
      sql += ' ORDER BY provider';
      
      const result = await this.env.DB.prepare(sql).bind(...params).all<ProviderConfigRow>();
      return result.results.map(r => ({
        ...r,
        is_free_provider: Boolean(r.is_free_provider),
        enabled: Boolean(r.enabled),
        config_json: JSON.parse(r.config_json || '{}'),
      }));
    }, this.LONG_TTL);
  }

  async getProvider(provider: string): Promise<ProviderConfig | null> {
    const providers = await this.getProviders({ enabled: true });
    return providers.find(p => p.provider === provider) || null;
  }

  // ========== Model Config ==========
  async getModels(filter?: ModelFilter): Promise<ModelFull[]> {
    const cacheKey = `models:${JSON.stringify(filter || {})}`;
    return this.getOrFetch(cacheKey, async () => {
      let sql = `
        SELECT m.*, p.display_name as provider_name, p.is_free_provider, p.enabled as provider_enabled,
               (m.enabled = 1 AND p.enabled = 1) as fully_enabled
        FROM model_config m
        JOIN provider_config p ON m.provider = p.provider
        WHERE 1=1
      `;
      const params: any[] = [];

      if (filter?.provider) {
        sql += ' AND m.provider = ?';
        params.push(filter.provider);
      }
      if (filter?.is_free !== undefined) {
        sql += ' AND m.is_free = ?';
        params.push(filter.is_free ? 1 : 0);
      }
      if (filter?.min_tier) {
        const tierOrder: Record<string, number> = { free: 0, basic: 1, vip: 2, admin: 3 };
        sql += ' AND (m.min_tier IS NULL OR ? >= COALESCE((SELECT priority FROM tier_config WHERE tier = m.min_tier), 0))';
        params.push(tierOrder[filter.min_tier] ?? 0);
      }
      if (filter?.enabled !== undefined) {
        sql += ' AND m.enabled = ?';
        params.push(filter.enabled ? 1 : 0);
      }
      if (filter?.tags && filter.tags.length > 0) {
        // SQLite JSON search for tags array
        const tagConditions = filter.tags.map(() => "m.tags LIKE ?").join(' OR ');
        sql += ` AND (${tagConditions})`;
        filter.tags.forEach(tag => params.push(`%"${tag}"%`));
      }
      if (filter?.search) {
        sql += ' AND (m.model_id LIKE ? OR m.display_name LIKE ?)';
        params.push(`%${filter.search}%`, `%${filter.search}%`);
      }

      sql += ' ORDER BY p.provider, m.model_id';

      const result = await this.env.DB.prepare(sql).bind(...params).all<ModelFullRow>();
      return result.results.map(r => ({
        ...r,
        is_free: Boolean(r.is_free),
        enabled: Boolean(r.enabled),
        provider_enabled: Boolean(r.provider_enabled),
        is_free_provider: Boolean(r.is_free_provider),
        fully_enabled: Boolean(r.fully_enabled),
        tags: JSON.parse(r.tags || '[]'),
        config_json: JSON.parse(r.config_json || '{}'),
      }));
    }, this.DEFAULT_TTL);
  }

  async getModel(modelId: string): Promise<ModelFull | null> {
    const models = await this.getModels({ enabled: true });
    return models.find(m => m.model_id === modelId) || null;
  }

  async getModelPricing(modelId: string): Promise<ModelPricing | null> {
    const model = await this.getModel(modelId);
    if (!model) return null;
    return {
      model_id: model.model_id,
      is_free: model.is_free,
      input_per_1k: model.input_per_1k,
      output_per_1k: model.output_per_1k,
      rpm_limit: model.rpm_limit,
      rpd_limit: model.rpd_limit,
      min_tier: model.min_tier,
    };
  }

  // ========== Tier Config ==========
  async getTier(tier: string): Promise<TierConfig | null> {
    return this.getOrFetch(`tier:${tier}`, async () => {
      const result = await this.env.DB.prepare(
        'SELECT * FROM tier_config WHERE tier = ?'
      ).bind(tier).first<TierConfigRow>();
      
      if (!result) return null;
      return {
        ...result,
        can_use_paid_models: Boolean(result.can_use_paid_models),
        config_json: JSON.parse(result.config_json || '{}'),
      };
    }, this.LONG_TTL);
  }

  async getAllTiers(): Promise<TierConfig[]> {
    return this.getOrFetch('tiers:all', async () => {
      const result = await this.env.DB.prepare(
        'SELECT * FROM tier_config ORDER BY priority'
      ).all<TierConfigRow>();
      return result.results.map(r => ({
        ...r,
        can_use_paid_models: Boolean(r.can_use_paid_models),
        config_json: JSON.parse(r.config_json || '{}'),
      }));
    }, this.LONG_TTL);
  }

  // ========== User Quotas ==========
  async getUserQuota(userId: number): Promise<UserQuota | null> {
    return this.getOrFetch(`quota:${userId}`, async () => {
      const result = await this.env.DB.prepare(
        'SELECT * FROM user_quotas WHERE user_id = ?'
      ).bind(userId).first<UserQuota>();
      return result;
    }, 10_000); // Shorter TTL for user-specific data
  }

  async getUserQuotaSummary(userId: number): Promise<UserQuotaSummary | null> {
    return this.getOrFetch(`quota:summary:${userId}`, async () => {
      const result = await this.env.DB.prepare(
        `SELECT * FROM v_user_quota_summary WHERE user_id = ?`
      ).bind(userId).first<UserQuotaSummary>();
      return result;
    }, 10_000);
  }

  // ========== System Config ==========
  async getSystemConfig(key: SystemConfigKey): Promise<string> {
    return this.getOrFetch(`system:${key}`, async () => {
      const result = await this.env.DB.prepare(
        'SELECT value FROM system_config WHERE key = ?'
      ).bind(key).first<{ value: string }>();
      return result?.value ?? '';
    }, this.LONG_TTL);
  }

  async getSystemConfigNumber(key: SystemConfigKey): Promise<number> {
    const value = await this.getSystemConfig(key);
    return parseFloat(value) || 0;
  }

  async getAllSystemConfig(): Promise<SystemConfig[]> {
    return this.getOrFetch('system:all', async () => {
      const result = await this.env.DB.prepare(
        'SELECT * FROM system_config ORDER BY key'
      ).all<SystemConfig>();
      return result.results;
    }, this.LONG_TTL);
  }

  // ========== Admin Invalidation ==========
  /** Call after any admin config update */
  invalidateProvider(provider?: string): void {
    if (provider) {
      this.invalidate(`providers:*`);
      this.invalidate(`models:*`);
    } else {
      this.invalidatePattern('providers:*');
      this.invalidatePattern('models:*');
    }
  }

  invalidateModel(modelId?: string): void {
    this.invalidatePattern('models:*');
    if (modelId) this.invalidate(`model:${modelId}`);
  }

  invalidateTier(tier?: string): void {
    if (tier) {
      this.invalidate(`tier:${tier}`);
      this.invalidate('tiers:all');
    } else {
      this.invalidatePattern('tier:*');
      this.invalidate('tiers:all');
    }
    // Tier changes affect user quotas and model filtering
    this.invalidatePattern('quota:*');
    this.invalidatePattern('models:*');
  }

  invalidateUserQuota(userId: number): void {
    this.invalidate(`quota:${userId}`);
    this.invalidate(`quota:summary:${userId}`);
  }

  invalidateSystem(key?: SystemConfigKey): void {
    if (key) {
      this.invalidate(`system:${key}`);
    } else {
      this.invalidatePattern('system:*');
    }
    // System config changes may affect billing
    this.invalidatePattern('quota:*');
    this.invalidatePattern('models:*');
  }

  // ========== Batch Preload (for startup) ==========
  async preloadAll(): Promise<void> {
    await Promise.all([
      this.getProviders({ enabled: true }),
      this.getModels({ enabled: true }),
      this.getAllTiers(),
      this.getAllSystemConfig(),
    ]);
  }
}

// ========== Singleton factory (for Worker) ==========
let cacheInstance: ConfigCache | null = null;

export function getConfigCache(env: Env): ConfigCache {
  if (!cacheInstance) {
    cacheInstance = new ConfigCache(env);
  }
  return cacheInstance;
}

export function resetConfigCache(): void {
  cacheInstance = null;
}