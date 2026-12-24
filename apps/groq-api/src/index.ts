import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { jwtVerify } from 'jose';
import { authApi, adminApi } from './web-api';
import { recordUsage, logUserReq, logRequest } from './store-web';
import { handleDepositInfo, handleDepositIntent, handleDepositIntents, handleDepositAdminAll, handleDepositAdminForceCredit, handleDepositAdminFail, runDepositWatcher, runUpdateRates, consoleAuthMiddleware, consoleAdminMiddleware } from './deposit';

interface D1Database {
  prepare(sql: string): D1PreparedStatement;
}
interface D1PreparedStatement {
  bind(...values: any[]): D1PreparedStatement;
  all<T = any>(): Promise<{ results: T[] }>;
  first<T = any>(): Promise<T | null>;
}

interface Env { 
  KV: KVNamespace; 
  DB?: D1Database;
  GROQ_KEYS: string; 
  NVIDIA_API_KEY: string; 
  OPENROUTER_API_KEY: string; 
  ROUTER_TOKEN: string; 
  ADMIN_TOKEN: string; 
  SERVICE_JWT_SECRET: string;
  ENVIRONMENT: string; 
}

const KV_PREFIX = 'gr:';
const KEYS_KEY = 'gr:keys'; 
const USERS_KEY = 'gr:users'; 
const META_KEY = 'gr:meta'; 
const USAGE_KEY = 'gr:usage';

interface ModelPricing { inputPer1k: number; outputPer1k: number; isPaid: boolean; }
// Updated to match actual available models from provider APIs (2026-11-14)
const MODEL_PRICING: Record<string, ModelPricing> = { 
  // Groq Free Models (actual API IDs)
  'allam-2-7b': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  'qwen/qwen3.8-27b': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  'openai/gpt-oss-120b': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  'openai/gpt-oss-20b': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  'meta-llama/llama-prompt-guard-2-86m': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  'meta-llama/llama-prompt-guard-2-22m': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  
  // Groq Paid Models (legacy/older IDs - may not be available on current API)
  'llama-3.1-70b-versatile': { inputPer1k: 0.59, outputPer1k: 0.79, isPaid: true }, 
  'llama-3.1-8b-instant': { inputPer1k: 0.05, outputPer1k: 0.08, isPaid: true }, 
  'mixtral-8x7b-32768': { inputPer1k: 0.24, outputPer1k: 0.24, isPaid: true }, 
  'gemma-7b-it': { inputPer1k: 0.07, outputPer1k: 0.07, isPaid: true }, 
  'gemma2-9b-it': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  
  // NVIDIA NIM Models (actual API IDs from integrate.api.nvidia.com)
  'nvidia/nemotron-3-ultra-550b-a55b': { inputPer1k: 2.00, outputPer1k: 2.00, isPaid: true }, 
  'nvidia/llama-3.1-nemotron-70b-instruct': { inputPer1k: 1.50, outputPer1k: 1.50, isPaid: true }, 
  'nvidia/nemotron-4-340b-instruct': { inputPer1k: 2.00, outputPer1k: 2.00, isPaid: true }, 
  'nvidia/nemotron-3.5-super-vl-120b-a12b': { inputPer1k: 2.00, outputPer1k: 2.00, isPaid: true }, 
  
  // OpenRouter Models (updated 2026-11-14 to match currently available models on OpenRouter)
  // Free/OpenRouter Router
  'openrouter/free': { inputPer1k: 0, outputPer1k: 0, isPaid: false }, 
  'openrouter/auto': { inputPer1k: 0, outputPer1k: 0, isPaid: true }, 
  
  // Meta Llama (current available)
  'openrouter/meta-llama/llama-3.1-8b-instruct': { inputPer1k: 0.07, outputPer1k: 0.07, isPaid: false }, 
  'openrouter/meta-llama/llama-3.1-70b-instruct': { inputPer1k: 0.80, outputPer1k: 0.90, isPaid: true }, 
  'openrouter/meta-llama/llama-3.2-1b-instruct': { inputPer1k: 0.02, outputPer1k: 0.02, isPaid: false }, 
  'openrouter/meta-llama/llama-3.2-3b-instruct': { inputPer1k: 0.05, outputPer1k: 0.05, isPaid: false }, 
  
  // Mistral
  'openrouter/mistralai/mistral-nemo': { inputPer1k: 0.15, outputPer1k: 0.15, isPaid: true }, 
  'openrouter/mistralai/mistral-large': { inputPer1k: 2.00, outputPer1k: 6.00, isPaid: true }, 
  'openrouter/mistralai/mistral-large-2407': { inputPer1k: 2.00, outputPer1k: 6.00, isPaid: true }, 
  
  // Google
  'openrouter/google/gemma-2-27b-it': { inputPer1k: 0.65, outputPer1k: 0.65, isPaid: true }, 
  'openrouter/google/gemini-flash-1.5': { inputPer1k: 0.075, outputPer1k: 0.30, isPaid: true }, 
  
  // OpenAI
  'openrouter/openai/gpt-4o-mini': { inputPer1k: 0.15, outputPer1k: 0.60, isPaid: true }, 
  'openrouter/openai/gpt-4o': { inputPer1k: 2.50, outputPer1k: 10.00, isPaid: true }, 
  'openrouter/openai/gpt-3.5-turbo': { inputPer1k: 0.50, outputPer1k: 1.50, isPaid: true }, 
  
  // Qwen
  'openrouter/qwen/qwen-2.5-coder-32b-instruct': { inputPer1k: 0.06, outputPer1k: 0.10, isPaid: false }, 
  'openrouter/qwen/qwen-2.5-72b-instruct': { inputPer1k: 0.40, outputPer1k: 0.40, isPaid: true }, 
  'openrouter/qwen/qwen-2.5-7b-instruct': { inputPer1k: 0.07, outputPer1k: 0.07, isPaid: false }, 
  
  // Cohere
  'openrouter/cohere/command-r-08-2024': { inputPer1k: 0.15, outputPer1k: 0.60, isPaid: true }, 
  'openrouter/cohere/command-r-plus-08-2024': { inputPer1k: 2.50, outputPer1k: 10.00, isPaid: true }, 
  
  // Anthropic (Claude 3.5 models may have different IDs now)
  'openrouter/anthropic/claude-3.5-sonnet': { inputPer1k: 3.00, outputPer1k: 15.00, isPaid: true }, 
  'openrouter/anthropic/claude-3.5-haiku': { inputPer1k: 0.80, outputPer1k: 4.00, isPaid: true }, 
  'openrouter/anthropic/claude-3-opus': { inputPer1k: 15.00, outputPer1k: 75.00, isPaid: true }, 
  
  // Legacy (kept for compatibility, may not be available)
  'openrouter/meta-llama/llama-3.1-405b': { inputPer1k: 2.70, outputPer1k: 9.00, isPaid: true }, 
  'openrouter/meta-llama/llama-3.1-70b': { inputPer1k: 0.80, outputPer1k: 0.90, isPaid: true }, 
  'openrouter/qwen/qwen-2.5-72b': { inputPer1k: 0.40, outputPer1k: 0.40, isPaid: true }, 
  'openrouter/qwen/qwen-2.5-7b': { inputPer1k: 0.07, outputPer1k: 0.07, isPaid: false } 
};

interface UserConfig { 
  rpm: number; rpd: number; billingLimit: number; used: number; 
  allowedModels: string[]; canUsePaid: boolean; 
  rpmUsed: number; rpmWindowStart: number; 
  rpdUsed: number; rpdWindowStart: number; 
  createdAt: number; 
  token: string; name: string; role: string; credits: number; 
  billingLimit?: number; billingUsed?: number; 
  rpmLimit?: number; rpdLimit?: number; 
  canUsePaidModels?: boolean; 
  allowedModels?: string[]; 
}

const DEFAULT_CONFIG: UserConfig = { 
  rpm: 60, rpd: 1000, billingLimit: 0, used: 0, 
  allowedModels: ['free'], canUsePaid: false, 
  rpmUsed: 0, rpmWindowStart: 0, 
  rpdUsed: 0, rpdWindowStart: 0, 
  createdAt: Date.now(), token: '', name: '', role: 'user', credits: 0 
};

// ========== Dynamic config from D1 (with hardcoded fallback) ==========
interface DynamicConfig {
  pricing: Record<string, ModelPricing>;
  tiers: Record<string, { rpm: number; rpd: number; billingLimit: number; allowedModels: string[]; canUsePaidModels: boolean }>;
  openrouterAllowed: string[] | null;
  fetchedAt: number;
}
let dynamicConfigCache: DynamicConfig | null = null;
const DYNAMIC_TTL = 60_000; // 60s

const TIER_PRIORITY_MAP: Record<string, number> = { free: 0, basic: 10, vip: 20, admin: 99 };

async function loadDynamicConfig(env: Env): Promise<DynamicConfig> {
  if (dynamicConfigCache && Date.now() - dynamicConfigCache.fetchedAt < DYNAMIC_TTL) {
    return dynamicConfigCache;
  }
  // Fallback to hardcoded constants derived from MODEL_PRICING
  const pricing: Record<string, ModelPricing> = { ...MODEL_PRICING };
  const freeIds = Object.keys(pricing).filter(id => !pricing[id].isPaid);
  const allIds = Object.keys(pricing);
  const tiers: DynamicConfig['tiers'] = {
    free:  { rpm: 30,  rpd: 1000,  billingLimit: 0,        allowedModels: freeIds, canUsePaidModels: false },
    basic: { rpm: 60,  rpd: 5000,  billingLimit: 10000,     allowedModels: allIds,  canUsePaidModels: true },
    vip:   { rpm: 200, rpd: 20000, billingLimit: 1000000,   allowedModels: allIds,  canUsePaidModels: true },
    admin: { rpm: 999, rpd: 99999, billingLimit: 99999999,  allowedModels: ['*'],   canUsePaidModels: true },
  };
  let openrouterAllowed: string[] | null = null;
  if (!env.DB) {
    dynamicConfigCache = { pricing, tiers, openrouterAllowed, fetchedAt: Date.now() };
    return dynamicConfigCache;
  }
  try {
    const modelRows = await env.DB.prepare(
      `SELECT model_id, is_free, input_per_1k, output_per_1k, min_tier FROM model_config WHERE enabled = 1`
    ).all<{ model_id: string; is_free: number; input_per_1k: number; output_per_1k: number; min_tier: string }>();
    for (const k of Object.keys(pricing)) delete pricing[k];
    for (const r of modelRows.results) {
      pricing[r.model_id] = { inputPer1k: r.input_per_1k, outputPer1k: r.output_per_1k, isPaid: !r.is_free };
    }

    const tierRows = await env.DB.prepare(
      `SELECT tier, display_name, daily_free_tokens, monthly_free_tokens, rpm_limit, rpd_limit, billing_limit_usd, spread_discount_pct, can_use_paid_models, priority FROM tier_config`
    ).all<{ tier: string; rpm_limit: number; rpd_limit: number; billing_limit_usd: number; can_use_paid_models: number; priority: number }>();
    for (const k of Object.keys(tiers)) delete tiers[k];
    const allIds = Object.keys(pricing);
    const freeIds = allIds.filter(id => pricing[id] && !pricing[id].isPaid);
    void freeIds;
    const paidMinTier = (id: string): string => {
      const m = modelRows.results.find((r: any) => r.model_id === id);
      return m?.min_tier || 'basic';
    };
    for (const row of tierRows.results) {
      const tier = row.tier;
      const priority = row.priority ?? TIER_PRIORITY_MAP[tier] ?? 0;
      const allowed = allIds.filter(id => {
        if (!pricing[id].isPaid) return true; // all tiers can use free models
        if (tier === 'admin') return true;
        if (!row.can_use_paid_models) return false;
        return (TIER_PRIORITY_MAP[paidMinTier(id)] ?? 10) <= priority;
      });
      tiers[tier] = {
        rpm: row.rpm_limit,
        rpd: row.rpd_limit,
        billingLimit: Math.round(row.billing_limit_usd * 100),
        allowedModels: allowed,
        canUsePaidModels: Boolean(row.can_use_paid_models),
      };
    }
    try {
      const sysRows = await env.DB.prepare(`SELECT value FROM system_config WHERE key = 'openrouter_allowed_users'`).all<{ value: string }>();
      const raw = sysRows.results[0]?.value;
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) openrouterAllowed = arr.map(String);
      }
    } catch (e) {
      console.warn('openrouter allowlist unreadable, leaving provider unrestricted:', e);
    }
    dynamicConfigCache = { pricing, tiers, openrouterAllowed, fetchedAt: Date.now() };
    return dynamicConfigCache;
  } catch (e) {
    console.error('Dynamic config load failed, using fallback:', e);
    dynamicConfigCache = { pricing, tiers, openrouterAllowed, fetchedAt: Date.now() };
    return dynamicConfigCache;
  }
}

function calculateCost(model: string, inputTokens: number, outputTokens: number): number {
  const p = MODEL_PRICING[model];
  if (!p) return 0;
  return Math.round((inputTokens / 1000) * p.inputPer1k + (outputTokens / 1000) * p.outputPer1k);
}

function calculateCostWith(pricing: Record<string, ModelPricing>, model: string, inputTokens: number, outputTokens: number): number {
  const p = pricing[model];
  if (!p) return 0;
  return Math.round((inputTokens / 1000) * p.inputPer1k + (outputTokens / 1000) * p.outputPer1k);
}

// ========== Per-key rate limiting & selection (e.g. OpenRouter keys with RPM/RPD caps) ==========
function resetKeyWindows(k: any) {
  const now = Date.now();
  if (!k.rpmWindowStart || now - k.rpmWindowStart > 60000) { k.rpmUsed = 0; k.rpmWindowStart = now; }
  if (!k.rpdWindowStart || now - k.rpdWindowStart > 86400000) { k.rpdUsed = 0; k.rpdWindowStart = now; }
}

function matchesProvider(k: any, provider: string): boolean {
  if (provider === 'openrouter') return k.id === 'openrouter' || k.id === 'openrouter_free';
  if (provider === 'nvidia') return k.id === 'nvidia_nim';
  return k.id.startsWith('key_');
}

/**
 * Select the best provider key, skipping disabled/credit-depleted keys and any
 * keys that hit their per-key RPM limits. Increments counters and persists.
 * excludeIds lets the caller retry on 429 with the next key.
 *
 * Scope-aware:
 *  - isFreeModel=true:  both OpenRouter keys eligible; rpdUsed counted, rpdLimit enforced.
 *  - isFreeModel=false: only the Primary (modelsScope='all', has paid credits) key;
 *                       rpdLimit NOT enforced (paid is metered per-token), rpdUsed NOT counted.
 *                       rpmLimit still enforced (20 RPM shared per account).
 */
async function selectProviderKey(env: Env, provider: string, excludeIds: Set<string> = new Set(), isFreeModel: boolean = true): Promise<any | null> {
  const keys = await getKeys(env.KV);
  const now = Date.now();
  const matches = (k: any): boolean => {
    if (provider !== 'openrouter') return matchesProvider(k, provider);
    if (isFreeModel) return k.id === 'openrouter' || k.id === 'openrouter_free';
    return k.modelsScope === 'all'; // paid models: primary key only (has credits)
  };
  const candidates = keys.filter((k: any) => !k.disabled && k.credits > 0 && matches(k) && !excludeIds.has(k.id));
  if (!candidates.length) return null;
  for (const k of candidates) resetKeyWindows(k);
  const usable = candidates.filter((k: any) => {
    if ((k.rpmUsed ?? 0) >= (k.rpmLimit ?? Number.MAX_SAFE_INTEGER)) return false;
    if (isFreeModel && (k.rpdUsed ?? 0) >= (k.rpdLimit ?? Number.MAX_SAFE_INTEGER)) return false;
    return true;
  });
  if (!usable.length) return null;
  // Prefer whichever has the most daily quota left (for free models);
  // for paid models the primary key always wins (only candidate).
  usable.sort((a: any, b: any) => ((b.rpdLimit ?? 1e9) - (b.rpdUsed ?? 0)) - ((a.rpdLimit ?? 1e9) - (a.rpdUsed ?? 0)));
  const keyInfo = usable[0];
  keyInfo.rpmUsed = (keyInfo.rpmUsed ?? 0) + 1;
  if (isFreeModel) keyInfo.rpdUsed = (keyInfo.rpdUsed ?? 0) + 1;
  keyInfo.lastUsed = now;
  await saveKeys(env.KV, keys);
  return keyInfo;
}

async function initialize(kv: KVNamespace, env: Env) {
  const meta = await kv.get('gr:meta', 'json');
  if (meta) return;
  const groqKeys = env.GROQ_KEYS.split(/[,;\s]+/).filter(Boolean);
  const keys = groqKeys.map((k, i) => ({ 
    id: `key_${i}`, key: k, label: `Groq Key ${i + 1}`, 
    addedAt: Date.now(), disabled: false, credits: 1000000, dailyUsed: 0, lastUsed: 0 
  }));
  if (env.NVIDIA_API_KEY) keys.push({ id: 'nvidia_nim', key: env.NVIDIA_API_KEY, label: 'NVIDIA NIM', addedAt: Date.now(), disabled: false, credits: 1000000, dailyUsed: 0, lastUsed: 0 });
  if (env.OPENROUTER_API_KEY) keys.push({ id: 'openrouter', key: env.OPENROUTER_API_KEY, label: 'OpenRouter', addedAt: Date.now(), disabled: false, credits: 1000000, dailyUsed: 0, lastUsed: 0 });
  await kv.put('gr:keys', JSON.stringify(keys));
  await kv.put('gr:users', JSON.stringify({}));
  await kv.put('gr:meta', JSON.stringify({ seeded: true, version: 3 }));
}

async function getUsers(kv: KVNamespace): Promise<Record<string, UserConfig>> {
  return (await kv.get('gr:users', 'json')) || {};
}

async function saveUsers(kv: KVNamespace, users: Record<string, UserConfig>) {
  await kv.put('gr:users', JSON.stringify(users));
}

async function saveUser(kv: KVNamespace, token: string, user: UserConfig) {
  const users = await getUsers(kv);
  users[token] = user;
  await saveUsers(kv, users);
}

async function getKeys(kv: KVNamespace) {
  return (await kv.get('gr:keys', 'json')) || [];
}

async function saveKeys(kv: KVNamespace, keys: any[]) {
  await kv.put('gr:keys', JSON.stringify(keys));
}

// ========== JWT Verification for Service Binding ==========
interface ServiceTokenPayload {
  sub: string;      // "user:123"
  aud: string;      // "groq-router"
  iss: string;      // "chitai-live-api"
  scope: string;    // "model:model-id"
  tier: string;     // "free" | "basic" | "vip" | "admin"
  iat: number;
  exp: number;
}

async function verifyServiceToken(token: string, secret: string): Promise<ServiceTokenPayload | null> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      issuer: 'chitai-live-api',
      audience: 'groq-router',
    });
    return payload as unknown as ServiceTokenPayload;
  } catch (e) {
    return null;
  }
}

// ========== Auth Middlewares ==========
const publicAuthMiddleware = async (c: any, next: any) => {
  await initialize(c.env.KV, c.env);
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return c.json({ ok: false, error: 'Missing or invalid Authorization header' }, 401);
  const token = authHeader.slice(7);
  const users = await getUsers(c.env.KV);
  let user = users[token];
  let keyEntry: any = null;
  let ownerToken = token;
  let synthetic = false;
  const synthUser = (u: any, ownerTok: string) => ({
    ...u, token: ownerTok,
    rpmLimit: u.rpmLimit ?? 60, rpdLimit: u.rpdLimit ?? 1000,
    billingLimit: u.billingLimit ?? 0, billingUsed: u.billingUsed ?? 0,
    allowedModels: u.allowedModels ?? ['*'], canUsePaidModels: u.canUsePaidModels ?? false,
    rpmUsed: u.rpmUsed ?? 0, rpmWindowStart: u.rpmWindowStart ?? 0,
    rpdUsed: u.rpdUsed ?? 0, rpdWindowStart: u.rpdWindowStart ?? 0,
    createdAt: u.createdAt ?? Date.now(),
  });
  if (user && user.disabled) return c.json({ ok: false, error: '帳號已停用' }, 403);
  if (!user && token.startsWith('ses_')) {
    // Web 登入 session：讓網頁控制台直接呼叫 /v1/*（模型列表、Playground）
    const found = Object.entries<any>(users).find(([, u]) => u.session === token && !u.disabled);
    if (found) {
      const [ownerTok, u] = found;
      user = synthUser(u, ownerTok);
      ownerToken = ownerTok;
    } else {
      return c.json({ ok: false, error: 'Session 已過期' }, 401);
    }
  }
  if (!user) {
    // Vercel 遷移來的子金鑰：尋找擁有者帳號
    for (const [ownerTok, u] of Object.entries<any>(users)) {
      const k = (u.keys || []).find((x: any) => x && x.secret === token);
      if (k) {
        if (u.disabled) return c.json({ ok: false, error: '帳號已停用' }, 403);
        if (k.disabled) return c.json({ ok: false, error: '此金鑰已停用' }, 403);
        if (Number(k.cap) > 0 && (Number(k.spent) || 0) >= Number(k.cap)) {
          return c.json({ ok: false, error: '此金鑰已達用量上限' }, 429);
        }
        user = synthUser(u, ownerTok);
        keyEntry = k;
        ownerToken = ownerTok;
        break;
      }
    }
  }
  if (!user) {
    if (token === c.env.ADMIN_TOKEN || token === c.env.ROUTER_TOKEN) {
      user = { token, name: 'admin', role: 'admin', credits: 999999, rpmLimit: 9999, rpdLimit: 999999, billingLimit: 0, billingUsed: 0, allowedModels: ['*'], canUsePaidModels: true, rpmUsed: 0, rpmWindowStart: 0, rpdUsed: 0, rpdWindowStart: 0, createdAt: Date.now() };
      synthetic = true; // 合成身分：不落庫，不能變成 gr:users 的一筆帳號
    } else {
      return c.json({ ok: false, error: 'Invalid token' }, 401);
    }
  }
  const preset = USER_BILLING[user.name];
  if (preset) { user.rpmLimit = preset.rpm; user.rpdLimit = preset.rpd; user.billingLimit = preset.billingLimit; user.canUsePaidModels = preset.canUsePaid; user.allowedModels = preset.allowedModels; }
  const now = Date.now();
  if (now - user.rpmWindowStart > 60000) { user.rpmUsed = 0; user.rpmWindowStart = now; }
  if (user.rpmUsed >= user.rpmLimit) return c.json({ ok: false, error: 'RPM limit exceeded' }, 429);
  user.rpmUsed++;
  const dayMs = 86400000;
  if (now - user.rpdWindowStart > dayMs) { user.rpdUsed = 0; user.rpdWindowStart = now; }
  if (user.rpdUsed >= user.rpdLimit) return c.json({ ok: false, error: 'RPD limit exceeded' }, 429);
  user.rpdUsed++;
  c.set('user', user);
  c.set('token', ownerToken);
  c.set('keyEntryId', keyEntry ? keyEntry.id : null);
  await next();
  if (synthetic) return; // 合成的 admin 身分不寫回 gr:users（否則 ADMIN_TOKEN 會被當成一筆帳號存進去）
  // 子金鑰授權：帳號本體掛在 ownerToken 下，不能把 ak_* 寫成頂層帳號
  if (!keyEntry) { await saveUser(c.env.KV, ownerToken, user); return; }
  const fresh = await getUsers(c.env.KV);
  const o = fresh[ownerToken];
  if (o) {
    o.rpmUsed = user.rpmUsed; o.rpmWindowStart = user.rpmWindowStart;
    o.rpdUsed = user.rpdUsed; o.rpdWindowStart = user.rpdWindowStart;
    o.billingUsed = user.billingUsed;
    const kk = (o.keys || []).find((x: any) => x.id === keyEntry.id);
    if (kk) kk.lastUsed = Date.now();
    await saveUsers(c.env.KV, fresh);
  }
};

// Internal Service Binding Auth (from chitai-live-api)
const serviceAuthMiddleware = async (c: any, next: any) => {
  await initialize(c.env.KV, c.env);
  const dynamic = await loadDynamicConfig(c.env);
  
  // Check X-User-Token header (JWT from chitai-live-api)
  const userToken = c.req.header('X-User-Token');
  if (!userToken) return c.json({ ok: false, error: 'Missing X-User-Token' }, 401);
  
  const claims = await verifyServiceToken(userToken, c.env.SERVICE_JWT_SECRET);
  if (!claims) return c.json({ ok: false, error: 'Invalid service token' }, 401);
  
  // Extract user info from JWT
  const userId = parseInt(claims.sub.replace('user:', ''), 10);
  const model = claims.scope.replace('model:', '');
  const tier = claims.tier as 'free' | 'basic' | 'vip' | 'admin';
  
  // Get or create user in KV (keyed by chitai user_id)
  const kvKey = `ak_chitai_${userId}`;
  const users = await getUsers(c.env.KV);
  let user = users[kvKey];
  
  if (!user) {
    // Create user with tier-based limits
    const tierLimits = dynamic.tiers[tier] || dynamic.tiers.free;
    user = { 
      token: kvKey, name: `chitai_${userId}`, role: 'user', credits: 0,
      rpmLimit: tierLimits.rpm, rpdLimit: tierLimits.rpd, 
      billingLimit: tierLimits.billingLimit, billingUsed: 0,
      allowedModels: tierLimits.allowedModels, canUsePaidModels: tierLimits.canUsePaidModels,
      rpmUsed: 0, rpmWindowStart: 0, rpdUsed: 0, rpdWindowStart: 0, createdAt: Date.now() 
    };
    users[kvKey] = user;
    await saveUsers(c.env.KV, users);
  }
  
  // Apply tier limits from D1
  const tierLimits = dynamic.tiers[tier] || dynamic.tiers.free;
  user.rpmLimit = tierLimits.rpm;
  user.rpdLimit = tierLimits.rpd;
  user.billingLimit = tierLimits.billingLimit;
  user.canUsePaidModels = tierLimits.canUsePaidModels;
  user.allowedModels = tierLimits.allowedModels;
  
  // Rate limiting
  const now = Date.now();
  if (now - user.rpmWindowStart > 60000) { user.rpmUsed = 0; user.rpmWindowStart = now; }
  if (user.rpmUsed >= user.rpmLimit) return c.json({ ok: false, error: 'RPM limit exceeded' }, 429);
  user.rpmUsed++;
  const dayMs = 86400000;
  if (now - user.rpdWindowStart > dayMs) { user.rpdUsed = 0; user.rpdWindowStart = now; }
  if (user.rpdUsed >= user.rpdLimit) return c.json({ ok: false, error: 'RPD limit exceeded' }, 429);
  user.rpdUsed++;
  
  c.set('user', user);
  c.set('token', kvKey);
  c.set('requestedModel', model);
  c.set('userTier', tier);
  await next();
  await saveUser(c.env.KV, kvKey, user);
};

// ========== Legacy USER_BILLING (for direct API users) ==========
// 已停用的種子帳號（ak_me/ak_duckkk）不在此列；留空表示沒有額外預設
const USER_BILLING: Record<string, any> = {};

const app = new Hono<{ Bindings: Env }>();
app.use('*', logger());
app.use('*', secureHeaders());
app.use('*', cors({ 
  origin: ['https://groq.zixilive.dpdns.org', 'https://zixilive.dpdns.org', 'http://localhost:3000'], 
  allowHeaders: ['Content-Type', 'Authorization', 'X-User-Token', 'X-User-ID'], 
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'] 
}));

// Health
app.get('/health', async (c) => { await initialize(c.env.KV, c.env); return c.json({ ok: true, service: 'groq-router-api', version: '2.2.0' }); });

// HTML landing page shown at `/` to browsers (Accept: text/html). API clients get JSON instead.
const ROOT_LANDING_HTML = [
'<!DOCTYPE html>',
'<html lang="zh-Hant">',
'<head>',
'<meta charset="utf-8">',
'<meta name="viewport" content="width=device-width, initial-scale=1">',
'<title>Groq Router — 中轉站</title>',
'<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 64 64\'%3E%3Crect width=\'64\' height=\'64\' rx=\'14\' fill=\'%230b1220\'/%3E%3Crect x=\'3\' y=\'3\' width=\'58\' height=\'58\' rx=\'12\' fill=\'none\' stroke=\'%2322d3ee\' stroke-width=\'3\'/%3E%3Ctext x=\'32\' y=\'46\' font-size=\'34\' text-anchor=\'middle\'%3E%E2%9A%A1%3C/text%3E%3C/svg%3E">',
'<link rel="stylesheet" href="/theme-ds.css">',
'<style>',
'.landing-note{font-size:var(--fs-sm);color:var(--dim);text-align:center;margin:0 0 var(--sp-4);line-height:1.7}',
'.provider-list{display:flex;flex-direction:column;gap:var(--sp-2);margin:0 0 var(--sp-5)}',
'.provider{display:flex;align-items:center;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);background:var(--s1);border:1px solid var(--line);border-radius:var(--r)}',
'.provider-icon{font-size:1.4rem;flex:none;width:40px;text-align:center}',
'.provider-body{flex:1;min-width:0}',
'.provider-name{font-weight:700;color:var(--txt);display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}',
'.provider-desc{font-size:var(--fs-xs);color:var(--dim);margin-top:2px}',
'.api-list{display:flex;flex-direction:column;gap:6px;margin:0 0 var(--sp-5);font-size:var(--fs-sm)}',
'.api-row{display:flex;gap:var(--sp-3);align-items:baseline}',
'.api-row b{font-family:var(--mono);color:var(--acc);font-weight:600;white-space:nowrap;font-size:var(--fs-xs)}',
'.api-row span{color:var(--dim)}',
'.cta-row{display:flex;gap:var(--sp-2);margin-bottom:var(--sp-4)}',
'.cta-row .btn{flex:1;justify-content:center}',
'@media (max-width: 480px){.cta-row{flex-direction:column}}',
'</style>',
'</head>',
'<body>',
'<div class="zc-mesh" aria-hidden="true">',
'  <div class="zc-mesh-blob zc-mesh-b1"></div>',
'  <div class="zc-mesh-blob zc-mesh-b2"></div>',
'  <div class="zc-mesh-blob zc-mesh-b3"></div>',
'  <div class="zc-mesh-blob zc-mesh-b4"></div>',
'  <div class="zc-mesh-grain"></div>',
'</div>',
'',
'<main class="login-page">',
'  <div class="login-card zc-card zc-reveal" style="max-width:520px">',
'    <header class="login-header">',
'      <div class="logo-icon zc-reveal" style="animation-delay:100ms" aria-hidden="true">',
'        <svg width="48" height="48" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">',
'          <rect width="64" height="64" rx="14" fill="var(--grad)"/>',
'          <text x="32" y="44" font-size="32" text-anchor="middle" fill="var(--acc-ink)">⚡</text>',
'        </svg>',
'      </div>',
'      <h1 class="login-title">Groq Router</h1>',
'      <p class="login-subtitle">中轉站 — 註冊帳號 → 充值點數 → 用 API Key 聊天</p>',
'    </header>',
'',
'    <p class="landing-note">一個端點，接上多家供應商。免費模型照額度給，付費模型照價表計<br>費，用量即時計價、餘額即時扣。</p>',
'',
'    <div class="provider-list">',
'      <div class="provider">',
'        <div class="provider-icon">⚡</div>',
'        <div class="provider-body">',
'          <div class="provider-name">Groq <span class="pill">免費額度</span></div>',
'          <div class="provider-desc">開源模型，個人測試零成本</div>',
'        </div>',
'      </div>',
'      <div class="provider">',
'        <div class="provider-icon">🟢</div>',
'        <div class="provider-body">',
'          <div class="provider-name">NVIDIA NIM <span class="pill">旗艦付費</span></div>',
'          <div class="provider-desc">推理旗艦模型，依價格表按量計價</div>',
'        </div>',
'      </div>',
'      <div class="provider">',
'        <div class="provider-icon">🌐</div>',
'        <div class="provider-body">',
'          <div class="provider-name">OpenRouter <span class="pill">跨平台</span></div>',
'          <div class="provider-desc">免費模型照每日額度、付費模型照價表</div>',
'        </div>',
'      </div>',
'    </div>',
'',
'    <div class="api-list" aria-label="API 端點">',
'      <div class="api-row"><b>GET /health</b><span>健康檢查（免驗證）</span></div>',
'      <div class="api-row"><b>GET /v1/models</b><span>模型列表（Bearer）</span></div>',
'      <div class="api-row"><b>POST /v1/chat/completions</b><span>對話補全（Bearer）</span></div>',
'      <div class="api-row"><b>GET /me</b><span>用量與餘額（Bearer）</span></div>',
'      <div class="api-row"><b>GET /usage</b><span>今日用量（Bearer）</span></div>',
'    </div>',
'',
'    <div class="cta-row">',
'      <a class="btn btn-primary" href="/login">前往登入／註冊</a>',
'      <a class="btn btn-ghost" href="/me">前往會員控制台</a>',
'    </div>',
'',
'    <footer class="login-footer">',
'      <p class="login-hint">已有帳號？ 前往 <a href="/me" class="link">會員控制台</a></p>',
'      <p class="login-hint">尚未註冊？ 前往 <a href="/login" class="link">登入／註冊</a></p>',
'    </footer>',
'  </div>',
'',
'  <div class="brand-badge zc-reveal" style="animation-delay:400ms">',
'    <span class="badge badge-primary">⚡ Powered by zixi-design-system</span>',
'  </div>',
'</main>',
'',
'</body>',
'</html>',
].join('\n');

// Root - service descriptor. Browsers see the landing page; API clients get JSON.
app.get('/', async (c) => {
  await initialize(c.env.KV, c.env);
  const accept = c.req.header('accept') || '';
  if (accept.includes('text/html')) {
    return c.html(ROOT_LANDING_HTML);
  }
  return c.json({
    ok: true,
    service: 'groq-router-api',
    version: '2.2.0',
    description: 'Multi-provider LLM gateway (Groq / NVIDIA NIM / OpenRouter) with key rotation, RPM/RPD rate limiting, tier-based billing.',
    endpoints: {
      health: 'GET /health',
      models: 'GET /v1/models (Bearer ak_*)',
      chat_completions: 'POST /v1/chat/completions (Bearer ak_*)',
      stream: 'POST /v1/chat/completions?stream=true (Bearer ak_*)',
      usage: 'GET /usage (Bearer ak_*)',
      me: 'GET /me (Bearer ak_*)',
      service_internal: 'POST /internal/chat/completions (X-User-Token, Service Binding only)',
      admin: 'GET|POST /admin/* (Admin token)',
    },
  });
});

// ========== Public API (Bearer Token) ==========
// Helper: Determine provider from model ID
function getModelProvider(model: string): 'groq' | 'nvidia' | 'openrouter' {
  if (model.startsWith('openrouter/')) return 'openrouter';
  if (model.startsWith('nvidia/')) return 'nvidia';
  return 'groq';
}

app.post('/v1/chat/completions', publicAuthMiddleware, async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const model = body.model || 'qwen/qwen3.8-27b';
  
  const dynamic = await loadDynamicConfig(c.env);
  const pricing = dynamic.pricing[model];
  if (!pricing) return c.json({ ok: false, error: `Unknown model: ${model}` }, 400);
  if (pricing.isPaid && !user.canUsePaidModels) return c.json({ ok: false, error: `Model ${model} is paid. Upgrade your plan to access.` }, 403);
  if (getModelProvider(model) === 'openrouter' && dynamic.openrouterAllowed) {
    const caller = String(c.get('token') || '');
    if (!dynamic.openrouterAllowed.includes(caller)) {
      return c.json({ ok: false, error: 'OpenRouter 目前僅限授權帳號使用' }, 403);
    }
  }
  if (user.allowedModels.length > 0 && !user.allowedModels.includes('*') && !user.allowedModels.includes(model)) return c.json({ ok: false, error: `Model ${model} not allowed` }, 403);
  if (user.billingLimit > 0) {
    const maxTokens = body.max_tokens || 4096;
    const estCost = calculateCostWith(dynamic.pricing, model, 4096, maxTokens);
    if (user.billingUsed + estCost > user.billingLimit) return c.json({ ok: false, error: `Billing limit exceeded ($${(user.billingUsed/100).toFixed(2)}/$${(user.billingLimit/100).toFixed(2)})` }, 402);
  }
  
  const provider = getModelProvider(model);
  // For OpenRouter, strip the "openrouter/" prefix from model ID
  const forwardModel = provider === 'openrouter' ? model.replace('openrouter/', '') : model;
  const triedKeys = new Set<string>();
  let response: Response | null = null;
  let keyInfo: any = null;
  // Try up to 3 keys; on 429 switch to the next key Honoring per-key RPM/RPD limits
  for (let attempt = 0; attempt < 3; attempt++) {
    keyInfo = await selectProviderKey(c.env, provider, triedKeys, !pricing.isPaid);
    if (!keyInfo) break;
    triedKeys.add(keyInfo.id);
    const apiUrl = provider === 'openrouter' ? 'https://openrouter.ai/api/v1/chat/completions'
      : provider === 'nvidia' ? 'https://integrate.api.nvidia.com/v1/chat/completions'
      : 'https://api.groq.com/openai/v1/chat/completions';
    response = await fetch(apiUrl, { method: 'POST', headers: { 'Authorization': `Bearer ${keyInfo.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, model: forwardModel }) });
    if (response.status !== 429) break;
  }
  if (!keyInfo || !response) return c.json({ ok: false, error: `Rate limited: no available ${provider} keys (RPM/RPD exceeded)` }, 429);
  const responseText = await response.text();
  
  if (response.status === 200) {
    try {
      const respJson = JSON.parse(responseText);
      const promptTokens = respJson?.usage?.prompt_tokens || 0;
      const completionTokens = respJson?.usage?.completion_tokens || 0;
      const actualCost = calculateCostWith(dynamic.pricing, model, promptTokens, completionTokens);
      user.billingUsed += actualCost;
      await saveUser(c.env.KV, c.get('token'), user);
      
      const today = new Date().toISOString().split('T')[0];
      const usageKey = `gr:usage:${c.get('token')}:${today}`;
      const existingUsage = await c.env.KV.get(usageKey, 'json') as any || { requests: 0, totalCost: 0, models: {} };
      existingUsage.requests++;
      existingUsage.totalCost += actualCost;
      existingUsage.models[model] = (existingUsage.models[model] || 0) + 1;
      await c.env.KV.put(usageKey, JSON.stringify(existingUsage), { expirationTtl: 86400 * 2 });
      // ── 觀測記錄（/me、/admin 用）：usage + reqdetail + 全站 log ──
      try {
        const pp = dynamic.pricing[model];
        const points = pp ? (promptTokens / 1000) * pp.inputPer1k + (completionTokens / 1000) * pp.outputPer1k : 0;
        const tok = c.get('token');
        await recordUsage(c.env, tok, model, promptTokens + completionTokens, points);
        await logUserReq(c.env, tok, { model, tokens: promptTokens + completionTokens, cost: points, ok: true });
        await logRequest(c.env, { user: user.name, key: tok && tok.length > 12 ? tok.slice(0, 8) + '…' + tok.slice(-4) : tok, model, tokens: promptTokens + completionTokens, cost: points, ok: true });
      } catch { /* 觀測記錄失敗不影響回應 */ }
    } catch (e) {}
  }
  if (response.status !== 200) {
    try {
      const tok = c.get('token');
      await logUserReq(c.env, tok, { model, tokens: 0, cost: 0, ok: false, st: response.status });
      await logRequest(c.env, { user: user.name, key: tok && tok.length > 12 ? tok.slice(0, 8) + '…' + tok.slice(-4) : tok, model, tokens: 0, cost: 0, ok: false, st: response.status });
    } catch { /* tolerate */ }
  }
  
  return new Response(responseText, { status: response.status, headers: { 'Content-Type': 'application/json', 'X-Provider-Used': provider } });
});

// ========== Internal Service Binding API (from chitai-live-api) ==========
app.post('/internal/chat/completions', serviceAuthMiddleware, async (c) => {
  const user = c.get('user');
  const requestedModel = c.get('requestedModel');
  const body = await c.req.json();
  const model = body.model || requestedModel || 'qwen/qwen3.8-27b';
  
  // Verify model matches the one in JWT
  if (model !== requestedModel) {
    return c.json({ ok: false, error: `Model mismatch: JWT has ${requestedModel}, request has ${model}` }, 400);
  }
  
  const dynamic = await loadDynamicConfig(c.env);
  const pricing = dynamic.pricing[model];
  if (!pricing) return c.json({ ok: false, error: `Unknown model: ${model}` }, 400);
  if (pricing.isPaid && !user.canUsePaidModels) return c.json({ ok: false, error: `Model ${model} is paid. Upgrade your plan to access.` }, 403);
  if (user.allowedModels.length > 0 && !user.allowedModels.includes('*') && !user.allowedModels.includes(model)) return c.json({ ok: false, error: `Model ${model} not allowed` }, 403);
  if (user.billingLimit > 0) {
    const maxTokens = body.max_tokens || 4096;
    const estCost = calculateCostWith(dynamic.pricing, model, 4096, maxTokens);
    if (user.billingUsed + estCost > user.billingLimit) return c.json({ ok: false, error: `Billing limit exceeded ($${(user.billingUsed/100).toFixed(2)}/$${(user.billingLimit/100).toFixed(2)})` }, 402);
  }
  
  const provider = getModelProvider(model);
  // For OpenRouter, strip the "openrouter/" prefix from model ID
  const forwardModel = provider === 'openrouter' ? model.replace('openrouter/', '') : model;
  const triedKeys = new Set<string>();
  let response: Response | null = null;
  let keyInfo: any = null;
  // Try up to 3 keys; on 429 switch to the next key Honoring per-key RPM/RPD limits
  for (let attempt = 0; attempt < 3; attempt++) {
    keyInfo = await selectProviderKey(c.env, provider, triedKeys, !pricing.isPaid);
    if (!keyInfo) break;
    triedKeys.add(keyInfo.id);
    const apiUrl = provider === 'openrouter' ? 'https://openrouter.ai/api/v1/chat/completions'
      : provider === 'nvidia' ? 'https://integrate.api.nvidia.com/v1/chat/completions'
      : 'https://api.groq.com/openai/v1/chat/completions';
    response = await fetch(apiUrl, { method: 'POST', headers: { 'Authorization': `Bearer ${keyInfo.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, model: forwardModel }) });
    if (response.status !== 429) break;
  }
  if (!keyInfo || !response) return c.json({ ok: false, error: `Rate limited: no available ${provider} keys (RPM/RPD exceeded)` }, 429);
  const responseText = await response.text();
  
  if (response.status === 200) {
    try {
      const respJson = JSON.parse(responseText);
      const promptTokens = respJson?.usage?.prompt_tokens || 0;
      const completionTokens = respJson?.usage?.completion_tokens || 0;
      const actualCost = calculateCostWith(dynamic.pricing, model, promptTokens, completionTokens);
      user.billingUsed += actualCost;
      await saveUser(c.env.KV, c.get('token'), user);
      
      const today = new Date().toISOString().split('T')[0];
      const usageKey = `gr:usage:${c.get('token')}:${today}`;
      const existingUsage = await c.env.KV.get(usageKey, 'json') as any || { requests: 0, totalCost: 0, models: {} };
      existingUsage.requests++;
      existingUsage.totalCost += actualCost;
      existingUsage.models[model] = (existingUsage.models[model] || 0) + 1;
      await c.env.KV.put(usageKey, JSON.stringify(existingUsage), { expirationTtl: 86400 * 2 });
      // ── 觀測記錄（/me、/admin 用）：usage + reqdetail + 全站 log ──
      try {
        const pp = dynamic.pricing[model];
        const points = pp ? (promptTokens / 1000) * pp.inputPer1k + (completionTokens / 1000) * pp.outputPer1k : 0;
        const tok = c.get('token');
        await recordUsage(c.env, tok, model, promptTokens + completionTokens, points);
        await logUserReq(c.env, tok, { model, tokens: promptTokens + completionTokens, cost: points, ok: true });
        await logRequest(c.env, { user: user.name, key: tok && tok.length > 12 ? tok.slice(0, 8) + '…' + tok.slice(-4) : tok, model, tokens: promptTokens + completionTokens, cost: points, ok: true });
      } catch { /* 觀測記錄失敗不影響回應 */ }
    } catch (e) {}
  }
  if (response.status !== 200) {
    try {
      const tok = c.get('token');
      await logUserReq(c.env, tok, { model, tokens: 0, cost: 0, ok: false, st: response.status });
      await logRequest(c.env, { user: user.name, key: tok && tok.length > 12 ? tok.slice(0, 8) + '…' + tok.slice(-4) : tok, model, tokens: 0, cost: 0, ok: false, st: response.status });
    } catch { /* tolerate */ }
  }
  
  return new Response(responseText, { status: response.status, headers: { 'Content-Type': 'application/json', 'X-Provider-Used': provider } });
});

// Models list (public auth)
app.get('/v1/models', publicAuthMiddleware, async (c) => {
  const user = c.get('user');
  const dynamic = await loadDynamicConfig(c.env);
  return c.json({ object: 'list', data: Object.entries(dynamic.pricing).map(([id, p]) => {
    let ownedBy = 'groq-free';
    if (id.startsWith('openrouter/')) ownedBy = 'openrouter';
    else if (id.startsWith('nvidia/')) ownedBy = 'nvidia';
    else if (p.isPaid) ownedBy = 'groq-paid';
    else ownedBy = 'groq-free';
    return { id, object: 'model', owned_by: ownedBy, pricing: { input_per_1k: p.inputPer1k, output_per_1k: p.outputPer1k, is_paid: p.isPaid }, accessible: user.allowedModels.includes('*') || user.allowedModels.includes(id) };
  }) });
});

// Me / Usage (public auth)
app.get('/me', publicAuthMiddleware, async (c) => {
  const user = c.get('user');
  return c.json({ ok: true, name: user.name, role: user.role, credits: user.credits, limits: { rpm: { limit: user.rpmLimit, used: user.rpmUsed, remaining: Math.max(0, user.rpmLimit - user.rpmUsed) }, rpd: { limit: user.rpdLimit, used: user.rpdUsed, remaining: Math.max(0, user.rpdLimit - user.rpdUsed) }, billing: user.billingLimit > 0 ? { limit: user.billingLimit / 100, used: user.billingUsed / 100, remaining: (user.billingLimit - user.billingUsed) / 100 } : { unlimited: true } }, permissions: { canUsePaidModels: user.canUsePaidModels, allowedModels: user.allowedModels } });
});

app.get('/usage', publicAuthMiddleware, async (c) => {
  const user = c.get('user');
  const today = new Date().toISOString().split('T')[0];
  const usage = await c.env.KV.get(`gr:usage:${c.get('token')}:${today}`, 'json') || { requests: 0, totalCost: 0, models: {} };
  return c.json({ ok: true, date: today, requests: usage.requests || 0, totalCost: (usage.totalCost || 0) / 100, models: usage.models || {} });
});

// 儲值（crypto deposits）API
app.get('/api/deposit/info', consoleAuthMiddleware, (c: any) => handleDepositInfo(c, c.env));
app.post('/api/deposit/intent', consoleAuthMiddleware, (c: any) => handleDepositIntent(c, c.env, { user: c.get('user') }));
app.get('/api/deposit/intents', consoleAuthMiddleware, (c: any) => handleDepositIntents(c, c.env, { user: c.get('user') }));
app.get('/api/deposit/admin/all', consoleAdminMiddleware, (c: any) => handleDepositAdminAll(c, c.env));
app.post('/api/deposit/admin/force-credit', consoleAdminMiddleware, (c: any) => handleDepositAdminForceCredit(c, c.env));
app.post('/api/deposit/admin/fail', consoleAdminMiddleware, (c: any) => handleDepositAdminFail(c, c.env));

// Web 前端 API（/me、/login、/admin 使用）
app.route('/api/auth', authApi);
app.route('/api/admin', adminApi);

// Admin
const admin = new Hono();
admin.use('*', publicAuthMiddleware);
admin.use('*', async (c, next) => { const user = c.get('user'); if (user.role !== 'admin') return c.json({ ok: false, error: 'Admin only' }, 403); await next(); });
admin.get('/users', async (c) => { await initialize(c.env.KV, c.env); const users = await getUsers(c.env.KV); return c.json({ ok: true, users: Object.entries(users).map(([token, u]) => ({ token: token.slice(0, 8) + '...', name: u.name, role: u.role, credits: u.credits, rpmLimit: u.rpmLimit, rpdLimit: u.rpdLimit, billingLimit: u.billingLimit, billingUsed: u.billingUsed, canUsePaidModels: u.canUsePaidModels, allowedModels: u.allowedModels })) }); });
admin.post('/users', async (c) => { await initialize(c.env.KV, c.env); const body = await c.req.json(); const users = await getUsers(c.env.KV); const name = body.name; let user = Object.values(users).find(u => u.name === name); let token; if (user) { token = Object.keys(users).find(k => users[k].name === name)!; } else { token = `ak_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`; } const newUser = { token, name, role: body.role ?? 'user', credits: 0, rpmLimit: body.rpmLimit ?? 60, rpdLimit: body.rpdLimit ?? 1000, billingLimit: body.billingLimit ?? 0, billingUsed: 0, allowedModels: body.allowedModels ?? ['*'], canUsePaidModels: body.canUsePaidModels ?? false, rpmUsed: 0, rpmWindowStart: 0, rpdUsed: 0, rpdWindowStart: 0, createdAt: Date.now() }; users[token] = newUser; await saveUsers(c.env.KV, users); return c.json({ ok: true, token, user: newUser }, 201); });
admin.patch('/users/:name/quota', async (c) => { await initialize(c.env.KV, c.env); const name = c.req.param('name'); const body = await c.req.json(); const users = await getUsers(c.env.KV); const entry = Object.entries(users).find(([_, u]) => u.name === name); if (!entry) return c.json({ ok: false, error: 'User not found' }, 404); const [token, user] = entry; if (body.rpmLimit !== undefined) user.rpmLimit = body.rpmLimit; if (body.rpdLimit !== undefined) user.rpdLimit = body.rpdLimit; if (body.billingLimit !== undefined) user.billingLimit = body.billingLimit; if (body.allowedModels !== undefined) user.allowedModels = body.allowedModels; if (body.canUsePaidModels !== undefined) user.canUsePaidModels = body.canUsePaidModels; await saveUser(c.env.KV, token, user); return c.json({ ok: true, user }); });
admin.post('/users/:name/reset-billing', async (c) => { await initialize(c.env.KV, c.env); const name = c.req.param('name'); const users = await getUsers(c.env.KV); const entry = Object.entries(users).find(([_, u]) => u.name === name); if (!entry) return c.json({ ok: false, error: 'User not found' }, 404); const [token, user] = entry; user.billingUsed = 0; await saveUser(c.env.KV, token, user); return c.json({ ok: true }); });
admin.get('/keys', async (c) => { await initialize(c.env.KV, c.env); return c.json({ ok: true, keys: (await getKeys(c.env.KV)).map((k: any) => ({ ...k, key: (k.key || '').slice(0, 8) + '***MASKED***' })) }); });
admin.post('/keys', async (c) => { const { key, label } = await c.req.json(); const keys = await getKeys(c.env.KV); const newKey = { id: `key_${Date.now()}`, key, label: label || `Key ${keys.length + 1}`, addedAt: Date.now(), disabled: false, credits: 1000000, dailyUsed: 0, lastUsed: 0 }; keys.push(newKey); await saveKeys(c.env.KV, keys); return c.json({ ok: true, key: { ...newKey, key: newKey.key.slice(0, 8) + '...' } }, 201); });
admin.delete('/keys/:id', async (c) => { const keys = await getKeys(c.env.KV); const filtered = keys.filter(k => k.id !== c.req.param('id')); if (filtered.length === keys.length) return c.json({ ok: false, error: 'Key not found' }, 404); await saveKeys(c.env.KV, filtered); return c.json({ ok: true }); });
admin.patch('/keys/:id/toggle', async (c) => { const id = c.req.param('id'); const keys = await getKeys(c.env.KV); const key = keys.find(k => k.id === id); if (!key) return c.json({ ok: false, error: 'Key not found' }, 404); key.disabled = !key.disabled; await saveKeys(c.env.KV, keys); return c.json({ ok: true, disabled: key.disabled }); });

app.route('/admin', admin);

app.onError((err, c) => { console.error('API Error:', err); return c.json({ ok: false, error: 'Internal server error', message: c.env.ENVIRONMENT === 'production' ? undefined : err.message }, 500); });
app.notFound((c) => c.json({ ok: false, error: 'Not found' }, 404));

export default {
  async fetch(request: Request, env: any, ctx: any) {
    return app.fetch(request, env, ctx);
  },
  async scheduled(event: any, env: any, ctx: any) {
    const cron: string = event?.cron || '';
    if (cron === '*/15 * * * *') ctx.waitUntil(runUpdateRates(env));
    else ctx.waitUntil(runDepositWatcher(env));
  },
};