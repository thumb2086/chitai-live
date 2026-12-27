/**
 * Billing service using dynamic configuration from D1
 * Handles: free quota checking, USD charging, cost estimation
 */

import type { Env } from './cache';
import { ConfigCache } from './cache';
import type {
  TierName,
  ModelPricing,
  BillingEstimate,
  ChargeResult,
  FinalizeResult,
  UserQuota,
  UserQuotaSummary,
  TierConfig,
} from './types';

export class BillingService {
  private cache: ConfigCache;
  constructor(private env: Env, cache?: ConfigCache) {
    this.cache = cache || new ConfigCache(env);
  }

  /**
   * 取得用戶額度列；不存在就建立預設列。
   * 原本只有 CREATE TABLE，沒有任何人 INSERT user_quotas，
   * 所以新用戶第一次聊天計費就丟「User quota not found」→ 500。
   */
  private async ensureUserQuota(userId: number): Promise<UserQuota | null> {
    const existing = await this.cache!.getUserQuota(userId);
    if (existing) return existing;
    const defaultTier = (await this.cache!.getSystemConfig('default_tier')) || 'free';
    await this.env.DB.prepare(
      'INSERT OR IGNORE INTO user_quotas (user_id, tier) VALUES (?, ?)'
    ).bind(userId, defaultTier).run();
    return this.cache!.getUserQuota(userId);
  }

  // ========== Cost Estimation ==========
  async estimateCost(
    userId: number,
    modelId: string,
    estimatedInputTokens: number,
    estimatedOutputTokens: number
  ): Promise<BillingEstimate> {
    const [pricing, quota, tier, spreadPct] = await Promise.all([
      this.cache.getModelPricing(modelId),
      this.ensureUserQuota(userId),
      this.getUserTierConfig(userId),
      this.cache.getSystemConfigNumber('global_spread_pct'),
    ]);

    if (!pricing) {
      throw new Error(`Model ${modelId} not found or not enabled`);
    }

    if (!quota) {
      throw new Error(`User ${userId} quota not found`);
    }

    if (!tier) {
      throw new Error(`Tier ${quota.tier} not configured`);
    }

    const isFreeModel = pricing.is_free;
    const baseCost = isFreeModel
      ? 0
      : (estimatedInputTokens / 1000) * pricing.input_per_1k +
        (estimatedOutputTokens / 1000) * pricing.output_per_1k;

    const spreadUsd = baseCost * (spreadPct / 100);
    const totalCost = baseCost + spreadUsd;

    // Free model quota check
    let freeTokensUsed = 0;
    let freeTokensRemaining = 0;
    if (isFreeModel) {
      const dailyLimit = tier.daily_free_tokens;
      const monthlyLimit = tier.monthly_free_tokens;
      const estimatedTokens = estimatedInputTokens + estimatedOutputTokens;
      freeTokensUsed = estimatedTokens;
      freeTokensRemaining = Math.min(
        dailyLimit - quota.daily_free_tokens_used,
        monthlyLimit - quota.monthly_free_tokens_used
      );
    }

    return {
      model_id: modelId,
      estimated_input_tokens: estimatedInputTokens,
      estimated_output_tokens: estimatedOutputTokens,
      base_cost_usd: baseCost,
      spread_usd: spreadUsd,
      total_cost_usd: totalCost,
      is_free: isFreeModel,
      free_tokens_used: freeTokensUsed,
      free_tokens_remaining: Math.max(0, freeTokensRemaining),
    };
  }

  // ========== Pre-flight Check & Charge (Lock) ==========
  async checkAndCharge(
    userId: number,
    modelId: string,
    estimatedInputTokens: number,
    estimatedOutputTokens: number
  ): Promise<ChargeResult> {
    const estimate = await this.estimateCost(
      userId,
      modelId,
      estimatedInputTokens,
      estimatedOutputTokens
    );

    if (estimate.is_free) {
      return this.checkFreeQuota(userId, estimate);
    }

    return this.checkAndLockUsdBalance(userId, estimate);
  }

  // ----- Free Model Quota Check -----
  private async checkFreeQuota(userId: number, estimate: BillingEstimate): Promise<ChargeResult> {
    const quota = await this.cache.getUserQuota(userId);
    const tier = await this.getUserTierConfig(userId);
    
    if (!quota || !tier) {
      return { ok: false, error: 'Quota or tier not found' };
    }

    const dailyRemaining = tier.daily_free_tokens - quota.daily_free_tokens_used;
    const monthlyRemaining = tier.monthly_free_tokens - quota.monthly_free_tokens_used;
    const needed = estimate.free_tokens_used;

    if (dailyRemaining < needed) {
      return {
        ok: false,
        error: `Daily free quota exceeded. Used ${quota.daily_free_tokens_used}/${tier.daily_free_tokens}, need ${needed} more.`,
        free_tokens_remaining: dailyRemaining,
      };
    }

    if (monthlyRemaining < needed) {
      return {
        ok: false,
        error: `Monthly free quota exceeded. Used ${quota.monthly_free_tokens_used}/${tier.monthly_free_tokens}, need ${needed} more.`,
        free_tokens_remaining: monthlyRemaining,
      };
    }

    // Deduct free quota immediately (optimistic, will adjust on finalize)
    await this.env.DB.prepare(`
      UPDATE user_quotas SET
        daily_free_tokens_used = daily_free_tokens_used + ?,
        monthly_free_tokens_used = monthly_free_tokens_used + ?,
        updated_at = datetime('now')
      WHERE user_id = ?
    `).bind(needed, needed, userId).run();

    // Invalidate cache
    this.cache?.invalidateUserQuota(userId);

    return {
      ok: true,
      cost_usd: 0,
      free_tokens_used: needed,
      free_tokens_remaining: dailyRemaining - needed,
    };
  }

  // ----- Paid Model USD Balance Check & Lock -----
  private async checkAndLockUsdBalance(userId: number, estimate: BillingEstimate): Promise<ChargeResult> {
    const balance = await this.env.DB.prepare(
      `SELECT balance_usd, locked_usd FROM user_balances WHERE user_id = ?`
    ).bind(userId).first<{ balance_usd: number; locked_usd: number }>();

    if (!balance) {
      return { ok: false, error: 'User balance not found. Please contact support.' };
    }

    const available = balance.balance_usd - balance.locked_usd;
    const totalCost = estimate.total_cost_usd;

    if (available < totalCost) {
      return {
        ok: false,
        error: `Insufficient USD balance. Need $${totalCost.toFixed(4)}, available $${available.toFixed(4)}. Please top up.`,
      };
    }

    // Lock the amount
    await this.env.DB.prepare(`
      UPDATE user_balances SET
        locked_usd = locked_usd + ?,
        updated_at = datetime('now')
      WHERE user_id = ?
    `).bind(totalCost, userId).run();

    // Record USD payment transaction in user_balances tracking (no crypto_transactions for USD)
    // The user_balances table already tracks balance_usd, locked_usd, total_spent_usd
    // We'll update total_spent_usd on finalize

    return {
      ok: true,
      cost_usd: totalCost,
      locked_usd: totalCost,
    };
  }

  // ========== Finalize Charge (After Actual Usage) ==========
  async finalizeCharge(
    userId: number,
    modelId: string,
    actualInputTokens: number,
    actualOutputTokens: number,
    lockedCostUsd: number
  ): Promise<FinalizeResult> {
    const pricing = await this.cache.getModelPricing(modelId);
    if (!pricing) {
      throw new Error(`Model ${modelId} not found`);
    }

    if (pricing.is_free) {
      // Free model: adjust quota based on actual vs estimated
      return this.finalizeFreeModel(userId, modelId, actualInputTokens, actualOutputTokens, lockedCostUsd);
    }

    return this.finalizePaidModel(userId, modelId, actualInputTokens, actualOutputTokens, lockedCostUsd);
  }

  // ----- Free Model Finalize -----
  private async finalizeFreeModel(
    userId: number,
    modelId: string,
    actualInputTokens: number,
    actualOutputTokens: number,
    _lockedCostUsd: number
  ): Promise<FinalizeResult> {
    const actualTokens = actualInputTokens + actualOutputTokens;
    // The quota was already deducted at check time based on estimate
    // We could adjust here if needed, but for simplicity we accept the estimate
    // In production, you might want to true-up based on actual usage
    
    await this.env.DB.prepare(`
      UPDATE user_quotas SET
        total_paid_input_tokens = total_paid_input_tokens + ?,
        total_paid_output_tokens = total_paid_output_tokens + ?,
        updated_at = datetime('now')
      WHERE user_id = ?
    `).bind(actualInputTokens, actualOutputTokens, userId).run();

    this.cache?.invalidateUserQuota(userId);

    return { ok: true, actual_cost_usd: 0 };
  }

  // ----- Paid Model Finalize -----
  private async finalizePaidModel(
    userId: number,
    modelId: string,
    actualInputTokens: number,
    actualOutputTokens: number,
    lockedCostUsd: number
  ): Promise<FinalizeResult> {
    const pricing = await this.cache.getModelPricing(modelId);
    if (!pricing) throw new Error('Pricing not found');

    const spreadPct = await this.cache.getSystemConfigNumber('global_spread_pct');
    const userTier = await this.getUserTierConfig(userId);
    const discount = userTier?.spread_discount_pct || 0;
    const effectiveSpread = spreadPct * (1 - discount / 100);

    const actualBaseCost = 
      (actualInputTokens / 1000) * pricing.input_per_1k +
      (actualOutputTokens / 1000) * pricing.output_per_1k;
    const actualSpread = actualBaseCost * (effectiveSpread / 100);
    const actualTotalCost = actualBaseCost + actualSpread;

    const refund = lockedCostUsd - actualTotalCost;

    // Update balance: deduct actual cost, release lock, add to spent
    await this.env.DB.prepare(`
      UPDATE user_balances SET
        locked_usd = locked_usd - ?,
        balance_usd = balance_usd - ?,
        total_spent_usd = total_spent_usd + ?,
        updated_at = datetime('now')
      WHERE user_id = ?
    `).bind(lockedCostUsd, actualTotalCost, actualTotalCost, userId).run();

    // Update quota spent tracking
    await this.env.DB.prepare(`
      UPDATE user_quotas SET
        total_paid_input_tokens = total_paid_input_tokens + ?,
        total_paid_output_tokens = total_paid_output_tokens + ?,
        total_paid_usd_spent = total_paid_usd_spent + ?,
        updated_at = datetime('now')
      WHERE user_id = ?
    `).bind(actualInputTokens, actualOutputTokens, actualTotalCost, userId).run();

    // No crypto_transactions for USD payments (user_balances tracks USD spending)

    this.cache?.invalidateUserQuota(userId);

    return {
      ok: true,
      actual_cost_usd: actualTotalCost,
      refund_usd: refund > 0 ? refund : 0,
    };
  }

  // ========== Helper: Get User Tier Config ==========
  private async getUserTierConfig(userId: number): Promise<TierConfig | null> {
    const quota = await this.cache.getUserQuota(userId);
    if (!quota) return null;
    return this.cache.getTier(quota.tier);
  }

  // ========== Quota Reset (Daily/Monthly Cron) ==========
  async resetDailyQuotas(): Promise<number> {
    const today = new Date().toISOString().split('T')[0];
    const result = await this.env.DB.prepare(`
      UPDATE user_quotas SET
        daily_free_tokens_used = 0,
        daily_reset_date = ?,
        updated_at = datetime('now')
      WHERE daily_reset_date < ?
    `).bind(today, today).run();
    
    this.cache?.invalidatePattern('quota:*');
    return result.meta.changes || 0;
  }

  async resetMonthlyQuotas(): Promise<number> {
    const thisMonth = new Date().toISOString().slice(0, 7) + '-01';
    const result = await this.env.DB.prepare(`
      UPDATE user_quotas SET
        monthly_free_tokens_used = 0,
        monthly_reset_date = ?,
        updated_at = datetime('now')
      WHERE monthly_reset_date < ?
    `).bind(thisMonth, thisMonth).run();
    
    this.cache?.invalidatePattern('quota:*');
    return result.meta.changes || 0;
  }

  // ========== Admin: Manual Quota Adjustment ==========
  async adjustQuota(userId: number, dailyDelta: number, monthlyDelta: number, reason: string): Promise<void> {
    await this.env.DB.prepare(`
      UPDATE user_quotas SET
        daily_free_tokens_used = MAX(0, daily_free_tokens_used + ?),
        monthly_free_tokens_used = MAX(0, monthly_free_tokens_used + ?),
        updated_at = datetime('now')
      WHERE user_id = ?
    `).bind(dailyDelta, monthlyDelta, userId).run();

    // Log admin action（admin_logs 的主體欄位是 admin_id NOT NULL，不是 user_id）。
    // 這裡是系統自動調整、沒有操作者，因此用被調整的用戶當主體並在 details 裡註明。
    await this.env.DB.prepare(`
      INSERT INTO admin_logs (admin_id, action, details, created_at)
      VALUES (?, 'quota_adjust', ?, datetime('now'))
    `).bind(userId, JSON.stringify({ userId, dailyDelta, monthlyDelta, reason })).run();

    this.cache?.invalidateUserQuota(userId);
  }

  // ========== Admin: Set User Tier ==========
  async setUserTier(userId: number, tier: TierName): Promise<void> {
    // tier 只存在 user_quotas（users 表沒有這個欄位；原本多寫一條 UPDATE users SET tier 必爆）。
    await this.ensureUserQuota(userId);
    await this.env.DB.prepare(`
      UPDATE user_quotas SET tier = ?, updated_at = datetime('now') WHERE user_id = ?
    `).bind(tier, userId).run();

    // Sync to groq-router KV (via Service Binding)
    // TODO: Implement when Service Binding is ready

    this.cache?.invalidateUserQuota(userId);
  }
}