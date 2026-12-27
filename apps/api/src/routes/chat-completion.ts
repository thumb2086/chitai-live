/**
 * Chat Completion Routes with Dynamic Billing
 * Integrates: free quota check, USD charging, groq-router Service Binding
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { jwtVerify } from 'jose';
import type { Env, User } from '../auth';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ConfigCache } from '../lib/config/cache';
import { BillingService } from '../lib/config/billing';

export interface ChatEnv extends Env {
  DB: D1Database;
  KV: KVNamespace;
  GROQ_ROUTER?: any; // Service Binding
  // 服務間 JWT 簽章（只在 Cloudflare secret，不進版控）
  SERVICE_JWT_SECRET?: string;
  // wrangler.toml [vars] GROQ_ROUTER_URL；KEY 只在 Worker secret
  GROQ_ROUTER_URL?: string;
  GROQ_ROUTER_KEY?: string;
}

const app = new Hono<{ Bindings: ChatEnv; Variables: { user: User } }>();

// ========== Auth Middleware ==========
const authMiddleware = async (c: any, next: any) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return c.json({ ok: false, error: 'Unauthorized' }, 401);
  const token = authHeader.slice(7);
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(c.env.JWT_SECRET), {
      algorithms: ['HS256'],
      issuer: c.env.JWT_ISSUER,
      audience: c.env.JWT_AUDIENCE,
    });
    const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first();
    if (!user) return c.json({ ok: false, error: 'User not found' }, 404);
    c.set('user', user);
    await next();
  } catch {
    return c.json({ ok: false, error: 'Invalid token' }, 401);
  }
};

// ========== Schemas ==========
const chatCompletionSchema = z.object({
  model: z.string().min(1),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant', 'tool']),
    content: z.string(),
    name: z.string().optional(),
    tool_calls: z.any().optional(),
    tool_call_id: z.string().optional(),
  })).min(1),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().optional(),
  top_p: z.number().min(0).max(1).optional(),
  stream: z.boolean().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
});

// ========== Helpers ==========
function estimateTokens(messages: any[]): { input: number; output: number } {
  // Rough estimation: ~4 chars per token for Chinese, ~3 for English
  const totalChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  const estimatedInput = Math.ceil(totalChars / 3.5);
  const estimatedOutput = Math.min(4096, Math.max(500, estimatedInput * 0.5));
  return { input: estimatedInput, output: estimatedOutput };
}

async function signUserToken(env: ChatEnv, userId: number, model: string, tier: string): Promise<string> {
  const secret = new TextEncoder().encode(env.SERVICE_JWT_SECRET || env.JWT_SECRET);
  const now = Math.floor(Date.now() / 1000);
  
  const payload = {
    sub: `user:${userId}`,
    aud: 'groq-router',
    iss: 'chitai-live-api',
    scope: `model:${model}`,
    tier: tier,
    iat: now,
    exp: now + 300, // 5 minutes
  };
  
  const { SignJWT } = await import('jose');
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(now)
    .setIssuer('chitai-live-api')
    .setAudience('groq-router')
    .setExpirationTime(now + 300)
    .sign(secret);
}

// ========== Routes ==========

app.use('/chat/*', authMiddleware);

app.post('/chat/completions', zValidator('json', chatCompletionSchema), async (c) => {
  try {
  const user = c.get('user');
  const body = c.req.valid('json');
  const { model, messages, temperature, max_tokens, top_p, stream, stop } = body;

  // 1. Get services
  const cache = new ConfigCache(c.env);
  const billing = new BillingService(c.env, cache);

  // 2. Estimate tokens
  const { input: estimatedInput, output: estimatedOutput } = estimateTokens(messages);
  
  // 3. Check user quota and charge
  const chargeResult = await billing.checkAndCharge(user.id, model, estimatedInput, estimatedOutput);
  if (!chargeResult.ok) {
    return c.json({ 
      ok: false, 
      error: chargeResult.error,
      code: chargeResult.error?.includes('quota') ? 'QUOTA_EXCEEDED' : 
            chargeResult.error?.includes('balance') ? 'INSUFFICIENT_BALANCE' : 'BILLING_ERROR',
      free_tokens_remaining: chargeResult.free_tokens_remaining,
    }, chargeResult.error?.includes('quota') ? 402 : 402);
  }

  // 4. Get user tier for JWT
  const quota = await cache.getUserQuota(user.id);
  const tier = quota?.tier || 'free';

  // 5. Sign user token for groq-router
  const userToken = await signUserToken(c.env, user.id, model, tier);

  // 6. Call groq-router via Service Binding (direct Worker-to-Worker RPC)
  let response: Response;
  let actualInputTokens = estimatedInput;
  let actualOutputTokens = estimatedOutput;

  try {
    // Use Service Binding for direct Worker-to-Worker communication (no network timeout)
    if (c.env.GROQ_ROUTER) {
      // Service Binding RPC call - calls groq-router's fetch handler directly
      response = await c.env.GROQ_ROUTER.fetch('https://groq-router/internal/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Token': userToken,
          'X-User-ID': user.id.toString(),
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens,
          top_p,
          stream: false,
          stop,
        }),
      });
    } else {
      // Fallback to HTTP (for local dev)
      const routerUrl = c.env.GROQ_ROUTER_URL || 'https://groq.zixilive.dpdns.org';
      const routerKey = c.env.GROQ_ROUTER_KEY || 'ak_me';
      
      response = await fetch(`${routerUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${routerKey}`,
          'X-User-Token': userToken,
          'X-User-ID': user.id.toString(),
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens,
          top_p,
          stream: false,
          stop,
        }),
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      // Refund on error
      if (chargeResult.locked_usd) {
        await billing.finalizeCharge(user.id, model, 0, 0, chargeResult.locked_usd);
      }
      return c.json({ ok: false, error: `Groq Router error: ${errorText}` }, response.status as ContentfulStatusCode);
    }

    const data: Record<string, any> = await response.json();
    
    // Extract actual token usage
    if (data.usage) {
      actualInputTokens = data.usage.prompt_tokens || estimatedInput;
      actualOutputTokens = data.usage.completion_tokens || estimatedOutput;
    }

    // 7. Finalize billing (adjust for actual usage)
    const finalizeResult = await billing.finalizeCharge(
      user.id, 
      model, 
      actualInputTokens, 
      actualOutputTokens, 
      chargeResult.locked_usd || 0
    );

    // 8. Add billing info to response
    return c.json({
      ...data,
      _billing: {
        model,
        estimated: { input: estimatedInput, output: estimatedOutput },
        actual: { input: actualInputTokens, output: actualOutputTokens },
        cost_usd: finalizeResult.actual_cost_usd || 0,
        is_free: chargeResult.cost_usd === 0,
        free_tokens_remaining: chargeResult.free_tokens_remaining,
      },
    });

  } catch (error: any) {
    // Refund on exception
    if (chargeResult.locked_usd) {
      await billing.finalizeCharge(user.id, model, 0, 0, chargeResult.locked_usd);
    }
    console.error('Chat completion error:', error);
    return c.json({ ok: false, error: error.message || 'Internal error' }, 500);
  }
  } catch (outerError: any) {
    console.error('Chat completion outer error:', outerError);
    return c.json({ ok: false, error: outerError?.message || 'Internal error', stack: outerError?.stack, stage: 'billing_or_cache' }, 500);
  }
});

// POST /api/v1/chat/completions/stream (Server-Sent Events)
app.post('/chat/completions/stream', zValidator('json', chatCompletionSchema), async (c) => {
  const user = c.get('user');
  const body = c.req.valid('json');
  const { model, messages, temperature, max_tokens, top_p, stop } = body;

  const cache = new ConfigCache(c.env);
  const billing = new BillingService(c.env, cache);

  const { input: estimatedInput, output: estimatedOutput } = estimateTokens(messages);
  
  const chargeResult = await billing.checkAndCharge(user.id, model, estimatedInput, estimatedOutput);
  if (!chargeResult.ok) {
    return c.json({ 
      ok: false, 
      error: chargeResult.error,
      code: chargeResult.error?.includes('quota') ? 'QUOTA_EXCEEDED' : 'INSUFFICIENT_BALANCE',
    }, 402);
  }

  const quota = await cache.getUserQuota(user.id);
  const tier = quota?.tier || 'free';
  const userToken = await signUserToken(c.env, user.id, model, tier);

  // Stream from groq-router
  let response: Response;
  try {
    if (c.env.GROQ_ROUTER) {
      response = await c.env.GROQ_ROUTER.fetch('https://groq-router/internal/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Token': userToken,
          'X-User-ID': user.id.toString(),
          'Accept': 'text/event-stream',
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens,
          top_p,
          stream: true,
          stop,
        }),
      });
    } else {
      const routerUrl = c.env.GROQ_ROUTER_URL || 'https://groq.zixilive.dpdns.org';
      response = await fetch(`${routerUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${c.env.GROQ_ROUTER_KEY || 'ak_me'}`,
          'X-User-Token': userToken,
          'X-User-ID': user.id.toString(),
          'Accept': 'text/event-stream',
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens,
          top_p,
          stream: true,
          stop,
        }),
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      if (chargeResult.locked_usd) {
        await billing.finalizeCharge(user.id, model, 0, 0, chargeResult.locked_usd);
      }
      return c.json({ ok: false, error: `Stream error: ${errorText}` }, response.status as ContentfulStatusCode);
    }

    // Return stream directly
    return new Response(response.body, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });

  } catch (error: any) {
    if (chargeResult.locked_usd) {
      await billing.finalizeCharge(user.id, model, 0, 0, chargeResult.locked_usd);
    }
    return c.json({ ok: false, error: error.message }, 500);
  }
});

// GET /api/v1/chat/models - List available models for user
app.get('/chat/models', async (c) => {
  const user = c.get('user');
  const cache = new ConfigCache(c.env);
  
  const quota = await cache.getUserQuota(user.id);
  const tier = quota?.tier || 'free';
  
  // Get user's tier priority
  const tierConfig = await cache.getTier(tier);
  const userTierPriority = tierConfig?.priority || 0;
  const canUsePaid = tierConfig?.can_use_paid_models || false;
  
  // Get all enabled models, then filter by tier priority
  const models = await cache.getModels({ enabled: true });
  
  const accessibleModels = models.filter(m => {
    if (m.is_free) return true;
    if (!canUsePaid) return false;
    // Check if user's tier priority >= model's min_tier priority
    const modelMinTierPriority = TIER_PRIORITY[m.min_tier] || 0;
    return userTierPriority >= modelMinTierPriority;
  });

  return c.json({ 
    models: accessibleModels.map(m => ({
      id: m.model_id,
      name: m.display_name || m.model_id,
      provider: m.provider,
      is_free: m.is_free,
      pricing: m.is_free ? null : {
        input_per_1k: m.input_per_1k,
        output_per_1k: m.output_per_1k,
      },
      context_window: m.context_window,
      tags: m.tags,
    })),
    tier,
    can_use_paid_models: canUsePaid,
  });
});

// Tier priority mapping (must match tier_config.priority)
const TIER_PRIORITY: Record<string, number> = {
  free: 0,
  basic: 10,
  vip: 20,
  admin: 99,
};

// GET /api/v1/chat/quota - Get user's current quota status
app.get('/chat/quota', async (c) => {
  const user = c.get('user');
  const cache = new ConfigCache(c.env);
  const billing = new BillingService(c.env, cache);
  
  const summary = await cache.getUserQuotaSummary(user.id);
  if (!summary) {
    return c.json({ ok: false, error: 'Quota not found' }, 404);
  }

  return c.json({ ok: true, quota: summary });
});

export default app;