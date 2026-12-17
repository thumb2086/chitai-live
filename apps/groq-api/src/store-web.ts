/**
 * store-web.ts — KV-backed web account store for the CF worker.
 * Port of Vercel's lib/store.js (Upstash Redis → Cloudflare KV binding).
 *
 * Same gr:* key scheme as before:
 *   gr:users            blob { token: { ... } }   (password hashes, keys, profile)
 *   gr:credits:<token>  authoritative per-user credit balance (hydrated on read)
 *   gr:ledger:<token>   ledger entries
 *   gr:usage:<yyyymmdd> daily usage aggregates (UTC+8 day keys)
 *   gr:ureq:<token>     per-user recent request log
 *   gr:logs             site-wide recent request log
 *   gr:plans / gr:pricing / gr:event / gr:invites / gr:channels / gr:config
 *   gr:chats:<token>    playground sessions
 *   gr:keystat / gr:itpmcap / gr:daylimit
 */

// ========== KV primitives ==========
async function kvGet<T = any>(env: { KV: KVNamespace }, key: string): Promise<T | null> {
  const raw = await env.KV.get(key);
  if (raw == null) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}
async function kvSet(env: { KV: KVNamespace }, key: string, value: unknown, ttlSeconds?: number): Promise<void> {
  const body = JSON.stringify(value);
  if (ttlSeconds && ttlSeconds > 0) await env.KV.put(key, body, { expirationTtl: ttlSeconds });
  else await env.KV.put(key, body);
}
export { kvGet, kvSet };

const mask = (key: string): string => {
  if (!key || key.length < 10) return '***';
  return key.slice(0, 7) + '…' + key.slice(-4);
};
export { mask };

export async function keyIdOf(key: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  return 'k_' + hex.slice(0, 12);
}

// ========== Pricing ==========
export const POINTS_PER_USD = 1;
export const MODEL_PRICES: Record<string, { input: number; output: number; note?: string; unit?: string }> = {
  'qwen/qwen3.8-27b':    { input: 0.80,  output: 4.0,  note: '預設' },
  'openai/gpt-oss-120b': { input: 0.15,  output: 0.60, note: '穩定快' },
  'openai/gpt-oss-20b':  { input: 0.075, output: 0.30, note: '小快快' },
  'allam-2-7b':          { input: 0,     output: 0,    note: '免費' },
  'deepseek-ai/deepseek-v4.1-flash': { input: 0.15,  output: 0.60, note: 'NV' },
  'z-ai/glm-5.3-flash':              { input: 0.075, output: 0.30, note: 'NV' },
  'openai/gpt-oss-safeguard-20b': { input: 0.075, output: 0.30, note: '安全' },
  'meta-llama/llama-prompt-guard-2-22m': { input: 0.03, output: 0.03, note: '守護' },
  'meta-llama/llama-prompt-guard-2-86m': { input: 0.04, output: 0.04, note: '守護' },
  'whisper-large-v3':       { input: 0, output: 0, unit: '$0.111 / 分鐘', note: '語音轉文字' },
  'whisper-large-v3-turbo': { input: 0, output: 0, unit: '$0.04 / 分鐘',  note: '語音轉文字 快' },
  'canopylabs/orpheus-v1-english':   { input: 0, output: 0, unit: '$22 / 1M 字', note: '文字轉語音' },
  'canopylabs/orpheus-arabic-saudi': { input: 0, output: 0, unit: '$40 / 1M 字', note: '文字轉語音' },
  'nvidia/nemotron-3-embed-1b': { input: 0.02, output: 0, note: 'NV 向量' },
};
export const DEFAULT_PRICING: Record<string, number> = {
  'qwen/qwen3.8-27b': 100,
  'openai/gpt-oss-120b': 100,
  'openai/gpt-oss-20b': 100,
  'openai/gpt-oss-safeguard-20b': 100,
  'allam-2-7b': 1,
  'deepseek-ai/deepseek-v4.1-flash': 1,
  'z-ai/glm-5.3-flash': 1,
  'meta-llama/llama-prompt-guard-2-22m': 1,
  'meta-llama/llama-prompt-guard-2-86m': 1,
  'whisper-large-v3': 1,
  'whisper-large-v3-turbo': 1,
};
export const PRICING_VERSION = 4;
export async function getPricing(env: any): Promise<Record<string, number>> {
  const p = await kvGet<Record<string, number> & { __v?: number }>(env, 'gr:pricing');
  if (!p || (p as any).__v !== PRICING_VERSION) return { ...DEFAULT_PRICING };
  const out: Record<string, number> = { ...(p as any) };
  delete (out as any).__v;
  return { ...DEFAULT_PRICING, ...out };
}
export async function setPricing(env: any, p: Record<string, number>): Promise<void> {
  await kvSet(env, 'gr:pricing', { ...p, __v: PRICING_VERSION });
}

// ========== Model specs (admin faces, keypress page) ==========
export const NV_CHAT_MODELS: Record<string, { label: string }> = {
  'deepseek-ai/deepseek-v4.1-flash': { label: 'DeepSeek V4.1 Flash' },
  'z-ai/glm-5.3-flash':              { label: 'GLM 5.3 Flash' },
};
export const MODEL_SPECS: Record<string, any> = {
  'qwen/qwen3.8-27b':    { tps: 450,  rpm: 30, tpm: 8000,  rpd: 1000,  tpd: 200000, limits: '8K TPM · 30 RPM · 1K RPD · 200K TPD（免費）', ctx: 131042, maxOut: 16384, file: '20 MB', note: '預設' },
  'openai/gpt-oss-120b': { tps: 500,  rpm: 30, tpm: 8000,  rpd: 1000,  tpd: 200000, limits: '8K TPM · 30 RPM · 1K RPD · 200K TPD（免費）', ctx: 131072, maxOut: 65536,  file: '-', note: '穩定快' },
  'openai/gpt-oss-20b':  { tps: 1000, rpm: 30, tpm: 8000,  rpd: 1000,  tpd: 200000, limits: '8K TPM · 30 RPM · 1K RPD · 200K TPD（免費）', ctx: 131072, maxOut: 65536,  file: '-', note: '穩定 小快快' },
  'allam-2-7b':          { tps: null, rpm: null, tpm: null, rpd: null, tpd: null, limits: '—', ctx: null, maxOut: null, file: '-', note: '免費' },
  'openai/gpt-oss-safeguard-20b': { tps: 1000, rpm: 30, tpm: 8000, rpd: 1000, tpd: 200000, limits: '8K TPM · 30 RPM · 1K RPD · 200K TPD', ctx: 131072, maxOut: 65536, file: '-', note: '安全' },
  'meta-llama/llama-prompt-guard-2-22m': { tps: null, rpm: 30, tpm: 15000, rpd: 14400, tpd: 500000, limits: '15K TPM · 30 RPM · 14.4K RPD · 500K TPD', ctx: 512, maxOut: 512, file: '-', note: '守護' },
  'meta-llama/llama-prompt-guard-2-86m': { tps: null, rpm: 30, tpm: 15000, rpd: 14400, tpd: 500000, limits: '15K TPM · 30 RPM · 14.4K RPD · 500K TPD', ctx: 512, maxOut: 512, file: '-', note: '守護' },
  'whisper-large-v3':        { tps: null, rpm: 20, tpm: null, rpd: 2000, tpd: null, ash: 7200, asd: 28800, limits: '7.2K ASH · 20 RPM · 2K RPD', ctx: null, maxOut: null, file: '100 MB', note: 'STT' },
  'whisper-large-v3-turbo':  { tps: null, rpm: 20, tpm: null, rpd: 2000, tpd: null, ash: 7200, asd: 28800, limits: '7.2K ASH · 20 RPM · 2K RPD', ctx: null, maxOut: null, file: '100 MB', note: 'STT 快' },
  'canopylabs/orpheus-v1-english':      { tps: null, rpm: 10, tpm: 1200, rpd: 100, tpd: 3600, limits: '1.2K TPM · 10 RPM · 100 RPD · 3.6K TPD', ctx: 4000, maxOut: 50000, file: '-', note: 'TTS' },
  'canopylabs/orpheus-arabic-saudi':    { tps: null, rpm: 10, tpm: 1200, rpd: 100, tpd: 3600, limits: '1.2K TPM · 10 RPM · 100 RPD · 3.6K TPD', ctx: 4000, maxOut: 50000, file: '-', note: 'TTS' },
};
export function groqLimits(env?: any) {
  const n = (v: any, d: number) => Math.max(1, Number(v) || d);
  const pick = (k: string) => (env && env[k] !== undefined ? env[k] : (globalThis as any).process?.env?.[k]);
  const fromEnv = Boolean(pick('GROQ_RPM_LIMIT') || pick('GROQ_ITPM_LIMIT') || pick('GROQ_TPM_LIMIT') || pick('GROQ_RPD_LIMIT') || pick('GROQ_TPD_LIMIT'));
  return {
    rpm: n(pick('GROQ_RPM_LIMIT'), 30),
    itpm: n(pick('GROQ_ITPM_LIMIT'), 7000),
    tpm: n(pick('GROQ_TPM_LIMIT'), 8000),
    rpd: n(pick('GROQ_RPD_LIMIT'), 1000),
    tpd: n(pick('GROQ_TPD_LIMIT'), 200000),
    scope: 'org',
    measuredAt: '2026-10-03',
    tier: (fromEnv ? 'env-override' : 'on_demand') as string,
  };
}

// ========== Plans ==========
export const DEFAULT_PLANS: Record<string, any> = {
  free:  { label: 'Free',   monthlyQuota: 0, rewardMult: 1,   fee: 0,   day: 3,   h5: 1,  wk: 12,   disc: 1 },
  plus:  { label: 'Plus',   monthlyQuota: 0, rewardMult: 1.5, fee: 20,  day: 10,  h5: 3,  wk: 40,   disc: 0.95 },
  pro:   { label: 'Pro',    monthlyQuota: 0, rewardMult: 2,   fee: 100, day: 25,  h5: 8,  wk: 100,  disc: 0.9 },
  max:   { label: 'Max',    monthlyQuota: 0, rewardMult: 3,   fee: 180, day: 50,  h5: 15, wk: 200,  disc: 0.85 },
  ultra: { label: 'Ultra',  monthlyQuota: 0, rewardMult: 5,   fee: 400, day: 120, h5: 35, wk: 480,  disc: 0.8 },
  unlimit: { label: 'Unlimit', monthlyQuota: 0, rewardMult: 8, fee: 700, day: 0,  h5: 0,  wk: 1000, disc: 0.75 },
};
export const PLANS_VERSION = 9;
export async function getPlans(env: any): Promise<Record<string, any>> {
  const p = await kvGet<Record<string, any> & { __v?: number }>(env, 'gr:plans');
  const clone = () => JSON.parse(JSON.stringify(DEFAULT_PLANS));
  if (!p || (p as any).__v !== PLANS_VERSION) return clone();
  const out: Record<string, any> = { ...(p as any) };
  delete (out as any).__v;
  return { ...clone(), ...out };
}
export async function setPlans(env: any, plans: Record<string, any>): Promise<void> {
  await kvSet(env, 'gr:plans', { ...plans, __v: PLANS_VERSION });
}
export function activePlanOf(u: any, plans: Record<string, any>): string {
  const id = (u && u.plan) || 'free';
  if (id !== 'free' && u.subUntil && Date.now() > Date.parse(u.subUntil)) return 'free';
  return plans[id] ? id : 'free';
}
export function normalizeEventMult(e: any): { rewardMult: number; usageMult: number } {
  const legacy = Number(e && e.mult) || 1;
  const rw = e && e.rewardMult != null ? Number(e.rewardMult) : legacy;
  const us = e && e.usageMult != null ? Number(e.usageMult) : legacy;
  const ok = (v: number) => (Number.isFinite(v) && v > 0 ? v : 1);
  return { rewardMult: ok(rw), usageMult: ok(us) };
}
export function planCapsFor(plans: Record<string, any>, planId: string, ev?: any) {
  const p = plans[planId] || plans.free || {};
  const m = ev ? normalizeEventMult(ev).usageMult : 1;
  const d = Number(p.disc);
  return {
    id: plans[planId] ? planId : 'free',
    day: (Number(p.day) || 0) * m,
    h5: (Number(p.h5) || 0) * m,
    wk: (Number(p.wk) || 0) * m,
    disc: d > 0 && d <= 1 ? d : 1,
    fee: Number(p.fee) || 0,
    rewardMult: Number(p.rewardMult) || 1,
    monthlyQuota: Number(p.monthlyQuota) || 0,
    label: p.label || planId,
  };
}
export function planChange(curPlan: string | undefined, wantPlan: string, curFee: number, wantFee: number, subUntil: string | undefined, now: number) {
  const DAY = 86400000;
  const wasSubscribed = !!subUntil && Number.isFinite(Date.parse(subUntil));
  const expMs = wasSubscribed ? Date.parse(subUntil as string) : 0;
  const base = Math.max(now, expMs);
  const newUntil = new Date(base + 30 * DAY).toISOString();
  const days = Math.round((base + 30 * DAY - now) / DAY);
  if (!wasSubscribed || !curPlan || curPlan === 'free') {
    return { mode: 'first', charge: wantFee, subUntil: newUntil, days: 30, note: '首次訂閱：30 天' };
  }
  if (wantFee > curFee) {
    return { mode: 'upgrade', charge: wantFee - curFee, subUntil: newUntil, days, note: `升級：只收差額 ${wantFee - curFee} 點，時間 +30 天（${days} 天）` };
  }
  if (wantFee < curFee) {
    return { mode: 'downgrade', charge: 0, subUntil: wasSubscribed ? subUntil! : newUntil, days: Math.round((expMs - now) / DAY), note: '降級：本期不變，到期自動切換' };
  }
  return { mode: 'none', charge: 0, subUntil: wasSubscribed ? subUntil! : newUntil, days: Math.round((expMs - now) / DAY), note: '同價差不變' };
}
export function maybeRenew(u: any, plans: Record<string, any>, token: string): string | null {
  if (!u || !u.plan || u.plan === 'free' || !u.subUntil) return null;
  const exp = Date.parse(u.subUntil);
  if (!Number.isFinite(exp) || Date.now() <= exp) return null;
  if (u.pendingPlan) {
    const target = String(u.pendingPlan);
    const tp = plans[target];
    const tfee = tp ? Number(tp.fee) || 0 : 0;
    if (!tp || target === 'free') { u.plan = 'free'; u.monthlyQuota = 0; u.pendingPlan = ''; return 'downgraded'; }
    const canPayNext = !u.subCancel && (u.credits === -1 || (Number(u.credits) || 0) >= tfee);
    if (!canPayNext) { u.plan = 'free'; u.monthlyQuota = 0; u.pendingPlan = ''; return 'dropped'; }
    if (tfee > 0 && u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) - tfee) * 1e6) / 1e6;
    u.plan = target; u.monthlyQuota = Number(tp.monthlyQuota) || 0;
    u.subUntil = new Date(Date.now() + 30 * 86400000).toISOString();
    u.pendingPlan = ''; u.subCancel = false; return 'switched';
  }
  const p = plans[u.plan];
  const fee = p ? Number(p.fee) || 0 : 0;
  const canPay = !u.subCancel && p && (u.credits === -1 || (Number(u.credits) || 0) >= fee);
  if (!canPay) { u.plan = 'free'; u.monthlyQuota = 0; return 'dropped'; }
  if (fee > 0 && u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) - fee) * 1e6) / 1e6;
  u.subUntil = new Date(Date.now() + 30 * 86400000).toISOString();
  u.subCancel = false; return 'renewed';
}

// ========== Event（全站活動倍率） ==========
const EMPTY_EVENT = { enabled: false, label: '', mult: 1, rewardMult: 1, usageMult: 1, until: '' };
export async function getEvent(env: any) {
  const e = (await kvGet<any>(env, 'gr:event')) || {};
  return { ...EMPTY_EVENT, ...e };
}
export async function setEvent(env: any, e: any) { await kvSet(env, 'gr:event', e); }
export async function resetEvent(env: any) { await kvSet(env, 'gr:event', { ...EMPTY_EVENT }); return { ...EMPTY_EVENT }; }
export function activeEvent(ev: any) {
  if (!ev || !ev.enabled) return null;
  const t = new Date(Date.now() + 8 * 3600000);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
  if (ev.until && today > String(ev.until)) return null;
  return { ...ev, ...normalizeEventMult(ev) };
}

// ========== Day / hour keys (UTC+8) ==========
function twDate(d?: Date) { return new Date((d ? d.getTime() : Date.now()) + 8 * 3600000); }
export function dayKey(d?: Date): string {
  const t = twDate(d); const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}`;
}
function hourKey(d?: Date): string {
  const t = twDate(d); const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}`;
}
export function hourlySpend(u: any, hours: number): number {
  if (!u || !u.uh) return 0;
  const cut = hourKey(new Date(Date.now() - hours * 3600000));
  let s = 0;
  for (const [k, v] of Object.entries(u.uh)) if (k > cut) s += Number(v) || 0;
  return s;
}
export function streakDays(logArr: string[]): number {
  const set = new Set(Array.isArray(logArr) ? logArr : []);
  const fmt = (ms: number) => {
    const d = new Date(ms + 8 * 3600000); const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  };
  let cur = Date.now();
  if (!set.has(fmt(cur))) cur -= 86400000;
  let n = 0;
  while (set.has(fmt(cur))) { n++; cur -= 86400000; }
  return n;
}
export function streakMult(n: number): number { return n >= 30 ? 3 : n >= 14 ? 2 : n >= 7 ? 1.5 : 1; }

// ========== Credits (per-user key is authoritative) ==========
export async function hydrateCredits(env: any, users: Record<string, any>): Promise<Record<string, any>> {
  await Promise.all(Object.entries(users || {}).map(async ([token, u]: [string, any]) => {
    if (!u || typeof u !== 'object') return;
    const key = 'gr:credits:' + token;
    try {
      let raw = await env.KV.get(key);
      if (raw == null) {
        const seed = Number(u.credits);
        const init = Number.isFinite(seed) ? String(seed) : '0';
        await env.KV.put(key, init);
        raw = init;
      }
      const v = Number(raw);
      u.credits = Number.isFinite(v) ? v : 0;
    } catch { u.credits = Number(u.credits) || 0; }
  }));
  return users;
}
export async function setCredits(env: any, token: string, v: number): Promise<void> {
  await env.KV.put('gr:credits:' + token, String(v));
}

// ========== Users blob ==========
export async function getUsers(env: any): Promise<Record<string, any> | null> {
  const u = await kvGet<Record<string, any>>(env, 'gr:users');
  if (!u) return null;
  return hydrateCredits(env, u);
}
export async function setUsers(env: any, users: Record<string, any>): Promise<void> {
  await kvSet(env, 'gr:users', users);
  // keep the per-user credit keys in sync (hydration favors them)
  await Promise.all(Object.entries(users || {}).map(async ([token, u]: [string, any]) => {
    if (!u || typeof u !== 'object') return;
    const c = Number(u.credits);
    if (Number.isFinite(c)) { try { await env.KV.put('gr:credits:' + token, String(c)); } catch { /* per-user key best effort */ } }
  }));
}

// ========== Daily usage aggregates ==========
export async function getUsageDays(env: any, days?: number | string) {
  const n = Math.max(1, Math.min(365, Number(days) || 7));
  const now = new Date();
  const list: Date[] = [];
  for (let i = 0; i < n; i++) list.push(new Date(now.getTime() - i * 86400000));
  const isoOf = (d: Date) => {
    const tw = new Date(d.getTime() + 8 * 3600000);
    return `${tw.getUTCFullYear()}-${String(tw.getUTCMonth() + 1).padStart(2, '0')}-${String(tw.getUTCDate()).padStart(2, '0')}`;
  };
  const out: { day: string; data: Record<string, any> }[] = [];
  for (const d of list) {
    const raw = await env.KV.get(`gr:usage:${dayKey(d)}`);
    let data: Record<string, any> = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* tolerate */ }
    out.push({ day: isoOf(d), data });
  }
  return out;
}
export async function recordUsage(env: any, userToken: string | null, model: string, tokens: number, points?: number): Promise<void> {
  if (!userToken) return;
  const dk = `gr:usage:${dayKey()}`;
  try {
    const raw = await env.KV.get(dk);
    const day: Record<string, any> = raw ? (JSON.parse(raw) || {}) : {};
    const e = day[userToken] || { tokens: 0, points: 0, reqs: 0, models: {} };
    const tkAdd = Math.max(0, Number(tokens) || 0);
    e.tokens = (Number(e.tokens) || 0) + tkAdd;
    e.points = (Number(e.points) || 0) + Math.max(0, Number(points) || 0);
    e.reqs = (e.reqs || 0) + 1;
    const prev = e.models?.[model];
    if (e.models == null) e.models = {};
    if (prev === undefined) e.models[model] = { r: 1, tk: tkAdd };
    else if (typeof prev === 'number') e.models[model] = { r: prev + 1, tk: tkAdd };
    else { prev.r = (prev.r || 0) + 1; prev.tk = (prev.tk || 0) + tkAdd; }
    day[userToken] = e;
    await env.KV.put(dk, JSON.stringify(day), { expirationTtl: 365 * 86400 });
  } catch { /* usage recording must not break requests */ }
}

// ========== Request logs ==========
export async function logRequest(env: any, entry: Record<string, unknown>): Promise<void> {
  try {
    const logs = (await kvGet<any[]>(env, 'gr:logs')) || [];
    logs.unshift({ t: Date.now(), ...entry });
    await kvSet(env, 'gr:logs', logs.slice(0, 100));
  } catch { /* tolerate */ }
}
export async function getLogs(env: any): Promise<any[]> {
  const logs = await kvGet<any[]>(env, 'gr:logs');
  return Array.isArray(logs) ? logs : [];
}
export async function logUserReq(env: any, userToken: string, entry: Record<string, unknown>): Promise<void> {
  try {
    const arr = (await kvGet<any[]>(env, 'gr:ureq:' + userToken)) || [];
    arr.unshift({ t: Date.now(), ...entry });
    await kvSet(env, 'gr:ureq:' + userToken, arr.slice(0, 200), 365 * 86400);
  } catch { /* tolerate */ }
}
export async function getUserReqs(env: any, userToken: string): Promise<any[]> {
  const arr = await kvGet<any[]>(env, 'gr:ureq:' + userToken);
  return Array.isArray(arr) ? arr : [];
}

// ========== Ledger ==========
const LEDGER_MAX = 200;
const LEDGER_TTL = 365 * 86400;
export async function ledgerToUser(env: any, token: string, entry: any): Promise<boolean> {
  try {
    if (!token) return false;
    const key = 'gr:ledger:' + token;
    const raw = await env.KV.get(key);
    let arr: any[] = [];
    try { arr = raw ? JSON.parse(raw) : []; } catch { arr = []; }
    if (!Array.isArray(arr)) arr = [];
    const amt = Number(entry && entry.amount) || 0;
    const bal = Number(entry && entry.balanceAfter);
    arr.unshift({
      t: (entry && entry.t) || Date.now(),
      kind: String((entry && entry.kind) || 'other'),
      dir: (entry && entry.dir) === 'in' ? 'in' : 'out',
      amount: bal === -1 ? 0 : amt,
      unlimited: bal === -1 ? 1 : 0,
      label: String((entry && entry.label) || ''),
      detail: String((entry && entry.detail) || ''),
    });
    await kvSet(env, key, arr.slice(0, LEDGER_MAX), LEDGER_TTL);
    return true;
  } catch { return false; }
}
export async function ledgerGet(env: any, token: string, limit?: number): Promise<any[]> {
  const arr = await kvGet<any[]>(env, 'gr:ledger:' + token);
  if (!Array.isArray(arr)) return [];
  const n = Number(limit) > 0 ? Number(limit) : LEDGER_MAX;
  return arr.slice(0, n);
}

// ========== Invites ==========
export async function getInvites(env: any): Promise<Record<string, any>> {
  return (await kvGet<Record<string, any>>(env, 'gr:invites')) || {};
}
export async function setInvites(env: any, inv: Record<string, any>): Promise<void> {
  await kvSet(env, 'gr:invites', inv);
}
export function newInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(6));
  let s = '';
  for (const x of b) s += chars[x % chars.length];
  return s.slice(0, 4) + '-' + s.slice(4);
}

// ========== Channels ==========
export async function getChannels(env: any): Promise<Record<string, any>> {
  return (await kvGet<Record<string, any>>(env, 'gr:channels')) || {};
}
export async function setChannels(env: any, chs: Record<string, any>): Promise<void> {
  await kvSet(env, 'gr:channels', chs);
}
export function newChannelId(): string {
  return 'ch_' + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function upstreamUrl(ch: any, path: string): string {
  const base = String(ch.baseUrl || 'https://api.groq.com/openai/v1').replace(/\/+$/, '');
  return `${base}/${String(path).replace(/^\/+/, '')}`;
}

// ========== Chats (Playground sessions) ==========
export async function getChats(env: any, userToken: string): Promise<any[]> {
  const arr = await kvGet<any[]>(env, 'gr:chats:' + userToken);
  return Array.isArray(arr) ? arr : [];
}
export async function setChats(env: any, userToken: string, all: any[]): Promise<void> {
  await kvSet(env, 'gr:chats:' + userToken, (all || []).slice(0, 30), 365 * 86400);
}
export function sessionSpend(c: any): { spend: number; paid: number; tokens: number; runs: number } {
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  let spend = 0, paid = 0, tokens = 0, runs = 0;
  const base = c && c.spendBase;
  if (base && typeof base === 'object') {
    spend += Number(base.v) || 0; paid += Number(base.c) || 0;
    tokens += (Number(base.ti) || 0) + (Number(base.to) || 0); runs += Number(base.runs) || 0;
  }
  for (const m of (c && Array.isArray(c.messages) ? c.messages : [])) {
    const x = m && m.b;
    if (!x || typeof x !== 'object') continue;
    runs++;
    spend += Number(x.v) || 0;
    paid += Number(x.c) || 0;
    tokens += (Number(x.ti) || 0) + (Number(x.to) || 0);
  }
  return { spend: r6(spend), paid: r6(paid), tokens, runs };
}

// ========== Key pressure (admin) ==========
export async function getKeyStat(env: any): Promise<{ day: string; keys: Record<string, any> }> {
  const s = await kvGet<any>(env, 'gr:keystat');
  return s && s.keys ? s : { day: '', keys: {} };
}
export async function getItpmCaps(env: any): Promise<Record<string, any>> {
  const o = await kvGet<Record<string, any>>(env, 'gr:itpmcap');
  return o && typeof o === 'object' ? o : {};
}
export async function getDayLimits(env: any): Promise<Record<string, any>> {
  const o = await kvGet<Record<string, any>>(env, 'gr:daylimit');
  return o && typeof o === 'object' ? o : {};
}
export async function getConfig(env: any): Promise<Record<string, any>> {
  const o = await kvGet<Record<string, any>>(env, 'gr:config');
  return o && typeof o === 'object' ? o : {};
}
export async function setConfig(env: any, cfg: Record<string, any>): Promise<void> {
  await kvSet(env, 'gr:config', cfg || {});
}
export async function getManagedKeys(env: any): Promise<any[]> {
  const arr = await kvGet<any[]>(env, 'gr:keys');
  return Array.isArray(arr) ? arr : [];
}
