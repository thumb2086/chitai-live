/**
 * Zixi Ecosystem — Web 中轉站 API (CF-native rewrite of Vercel's api/auth.js & api/admin.js)
 * Backed by the same KV namespace as groq-router (gr:* keys). Port semantics preserved.
 */

import { Hono } from 'hono';
import * as S from './store-web';

export interface WebEnv {
  KV: KVNamespace;
  ADMIN_TOKEN?: string;
  ROUTER_TOKEN?: string;
  GROQ_KEYS?: string;
  GROQ_RPM_LIMIT?: string; GROQ_ITPM_LIMIT?: string; GROQ_TPM_LIMIT?: string; GROQ_RPD_LIMIT?: string; GROQ_TPD_LIMIT?: string;
  ENVIRONMENT: string;
}

// ========== Token helpers (same format as Vercel codebase) ==========
const TOK_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
function randomToken(prefix: string): string {
  const buf = crypto.getRandomValues(new Uint8Array(32));
  let s = '';
  for (let i = 0; i < buf.length; i++) s += TOK_CHARS[buf[i] % TOK_CHARS.length];
  return `${prefix}_${s}`;
}
function newSalt(): string { return [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2,'0')).join(''); }
async function hashPassword(password: string, salt: string): Promise<string> {
  const data = new TextEncoder().encode(salt + "::" + password);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2,'0')).join('');
}
function newApiKeySecret(): string { return 'ak_' + crypto.randomUUID().replace(/-/g,'').slice(0,24); }
function newApiKeyId(): string { return 'aki_' + [...crypto.getRandomValues(new Uint8Array(5))].map(b => b.toString(16).padStart(2,'0')).join(''); }
function newApiKey(name: string) { return { id: newApiKeyId(), name: name || '預設金鑰', secret: newApiKeySecret(), disabled: false, rag: 'auto', overage: false, cap: 0, spent: 0, createdAt: new Date().toISOString(), lastUsed: 0, requests: 0 }; }
function newMyCode(users: Record<string, any>): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (;;) {
    const b = crypto.getRandomValues(new Uint8Array(8));
    let s = '';
    for (const x of b) s += chars[x % chars.length];
    const code = `U-${s.slice(0,4)}-${s.slice(4,8)}`;
    if (!Object.values(users).some((u: any) => u.myCode === code)) return code;
  }
}

// ========== Web user shape ==========
export interface WebApiKey {
  id: string; name: string; secret: string; disabled: boolean; rag: string;
  overage: boolean; createdAt: string; lastUsed: number;
  cap: number; spent: number; requests: number;
}
export interface WebUser {
  name: string; role: 'user' | 'admin'; credits: number;
  passwordHash?: string; salt?: string; session: string;
  usedTokens: number; createdAt: string; disabled: boolean;
  plan?: string; monthlyQuota?: number; subUntil?: string; subCancel?: boolean; pendingPlan?: string; quotaReset?: string;
  checkinLog?: string[]; refCount?: number; myCode?: string; referredBy?: string; redeemedCodes?: string[];
  keys?: WebApiKey[]; uh?: Record<string, number>; notifSeen?: number;
}
const cleanUser = (token: string, u: any) => ({
  token, name: u.name, role: u.role, credits: u.credits,
  usedTokens: u.usedTokens || 0, disabled: !!u.disabled, createdAt: u.createdAt || '',
  checkinLog: healCheckinLog(u),
  myCode: u.myCode || '', refCount: u.refCount || 0, referredBy: u.referredBy || '',
  plan: u.plan || 'free',
  apiKeys: (Array.isArray(u.keys) ? u.keys : []).map((k: any) => ({
    id: k.id, name: k.name, secret: k.secret, disabled: !!k.disabled,
    rag: k.rag === 'on' || k.rag === 'off' ? k.rag : 'auto',
    overage: !!k.overage,
    cap: Number(k.cap) || 0, spent: Number(k.spent) || 0,
    createdAt: k.createdAt || '', lastUsed: k.lastUsed || 0,
  })),
});
function healCheckinLog(u: any): string[] {
  const log = Array.isArray(u.checkinLog) ? u.checkinLog.slice() : [];
  if (u.lastCheckin && !log.includes(u.lastCheckin)) log.push(u.lastCheckin);
  log.sort();
  return log.slice(-90);
}

// ========== Auth ==========
export interface AuthClaims {
  ok: boolean; kind: 'admin' | 'user' | 'none' | 'legacy';
  user?: { token: string } & any; session?: boolean; reason?: string;
  viaAdminToken?: boolean;
}
async function auth(env: WebEnv, req: Request): Promise<AuthClaims> {
  const h = req.headers.get('authorization') || '';
  let tok = h.startsWith('Bearer ') ? h.slice(7).trim() : h.trim();
  if (!tok) { const x = req.headers.get('x-api-key'); tok = x ? x.trim() : ''; }
  if (!tok) return { ok: false, kind: 'none' };
  if (env.ADMIN_TOKEN && tok === env.ADMIN_TOKEN) {
    // 綁定到首要 admin 帳號：ADMIN_TOKEN 與該帳號同視，餘額/用量/管理權限都一致
    const users = await S.getUsers(env);
    const owner = users ? Object.entries(users).find(([, u]: [string, any]) => u.role === 'admin' && !u.disabled) : null;
    if (owner) { const [ownerTok, u] = owner; return { ok: true, kind: 'admin', user: { token: ownerTok, ...u }, viaAdminToken: true }; }
    return { ok: true, kind: 'admin', viaAdminToken: true };
  }
  const users = await S.getUsers(env);
  if (tok.startsWith('ses_')) {
    if (!users) return { ok: false, kind: 'none', reason: 'session 已過期' };
    const found = Object.entries(users).find(([, u]: [string, any]) => u.session === tok && !u.disabled);
    if (found) { const [userToken, u] = found; return { ok: true, kind: u.role === 'admin' ? 'admin' : 'user', user: { token: userToken, ...u }, session: true }; }
    return { ok: false, kind: 'none', reason: 'session 已過期' };
  }
  if (users && (users as any)[tok]) {
    const u = (users as any)[tok];
    if (u.disabled) return { ok: false, kind: 'none', reason: '帳號已停用' };
    return { ok: true, kind: u.role === 'admin' ? 'admin' : 'user', user: { token: tok, ...u } };
  }
  if (users) {
    for (const [ownerTok, u] of Object.entries<any>(users)) {
      const k = (u.keys || []).find((x: any) => x.secret === tok);
      if (k) {
        if (u.disabled) return { ok: false, kind: 'none', reason: '帳號已停用' };
        if (k.disabled) return { ok: false, kind: 'none', reason: '此金鑰已停用' };
        return { ok: true, kind: u.role === 'admin' ? 'admin' : 'user', user: { token: ownerTok, ...u } };
      }
    }
  }
  if (env.ROUTER_TOKEN && tok === env.ROUTER_TOKEN) return { ok: true, kind: 'legacy' };
  return { ok: false, kind: 'none' };
}
const requireAdmin = (a: AuthClaims) => a.ok && a.kind === 'admin';
const json = (c: any, status: number, body: any) => c.json(body, status);

// ========== Notices / personal notifications (gr:notice / gr:notif:<token>) ==========
async function readArr(env: WebEnv, key: string): Promise<any[]> {
  try { const arr = await S.kvGet<any[]>(env, key); return Array.isArray(arr) ? arr : []; } catch { return []; }
}
async function writeArr(env: WebEnv, key: string, arr: any[], ttlDays: number): Promise<boolean> {
  try { await S.kvSet(env, key, arr, ttlDays * 86400); return true; } catch { return false; }
}
async function pushNotice(env: WebEnv, type: string, title: string, body: string, extra?: any) {
  const n = { t: Date.now(), id: 'N' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), type, title: String(title || ''), body: String(body || ''), ...(extra || {}) };
  const arr = await readArr(env, 'gr:notice');
  const dup = arr.find((x: any) => x.type === type && x.title === n.title && (n.t - (x.t || 0)) < 60000);
  if (dup) return null;
  arr.unshift(n);
  await writeArr(env, 'gr:notice', arr.slice(0, 30), 180);
  return n;
}
async function listNotices(env: WebEnv, seenTs: number) {
  const arr = await readArr(env, 'gr:notice');
  const since = Number(seenTs) || 0;
  return { notices: arr.filter(x => (x.t || 0) > since), unseen: arr.filter(x => (x.t || 0) > since).length, latestTs: arr.length ? (arr[0].t || 0) : 0 };
}
async function listNotifs(env: WebEnv, token: string, sinceTs: number) {
  const arr = await readArr(env, 'gr:notif:' + token);
  const since = Number(sinceTs) || 0;
  return { notifs: arr, unseen: arr.filter(x => (x.t || 0) > since).length, latestTs: arr.length ? (arr[0].t || 0) : 0 };
}
async function pushNotif(env: WebEnv, token: string, type: string, title: string, body: string, extra?: any) {
  if (!token) return null;
  const n = { t: Date.now(), id: 'P' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), type, title: String(title || ''), body: String(body || ''), ...(extra || {}) };
  const arr = await readArr(env, 'gr:notif:' + token);
  const head = arr[0];
  if (head && head.type === type && head.title === n.title && (n.t - (head.t || 0)) < 3600000) {
    head.times = (head.times || 1) + 1; head.t = n.t; arr[0] = head;
    await writeArr(env, 'gr:notif:' + token, arr.slice(0, 30), 90);
    return head;
  }
  arr.unshift(n);
  await writeArr(env, 'gr:notif:' + token, arr.slice(0, 30), 90);
  return n;
}
async function markSeen(env: WebEnv, token: string, seenTs: number) {
  const users = (await S.getUsers(env)) || {};
  const u = (users as any)[token];
  if (!u) return { ok: false };
  const ts = Number(seenTs) || Date.now();
  if (!(Number(u.notifSeen) > ts)) u.notifSeen = ts;
  await S.setUsers(env, users);
  return { ok: true, notifSeen: u.notifSeen };
}
function diffPricing(before: any, after: any) {
  const B = before || {}, A = after || {};
  const changed: any[] = [], added: string[] = [];
  for (const [m, v] of Object.entries(A)) {
    if (!(m in B)) { added.push(m); continue; }
    const ov = Number(B[m]), nv = Number(v);
    if (Number.isFinite(ov) && Number.isFinite(nv) && ov !== nv) changed.push({ model: m, from: ov, to: nv });
  }
  const removed = Object.keys(B).filter(m => !(m in A));
  return { changed, added, removed };
}
function pricingBody(diff: any, pointsPerUsd: number) {
  const p = (x: number) => '×' + x;
  const parts: string[] = [];
  if (diff.changed.length) parts.push('倍率調整：' + diff.changed.map((c: any) => `${c.model} ${p(c.from)}→${p(c.to)}`).join('、'));
  if (diff.added.length) parts.push('新增計費：' + diff.added.join('、'));
  if (diff.removed.length) parts.push('移除計費：' + diff.removed.join('、'));
  const rate = pointsPerUsd ? `（1 點 = US$${pointsPerUsd}）` : '';
  return parts.join('\n') + rate;
}
const channelsServing = (id: string, chanRaw: any) => {
  const full = String(id || '');
  const bare = full.includes('/') ? full.slice(full.indexOf('/') + 1) : full;
  const list = (chanRaw && typeof chanRaw === 'object' && !Array.isArray(chanRaw)) ? Object.values(chanRaw) : (Array.isArray(chanRaw) ? chanRaw : []);
  return list.filter((c: any) => c && typeof c === 'object' && !c.disabled).filter((c: any) => {
    if (!c.models) return true;
    const ms = Array.isArray(c.models) ? c.models : Object.keys(c.models || {});
    return ms.some((m: any) => {
      const t = String(m).replace(/^\/+/, '');
      return t === full || t === bare || (t.includes('/') && t.slice(t.indexOf('/') + 1) === bare);
    });
  }).map((c: any) => ({ id: c.id || '', name: c.name || c.id || '(未命名)', viaCustomUrl: !!c.baseUrl, baseUrl: c.baseUrl || null, weight: c.weight ?? null, models: Array.isArray(c.models) ? c.models.map(String) : null }));
};

// ========== Shared context helpers ==========
const normalizeBaseUrl = (v: any): string => {
  let s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s;
};
const todayTW = () => {
  const t = new Date(Date.now() + 8 * 3600000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
};
async function ensureMonthlyQuota(env: WebEnv, users: Record<string, any>, token: string): Promise<boolean> {
  const u = users[token];
  if (!u) return false;
  try { const plans = await S.getPlans(env); if (S.activePlanOf(u, plans) === 'free') return false; } catch { /* bypass 失敗不影響 */ }
  if (!u.monthlyQuota || Number(u.monthlyQuota) <= 0) return false;
  const t = new Date();
  const ym = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
  if (u.quotaReset === ym) return false;
  u.quotaReset = ym;
  if (u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) + Number(u.monthlyQuota)) * 1e6) / 1e6;
  return true;
}
const ensureApiKey = (users: Record<string, any>, token: string) => {
  const u = users[token];
  if (!u || u.disabled) return false;
  if (Array.isArray(u.keys)) return false;
  u.keys = [newApiKey('預設金鑰')] as any;
  return true;
};


// ========== Routes: /api/auth ==========
export const authApi = new Hono<{ Bindings: WebEnv }>();

authApi.post('/', async (c) => {
  const env = c.env;
  const body: any = await c.req.json().catch(() => ({}));
  const url = new URL(c.req.url);
  const action = String((body && body.action) || url.searchParams.get('action') || 'me').trim().toLowerCase();

  if (action === 'register') return handleRegister(c, env, body);
  if (action === 'login') return handleLogin(c, env, body);

  const a = await auth(env, c.req.raw);
  if (!a.ok) return json(c, 401, { ok: false, error: { message: '未登入' } });

  switch (action) {
    case 'logout': return handleLogout(c, env, a);
    case 'me': return handleMe(c, env, a);
    case 'usage': return handleUsage(c, env, a, url, body);
    case 'ledger': return handleLedger(c, env, a);
    case 'reqdetail': return handleReqDetail(c, env, a, url);
    case 'metrics': return handleMetrics(c, env, a, url);
    case 'speed': return json(c, 200, { ok: true, points: [] });
    case 'pricing': return handlePricing(c, env);
    case 'model.detail': return handleModelDetail(c, env, a, url);
    case 'notif': return handleNotifPost(c, env, a, url, body);
    case 'invites.redeem': return handleInvitesRedeem(c, env, a, body);
    case 'checkin': return handleCheckin(c, env, a);
    case 'plan.info': return handlePlanInfo(c, env, a, body);
    case 'plan.subscribe': return handlePlanSubscribe(c, env, a, body);
    case 'plan.cancel':
    case 'plan.resume': return handlePlanCancelResume(c, env, a, action);
    case 'chats.list': return handleChatsList(c, env, a);
    case 'chats.get': return handleChatsGet(c, env, a, body);
    case 'chats.save': return handleChatsSave(c, env, a, body);
    case 'chats.delete': return handleChatsDelete(c, env, a, body);
    case 'ak.create': return handleAkCreate(c, env, a, body);
    case 'ak.toggle': return handleAkToggle(c, env, a, body);
    case 'ak.cap': return handleAkCap(c, env, a, body);
    case 'ak.reset-spent': return handleAkResetSpent(c, env, a, body);
    case 'ak.overage': return handleAkOverage(c, env, a, body);
    case 'ak.rag': return handleAkRag(c, env, a, body);
    case 'ak.delete': return handleAkDelete(c, env, a, body);
    default: return json(c, 400, { ok: false, error: { message: `未知 action: ${action}` } });
  }
});

authApi.get('/', async (c) => {
  const env = c.env;
  const a = await auth(env, c.req.raw);
  if (!a.ok) return json(c, 401, { ok: false, error: { message: '未登入' } });
  const url = new URL(c.req.url);
  const action = (url.searchParams.get('action') || 'me').toLowerCase();

  switch (action) {
    case 'me': return handleMe(c, env, a);
    case 'usage': return handleUsage(c, env, a, url, {});
    case 'ledger': return handleLedger(c, env, a);
    case 'reqdetail': return handleReqDetail(c, env, a, url);
    case 'metrics': return handleMetrics(c, env, a, url);
    case 'pricing': return handlePricing(c, env);
    case 'speed': return json(c, 200, { ok: true, points: [] });
    case 'notif': return handleNotifGet(c, env, a, url);
    case 'model.detail': return handleModelDetail(c, env, a, url);
    case 'chats.list': return handleChatsList(c, env, a);
    case 'chats.get': return handleChatsGet(c, env, a, {});
    default: return json(c, 400, { ok: false, error: { message: `未知 action: ${action}` } });
  }
});

// ========== Register / Login / Logout ==========
async function handleRegister(c: any, env: WebEnv, body: any) {
  const name = String(body.name || '').trim();
  const password = String(body.password || '');
  if (!/^[\w\u4e00-\u9fff]{2,24}$/.test(name)) return json(c, 400, { ok: false, error: { message: '名稱需 2~24 字（英文數字底線中文）' } });
  if (password.length < 6) return json(c, 400, { ok: false, error: { message: '密碼至少 6 字' } });
  const users = (await S.getUsers(env)) || {};
  const dup = Object.values(users).some((u: any) => String(u.name || '').toLowerCase() === name.toLowerCase());
  if (dup) return json(c, 409, { ok: false, error: { message: '這名稱已被註冊' } });
  const token = randomToken('usr'); const salt = newSalt(); const session = randomToken('ses');
  const pwHash = await hashPassword(password, salt);
  (users as any)[token] = { name, role: 'user', credits: 0, passwordHash: pwHash, salt, session,
    usedTokens: 0, createdAt: new Date().toISOString(), disabled: false,
    myCode: newMyCode(users), plan: 'free', monthlyQuota: 0, quotaReset: '', checkinLog: [], refCount: 0, referredBy: '',
    keys: [newApiKey('預設金鑰')] };
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, session, user: cleanUser(token, (users as any)[token]), token, note: '註冊成功，歡迎使用' });
}
async function handleLogin(c: any, env: WebEnv, body: any) {
  const name = String(body.name || '').trim().toLowerCase();
  const password = String(body.password || '');
  const users = (await S.getUsers(env)) || {};
  const found = Object.entries(users).find(([, u]: [string, any]) => String(u.name || '').toLowerCase() === name);
  if (!found) return json(c, 401, { ok: false, error: { message: '帳號或密碼錯誤' } });
  const [token, u]: [string, any] = found as any;
  if (u.disabled) return json(c, 403, { ok: false, error: { message: '帳號已停用' } });
  const pwHash = await hashPassword(password, u.salt || '');
  if (pwHash !== u.passwordHash) return json(c, 401, { ok: false, error: { message: '帳號或密碼錯誤' } });
  u.session = randomToken('ses'); await S.setUsers(env, users);
  return json(c, 200, { ok: true, session: u.session, user: cleanUser(token, u) });
}
async function handleLogout(c: any, env: WebEnv, a: AuthClaims) {
  // ADMIN_TOKEN 身分不歸零首要 admin 帳號的 session（只是這個瀏覽器要走），避免把帳號本尊登出
  if (a.user && !a.viaAdminToken) {
    const users = (await S.getUsers(env)) || {};
    if ((users as any)[a.user.token]) { (users as any)[a.user.token].session = ''; await S.setUsers(env, users); }
  }
  return json(c, 200, { ok: true });
}

// ========== Me / account ==========
async function handleMe(c: any, env: WebEnv, a: AuthClaims) {
  if (a.kind === 'legacy') return json(c, 200, { ok: true, kind: 'legacy', note: '共用入口，不扣點' });
  if (a.kind === 'admin' && !a.user) {
    return json(c, 200, { ok: true, kind: 'admin', name: 'ADMIN_TOKEN', note: '最高權限後門' });
  }
  let event: any = null;
  try { event = S.activeEvent(await S.getEvent(env)); } catch { event = null; }
  let userObj: any = a.user;
  try {
    const users = (await S.getUsers(env)) || {};
    const fresh = (users as any)[userObj.token];
    if (fresh) {
      let dirty = false;
      if (!fresh.myCode) { fresh.myCode = newMyCode(users); dirty = true; }
      if (ensureApiKey(users, userObj.token)) dirty = true;
      if (dirty) await S.setUsers(env, users);
      userObj = { ...fresh, token: userObj.token };
    }
  } catch { /* 補發失敗不擋路 */ }
  // 簽到按鈕面額（與實際發放同一條式）
  let checkinAward = 10;
  try {
    const rawA = Number((c.env as any).CHECKIN_CREDITS);
    let aw = (Number.isFinite(rawA) && rawA > 0) ? rawA : 1;
    if (event) aw *= S.normalizeEventMult(event).rewardMult || 1;
    const plans = await S.getPlans(env);
    aw *= Number((plans[userObj.plan || 'free'] || {}).rewardMult) || 1;
    checkinAward = aw;
  } catch { /* 顯示失敗不擋路 */ }
  let checkinStreak = 0, streakMultNow = 1;
  try {
    const twToday = todayTW();
    checkinStreak = S.streakDays([...healCheckinLog(userObj), twToday]);
    streakMultNow = S.streakMult(checkinStreak);
    checkinAward *= streakMultNow;
  } catch { /* tolerate */ }
  return json(c, 200, { ok: true, kind: a.kind, user: cleanUser(userObj.token, userObj), event, checkinAward, checkinStreak, streakMult: streakMultNow });
}

// ========== Usage / ledger / reqdetail / metrics / pricing ==========
async function handleUsage(c: any, env: WebEnv, a: AuthClaims, url: URL, body: any) {
  const days = url.searchParams.get('days') || body.days;
  const all = await S.getUsageDays(env, days);
  const qToken = url.searchParams.get('token') || body.token;
  const scope = url.searchParams.get('scope') || body.scope;
  const cnt = (mm: any) => { const o: Record<string, number> = {}; for (const [m, v] of Object.entries<any>(mm || {})) o[m] = typeof v === 'number' ? v : (v && v.r) || 0; return o; };
  const wantAgg = scope ? scope === 'site' : (a.kind === 'admin' && !qToken);
  const scopeTok = wantAgg ? null : (qToken || (a.user && a.user.token) || null);
  const ms: Record<string, { tokens: number; reqs: number; rpm: number; tps: number; tn: number; r: any }> = {};
  for (const d of all || []) {
    if (!d.data) continue;
    const ents: any[] = wantAgg ? Object.values(d.data) : (scopeTok && d.data[scopeTok] ? [d.data[scopeTok]] : []);
    for (const ent of ents) for (const [m, v] of Object.entries<any>(ent.models || {})) {
      const o = ms[m] || (ms[m] = { tokens: 0, reqs: 0, rpm: 0, tps: 0, tn: 0, r: undefined });
      if (typeof v === 'number') o.reqs += v; else { o.reqs += (v && v.r) || 0; o.tokens += (v && v.tk) || 0; }
    }
  }
  const chansRaw = await S.getChannels(env);
  const mstat = Object.entries(ms).map(([model, o]) => ({
    model, tokens: o.tokens, reqs: o.reqs, rpm: 0, tps: 0,
    serving: channelsServing(model, chansRaw).map(x => ({ id: x.id, name: x.name, viaCustomUrl: x.viaCustomUrl })),
  })).sort((x, y) => y.tokens - x.tokens || y.reqs - x.reqs);
  if (a.kind === 'admin' && qToken) {
    const mine = (all || []).map(d => { const e = d.data[qToken]; return { day: d.day, ...(e ? { ...e, models: cnt(e.models) } : { tokens: 0, reqs: 0, models: {} }) }; });
    return json(c, 200, { ok: true, usage: mine, mstat });
  }
  if (wantAgg) {
    const agg = (all || []).map(d => {
      let tokens = 0, reqs = 0, points = 0;
      const users = Object.keys(d.data || {});
      const models: Record<string, number> = {};
      for (const tk of users) {
        const e: any = d.data[tk] || {};
        tokens += e.tokens || 0; reqs += e.reqs || 0; points += Number(e.points) || 0;
        for (const [m, v] of Object.entries<any>(e.models || {})) models[m] = (models[m] || 0) + (typeof v === 'number' ? v : (v && v.r) || 0);
      }
      return { day: d.day, tokens, reqs, points, users: users.length, models };
    });
    return json(c, 200, { ok: true, usage: agg, mstat });
  }
  if (!a.user) return json(c, 200, { ok: true, usage: [], mstat: [] });
  const mine = (all || []).map(d => { const e = d.data[a.user.token]; return { day: d.day, ...(e ? { ...e, models: cnt(e.models) } : { tokens: 0, reqs: 0, models: {} }) }; });
  return json(c, 200, { ok: true, usage: mine, mstat });
}

async function handleLedger(c: any, env: WebEnv, a: AuthClaims) {
  if (!a.user) return json(c, 200, { ok: true, entries: [], unlimited: false });
  const entries = await S.ledgerGet(env, a.user.token, 200);
  return json(c, 200, { ok: true, entries, unlimited: (a.user.credits === -1), credits: a.user.credits });
}
async function handleReqDetail(c: any, env: WebEnv, a: AuthClaims, url: URL) {
  const scope = url.searchParams.get('scope');
  if (scope === 'site') {
    if (!requireAdmin(a)) return json(c, 403, { ok: false, error: { message: '只有管理員能看全站' } });
    const logs = await S.getLogs(env);
    return json(c, 200, { ok: true, rows: logs.map((e: any) => ({ t: e.t, model: e.model, tokens: e.tokens, cost: e.cost, user: e.user || '', key: e.key || '' })) });
  }
  const qTok = url.searchParams.get('token');
  const tok = (qTok && a.kind === 'admin') ? qTok : (a.user ? a.user.token : null);
  if (!tok) return json(c, 200, { ok: true, rows: [] });
  return json(c, 200, { ok: true, rows: await S.getUserReqs(env, tok) });
}

async function handleMetrics(c: any, env: WebEnv, a: AuthClaims, url: URL) {
  const scope = url.searchParams.get('scope');
  const qTok = url.searchParams.get('token');
  // 資料源：gr:logs（全站，最多 100 筆）或 gr:ureq（個人，最多 200 筆）
  let logs: any[] = [];
  // 全站彙總給任何已登入者（Vercel 原行為；純聚合數字，無 PII）；個人鑽取需 admin
  if (scope === 'site' || (a.kind === 'admin' && scope !== 'me' && !qTok)) {
    logs = await S.getLogs(env);
  } else {
    const tok = (qTok && a.kind === 'admin') ? qTok : (a.user ? a.user.token : null);
    if (tok) logs = await S.getUserReqs(env, tok);
  }
  const now = Date.now();
  const since = now - 24 * 3600 * 1000;
  const rated = logs.filter(e => e && (e.ok === true || e.ok === false));
  const rateOf = (list: any[]): [number | null, number] => {
    const r2 = list.filter(e => e && (e.ok === true || e.ok === false));
    if (!r2.length) return [null, 0];
    const ok = r2.filter(e => e.ok === true).length;
    return [Math.round((ok / r2.length) * 1000) / 10, r2.length];
  };
  const byModel: Record<string, any[]> = {};
  for (const e of logs) { const m = String(e.model || '?'); (byModel[m] = byModel[m] || []).push(e); }
  const chansRaw = await S.getChannels(env);
  const models = Object.entries(byModel).map(([model, list]) => {
    const r24 = list.filter(e => e.t >= since);
    const r = rateOf(r24);
    return { model, serving: channelsServing(model, chansRaw).map(x => ({ id: x.id, name: x.name, viaCustomUrl: x.viaCustomUrl })),
      n: r24.length, nRated: r[1], ok: r24.filter(e => e.ok === true).length, fail: r24.filter(e => e.ok === false).length,
      rate: r[0], rateN: r[1], tps: null, ttft: null, prep: null, tries: null, e2e: null, ms: null };
  }).sort((x, y) => (y.nRated - x.nRated) || (y.n - x.n));
  const bucketMs = 3600 * 1000;
  const start = Math.floor(since / bucketMs) * bucketMs;
  const buckets: any[] = [];
  for (let t = start; t <= now; t += bucketMs) {
    const list = logs.filter(e => e.t >= t && e.t < t + bucketMs);
    const r = rateOf(list);
    buckets.push({ t, n: list.length, nRated: r[1], rate: r[0], rateN: r[1], ttft: null, prep: null, e2e: null, tps: null });
  }
  const r24all = logs.filter(e => e.t >= since);
  const totalRate = rateOf(r24all);
  return json(c, 200, { ok: true, since, now,
    total: { n: logs.length, nRated: rated.length, ok: rated.filter(e => e.ok === true).length, fail: rated.filter(e => e.ok === false).length,
      rate: totalRate[0], rateN: totalRate[1], ttft: null, prep: null, ms: null },
    coverage: { records: logs.length, withTtft: 0, withOk: rated.length, oldestRated: rated.length ? Math.min(...rated.map(e => e.t)) : null,
      note: rated.length ? '有評分樣本' : '尚未收集到帶 ok 的紀錄' },
    models, buckets,
    series: { tps: { min: 5, maxHours: 2, label: '每小時平均輸出速度', points: [] }, e2e: { min: 3, maxHours: 6, label: '端到端延遲', points: [] }, rate: { min: 8, maxHours: 6, label: '成功率', points: [] } } });
}

async function handlePricing(c: any, env: WebEnv) {
  const pricing = await S.getPricing(env);
  return json(c, 200, { ok: true, pricing, prices: S.MODEL_PRICES, specs: S.MODEL_SPECS, defaults: S.DEFAULT_PRICING, pointsPerUsd: S.POINTS_PER_USD });
}

async function handleModelDetail(c: any, env: WebEnv, a: AuthClaims, url: URL) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!id) return json(c, 400, { ok: false, error: { message: '缺少 id' } });
  const pricing = await S.getPricing(env).catch(() => ({} as Record<string, number>));
  const s0 = (S.MODEL_SPECS as any)[id] || null;
  const p0 = (S.MODEL_PRICES as any)[id] || null;
  const mult = Number((pricing as any)[id]);
  const hasMult = Number.isFinite(mult) && mult > 0;
  const chans = await S.getChannels(env);
  const serving = channelsServing(id, chans);
  const vendor = serving.some(x => x.viaCustomUrl) ? '自訂端點' : 'groq';
  const missing: string[] = [];
  if (!s0 && !p0 && !hasMult) missing.push('規格與價格皆無記錄');
  missing.push('尚無帶 ok 欄位的紀錄');
  missing.push('無 TTFT（非串流請求分不出首 token）');
  return json(c, 200, { ok: true, model: id, name: String(id).split('/').pop(), vendor,
    desc: (s0 && s0.note) || (p0 && p0.note) || null, serving,
    pricing: { ref: p0 ? { input: p0.input, output: p0.output } : null, mult: hasMult ? mult : null,
      real: (p0 && hasMult) ? { input: p0.input * mult, output: p0.output * mult } : null,
      billing: '按量計費', pointsPerUsd: S.POINTS_PER_USD },
    spec: s0 ? { ctx: s0.ctx ?? null, maxOut: s0.maxOut ?? null, file: s0.file && s0.file !== '-' ? s0.file : null,
      rpm: s0.rpm ?? null, tpm: s0.tpm ?? null, rpd: s0.rpd ?? null, tpd: s0.tpd ?? null, limits: s0.limits || null } : null,
    metrics: { window: '24h', n: 0, nRated: 0, rate: null, rateN: 0, tps: null, ttft: null, prep: null, tries: null, e2e: null },
    availability: { available: true, status: 'ok', reason: null, resetAt: null, frozenKeys: 0, checkedAt: Date.now() },
    history: [], missing, generatedAt: Date.now() });
}



// ========== Notices / notifications ==========
async function handleNotifGet(c: any, env: WebEnv, a: AuthClaims, url: URL) {
  const ntok = (a && a.user && a.user.token) || url.searchParams.get('token') || null;
  if (!ntok) return json(c, 200, { ok: true, notices: [], notifs: [], unseen: 0, seen: 0 });
  const users = (await S.getUsers(env)) || {};
  const seen = Number((users as any)[ntok]?.notifSeen) || 0;
  const nn = await listNotices(env, seen);
  const pp = await listNotifs(env, ntok, seen);
  return json(c, 200, { ok: true, notices: nn.notices.slice(0, 10), notifs: pp.notifs.slice(0, 20),
    unseen: nn.unseen + pp.unseen, seen, latestNoticeTs: nn.latestTs, latestNotifTs: pp.latestTs });
}
async function handleNotifPost(c: any, env: WebEnv, a: AuthClaims, url: URL, body: any) {
  const op = String((body && body.op) || 'read');
  if (op !== 'read') return json(c, 400, { ok: false, error: { message: '未知 op: ' + op } });
  const ntok = (a && a.user && a.user.token) || url.searchParams.get('token') || (body && body.token) || null;
  if (!ntok) {
    // ADMIN_TOKEN / legacy 身分沒有使用者可標記 → 回空的成功（前端據此渲染空鈴鐺），不是錯誤
    return json(c, 200, { ok: true, notices: [], notifs: [], unseen: 0, seen: 0 });
  }
  const r = await markSeen(env, ntok, Number(body && body.ts) || Date.now());
  if (!r.ok) return json(c, 400, { ok: false, error: { message: '找不到使用者' } });
  const n2 = await listNotices(env, (r as any).notifSeen);
  const p2 = await listNotifs(env, ntok, (r as any).notifSeen);
  return json(c, 200, { ok: true, notices: [], notifs: p2.notifs.slice(0, 20), unseen: n2.unseen + p2.unseen, seen: (r as any).notifSeen });
}

// ========== Checkin ==========
async function handleCheckin(c: any, env: WebEnv, a: AuthClaims) {
  if (a.kind === 'legacy') return json(c, 400, { ok: false, error: { message: '共用入口不支援簽到，請用帳號登入' } });
  if (a.kind === 'admin' && !a.user) return json(c, 400, { ok: false, error: { message: 'ADMIN_TOKEN 不用簽到' } });
  const today = todayTW();
  const users = (await S.getUsers(env)) || {};
  const u = (users as any)[a.user.token];
  if (!u || u.disabled) return json(c, 403, { ok: false, error: { message: '帳號已停用' } });
  await ensureMonthlyQuota(env, users, a.user.token);
  if (u.lastCheckin === today) {
    return json(c, 200, { ok: true, checked: false, credits: u.credits, message: '今天已簽到過，明天再來' });
  }
  u.lastCheckin = today;
  u.checkinLog = [...healCheckinLog(u), today].slice(-90);
  const streak = S.streakDays(u.checkinLog);
  let fEvent = 1, fPlan = 1;
  try { const ev = S.activeEvent(await S.getEvent(env)); if (ev) fEvent = S.normalizeEventMult(ev).rewardMult || 1; } catch { /* tolerate */ }
  try { const plans = await S.getPlans(env); fPlan = Number((plans[u.plan || 'free'] || {}).rewardMult) || 1; } catch { /* tolerate */ }
  const fStreak = S.streakMult(streak);
  const mult = fEvent * fPlan * fStreak;
  const rawAward = Number((c.env as any).CHECKIN_CREDITS);
  const award = ((Number.isFinite(rawAward) && rawAward > 0) ? rawAward : 1) * mult;
  if (u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) + award) * 1e6) / 1e6;
  const detailBits: string[] = [];
  if (fPlan > 1) detailBits.push('方案×' + fPlan);
  if (fEvent > 1) detailBits.push('活動×' + fEvent);
  if (fStreak > 1) detailBits.push('連簽' + streak + '天×' + fStreak);
  await S.ledgerToUser(env, a.user.token, { kind: 'checkin', dir: 'in', amount: award, label: '每日簽到', detail: detailBits.join(' · '), balanceAfter: u.credits });
  await S.setUsers(env, users);
  const bits = [`連續${streak}天`];
  if (fEvent > 1) bits.push(`活動×${fEvent}`);
  if (fPlan > 1) bits.push(`方案×${fPlan}`);
  if (fStreak > 1) bits.push(`連簽×${fStreak}`);
  return json(c, 200, { ok: true, checked: true, award, credits: u.credits, mult, streak, message: `簽到成功 +${award} 點（${bits.join(' · ')}）` });
}

// ========== Invites.redeem ==========
async function handleInvitesRedeem(c: any, env: WebEnv, a: AuthClaims, body: any) {
  if (a.kind === 'legacy' || (a.kind === 'admin' && !a.user)) return json(c, 400, { ok: false, error: { message: '此身分不需兌換' } });
  const code = String(body.code || '').trim().toUpperCase();
  if (!code) return json(c, 400, { ok: false, error: { message: '請輸入邀請碼' } });
  const users = (await S.getUsers(env)) || {};
  const u = (users as any)[a.user.token];
  if (!u || u.disabled) return json(c, 403, { ok: false, error: { message: '帳號已停用' } });

  // ① 個人推薦碼（U-XXXX-XXXX）：雙向獎勵
  const refEntry = Object.entries<any>(users).find(([tk, x]) => x.myCode === code && tk !== a.user.token);
  if (refEntry) {
    const [refTok, refUser] = refEntry as [string, any];
    u.redeemedCodes = Array.isArray(u.redeemedCodes) ? u.redeemedCodes : [];
    if (u.redeemedCodes.includes(code)) return json(c, 400, { ok: false, error: { message: '這張推薦碼你兌過了（同一張不可重複，但可以收別張）' } });
    let gain = Math.max(1, Number((c.env as any).REFERRAL_CREDITS) || 100);
    try { const ev = S.activeEvent(await S.getEvent(env)); if (ev) gain *= S.normalizeEventMult(ev).rewardMult || 1; } catch { /* tolerate */ }
    if (u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) + gain) * 1e6) / 1e6;
    await S.ledgerToUser(env, a.user.token, { kind: 'invite', dir: 'in', amount: gain, label: '兌換邀請碼', detail: refUser.name || refTok, balanceAfter: u.credits });
    if (refUser.credits !== -1) refUser.credits = Math.round(((Number(refUser.credits) || 0) + gain) * 1e6) / 1e6;
    await S.ledgerToUser(env, refTok, { kind: 'referral', dir: 'in', amount: gain, label: '推薦獎勵（' + (u.name || '使用者') + ' 兌換）', balanceAfter: refUser.credits });
    u.redeemedCodes.push(code);
    u.referredBy = refUser.name || '好友';
    refUser.refCount = (Number(refUser.refCount) || 0) + 1;
    await S.setUsers(env, users);
    return json(c, 200, { ok: true, added: gain, credits: u.credits, message: `推薦成功：你 +${gain} 點，「${refUser.name}」也 +${gain} 點（你已收 ${u.redeemedCodes.length} 張碼）` });
  }

  // ② 管理員建立的邀請碼
  const inv = await S.getInvites(env);
  const v = inv[code];
  if (!v || v.disabled) return json(c, 404, { ok: false, error: { message: '邀請碼無效' } });
  if ((v.used || 0) >= v.maxUses) return json(c, 400, { ok: false, error: { message: '邀請碼已用完' } });
  v.used = (v.used || 0) + 1;
  if (u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) + v.credits) * 1e6) / 1e6;
  await S.setInvites(env, inv);
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, added: v.credits, credits: u.credits, message: `兌換成功 +${v.credits} 點` });
}

// ========== Plans ==========
async function handlePlanInfo(c: any, env: WebEnv, a: AuthClaims, body: any) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  const users = (await S.getUsers(env)) || {};
  let who = a.user.token;
  if (body.user && body.user !== a.user.token) {
    if (!requireAdmin(a)) return json(c, 403, { ok: false, error: { message: '只有管理員能查看其他用戶' } });
    who = String(body.user);
  }
  const u = (users as any)[who];
  if (!u) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
  const plans = await S.getPlans(env);
  try { if (S.maybeRenew(u, plans, who)) await S.setUsers(env, users); } catch { /* tolerate */ }
  if (u.subCancel && u.plan && u.plan !== 'free' && u.subUntil && Date.now() > Date.parse(u.subUntil)) {
    u.plan = 'free'; u.monthlyQuota = 0; await S.setUsers(env, users);
  }
  const ev = S.activeEvent(await S.getEvent(env));
  const pid = S.activePlanOf(u, plans);
  const caps = S.planCapsFor(plans, pid, ev);
  const used5 = S.hourlySpend(u, 5), usedWk = S.hourlySpend(u, 168);
  let monthSpend = 0;
  try {
    const all = await S.getUsageDays(env, 31);
    const now = new Date();
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    for (const d of all || []) if ((d.day || '').startsWith(ym)) {
      const e = d.data && d.data[who];
      if (e) monthSpend += Number(e.points) || 0;
    }
  } catch { /* tolerate */ }
  const fee = caps.fee;
  return json(c, 200, { ok: true, plan: pid, label: caps.label, who, whoName: u.name || '', viewingOther: who !== a.user.token,
    active: pid !== 'free', subUntil: u.subUntil || '', autoRenew: !u.subCancel, subCancel: !!u.subCancel,
    pendingPlan: u.pendingPlan || '', credits: u.credits,
    caps, ev: ev ? { mult: ev.mult, label: ev.label, until: ev.until } : null,
    used5, usedWk, monthSpend, fee,
    roi: fee > 0 ? { fee, spend: monthSpend, paid: monthSpend >= fee } : null,
    plans: Object.entries(plans).map(([id, p]: [string, any]) => ({ id, label: p.label || id, fee: Number(p.fee) || 0,
      day: Number(p.day) || 0, h5: Number(p.h5) || 0, wk: Number(p.wk) || 0, monthlyQuota: Number(p.monthlyQuota) || 0,
      disc: (Number(p.disc) > 0 && Number(p.disc) <= 1) ? Number(p.disc) : 1, rewardMult: Number(p.rewardMult) || 1 })) });
}

async function handlePlanSubscribe(c: any, env: WebEnv, a: AuthClaims, body: any) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  const users = (await S.getUsers(env)) || {};
  const u = (users as any)[a.user.token];
  if (!u || u.disabled) return json(c, 403, { ok: false, error: { message: '帳號已停用' } });
  const plans = await S.getPlans(env);
  const want = String(body.plan || '').toLowerCase();
  const p = plans[want];
  if (!p) return json(c, 400, { ok: false, error: { message: '方案不存在' } });
  const wantFee = Number(p.fee) || 0;
  const curFee = Number((plans[u.plan] || {}).fee) || 0;
  const chg = S.planChange(u.plan, want, curFee, wantFee, u.subUntil, Date.now());
  const charge = chg.charge;
  if (u.credits !== -1 && (Number(u.credits) || 0) < charge) {
    return json(c, 402, { ok: false, error: {
      message: `點數不足（${chg.mode === 'upgrade' ? '升級差額' : '方案費'} ${charge} 點），目前餘額 ${(Number(u.credits) || 0).toFixed(4)}`,
      code: 'insufficient_credits', need: charge, have: Number(u.credits) || 0 } });
  }
  if (charge > 0 && u.credits !== -1) {
    u.credits = Math.round(((Number(u.credits) || 0) - charge) * 1e6) / 1e6;
    await S.ledgerToUser(env, a.user.token, { kind: chg.mode === 'upgrade' ? 'upgrade' : 'subscribe', dir: 'out', amount: charge,
      label: (chg.mode === 'upgrade' ? '升級 ' : '訂閱 ') + (p.label || want) + '（30 天）', detail: chg.note, balanceAfter: u.credits });
  }
  if (chg.mode === 'downgrade') {
    u.pendingPlan = want;
    u.subCancel = false;
    await S.setUsers(env, users);
    return json(c, 200, { ok: true, plan: u.plan, pendingPlan: want, fee: 0, charge: 0, credits: u.credits, subUntil: u.subUntil,
      mode: 'downgrade',
      message: `已排程降級：目前期間（至 ${String(u.subUntil).slice(0, 10)}）保留 ${(plans[u.plan] || {}).label || u.plan} 權益，到期後自動切換為 ${p.label || want}，本次不收費` });
  }
  u.plan = want;
  u.monthlyQuota = Number(p.monthlyQuota) || 0;
  u.subUntil = chg.subUntil;
  u.subCancel = false;
  u.pendingPlan = '';
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, plan: want, fee: wantFee, charge, credits: u.credits, subUntil: u.subUntil, mode: chg.mode,
    message: want === 'free' ? '已回到 Free 方案' : `已訂閱 ${p.label || want} · ${chg.note}（扣 ${charge} 點）· 到期自動續約，可隨時取消` });
}

async function handlePlanCancelResume(c: any, env: WebEnv, a: AuthClaims, action: string) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  const users = (await S.getUsers(env)) || {};
  const u = (users as any)[a.user.token];
  if (!u || u.disabled) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
  if (!u.plan || u.plan === 'free') return json(c, 200, { ok: true, note: '目前是 Free，無續約可取消' });
  u.subCancel = action === 'plan.cancel';
  await S.setUsers(env, users);
  const until = String(u.subUntil || '').slice(0, 10);
  return json(c, 200, { ok: true, subCancel: u.subCancel, subUntil: u.subUntil || '',
    message: u.subCancel ? `已取消續約：權益保留到 ${until || '到期日'}，之後自動轉 Free` : `已恢復自動續約：${until || '到期日'} 到期自動扣月費續 30 天` });
}

// ========== Chats (Playground sessions) ==========
async function handleChatsList(c: any, env: WebEnv, a: AuthClaims) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  const all = await S.getChats(env, a.user.token);
  return json(c, 200, { ok: true, chats: all.map(cl => ({ id: cl.id, title: cl.title, model: cl.model || '', createdAt: cl.createdAt || '', updatedAt: cl.updatedAt || '', msgCount: (cl.messages || []).length, ...S.sessionSpend(cl) })) });
}
async function handleChatsGet(c: any, env: WebEnv, a: AuthClaims, body: any) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  const url = new URL(c.req.url);
  const id = String((body && body.id) || url.searchParams.get('id') || '');
  const all = await S.getChats(env, a.user.token);
  const cl = all.find(x => x.id === id);
  if (!cl) return json(c, 404, { ok: false, error: { message: '找不到對話' } });
  return json(c, 200, { ok: true, chat: cl, spend: S.sessionSpend(cl) });
}
async function handleChatsSave(c: any, env: WebEnv, a: AuthClaims, body: any) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  const users = (await S.getUsers(env)) || {};
  const uu = (users as any)[a.user.token];
  if (!uu || uu.disabled) return json(c, 403, { ok: false, error: { message: '帳號已停用' } });
  const num = (v: any) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
  const billing = (m: any) => {
    const b = m && m.b;
    if (!b || typeof b !== 'object') return undefined;
    const o: any = { v: num(b.v), c: num(b.c), p: b.p ? 1 : 0, ti: num(b.ti), to: num(b.to) };
    if (typeof b.m === 'string' && b.m) o.m = String(b.m).slice(0, 48);
    return (o.v === null && o.c === null) ? undefined : o;
  };
  let msgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m: any) => { const o: any = { role: m.role, content: String(m.content).slice(0, 20000) }; const b = billing(m); if (b) o.b = b; return o; })
    .slice(-200);
  if (!msgs.length) return json(c, 400, { ok: false, error: { message: '沒有訊息' } });
  let all = await S.getChats(env, a.user.token);
  const now = new Date().toISOString();
  let id = String(body.id || '').trim();
  let cl: any = id ? all.find(x => x.id === id) : null;
  if (!cl) {
    id = 'c_' + [...crypto.getRandomValues(new Uint8Array(5))].map(b => b.toString(16).padStart(2, '0')).join('');
    let title = String(body.title || '').trim().slice(0, 60);
    if (!title) { const fu = msgs.find((m: any) => m.role === 'user'); title = fu ? fu.content.slice(0, 40) : '新對話'; }
    cl = { id, title, model: String(body.model || ''), createdAt: now, updatedAt: now, messages: msgs };
    all.unshift(cl);
  } else {
    cl.updatedAt = now;
    if (body.title) cl.title = String(body.title).slice(0, 60);
    if (body.model) cl.model = String(body.model);
    cl.messages = msgs;
  }
  all.sort((x, y) => String(y.createdAt || y.updatedAt).localeCompare(String(x.createdAt || x.updatedAt)));
  all = all.slice(0, 30);
  await S.setChats(env, a.user.token, all);
  return json(c, 200, { ok: true, id: cl.id, title: cl.title, spend: S.sessionSpend(cl) });
}
async function handleChatsDelete(c: any, env: WebEnv, a: AuthClaims, body: any) {
  if (!a.user) return json(c, 400, { ok: false, error: { message: '此身分需帳號' } });
  let all = await S.getChats(env, a.user.token);
  all = all.filter(x => x.id !== String(body.id || ''));
  await S.setChats(env, a.user.token, all);
  return json(c, 200, { ok: true });
}

// ========== API keys（一帳號多把） ==========
async function needUser(c: any, env: WebEnv, a: AuthClaims) {
  if (!a.user) return { err: json(c, 400, { ok: false, error: { message: '此身分不用 API 金鑰' } }) };
  const users = (await S.getUsers(env)) || {};
  const u = (users as any)[a.user.token];
  if (!u || u.disabled) return { err: json(c, 403, { ok: false, error: { message: '帳號已停用' } }) };
  return { users, u };
}
async function handleAkCreate(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  const name = String(body.name || '').trim().slice(0, 24);
  if (!name) return json(c, 400, { ok: false, error: { message: '金鑰名稱不可為空' } });
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  if (u.keys.length >= 20) return json(c, 400, { ok: false, error: { message: '最多 20 把，先刪一把再說' } });
  const ent = newApiKey(name);
  u.keys.push(ent);
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, key: ent });
}
async function handleAkToggle(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  const idx = u.keys.findIndex((k: any) => k.id === body.id);
  if (idx < 0) return json(c, 404, { ok: false, error: { message: '找不到這把金鑰' } });
  u.keys[idx].disabled = body.disabled !== false;
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, disabled: u.keys[idx].disabled });
}
async function handleAkCap(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  const idx = u.keys.findIndex((k: any) => k.id === body.id);
  if (idx < 0) return json(c, 404, { ok: false, error: { message: '找不到這把金鑰' } });
  const raw = body.cap;
  if (raw === null || raw === undefined || raw === '') {
    u.keys[idx].cap = 0;
  } else {
    const cap = Number(raw);
    if (!Number.isFinite(cap) || cap < 0) return json(c, 400, { ok: false, error: { message: '上限需為 >= 0 的數字（0 = 不限）' } });
    u.keys[idx].cap = Math.round(cap * 1e6) / 1e6;
  }
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, id: u.keys[idx].id, cap: u.keys[idx].cap, spent: Number(u.keys[idx].spent) || 0 });
}
async function handleAkResetSpent(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  const idx = u.keys.findIndex((k: any) => k.id === body.id);
  if (idx < 0) return json(c, 404, { ok: false, error: { message: '找不到這把金鑰' } });
  u.keys[idx].spent = 0;
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, id: u.keys[idx].id, spent: 0 });
}
async function handleAkOverage(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  const idx = u.keys.findIndex((k: any) => k.id === body.id);
  if (idx < 0) return json(c, 404, { ok: false, error: { message: '找不到這把金鑰' } });
  const on = body.overage !== false;
  u.keys[idx].overage = on;
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, id: u.keys[idx].id, overage: on });
}
async function handleAkRag(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  const idx = u.keys.findIndex((k: any) => k.id === body.id);
  if (idx < 0) return json(c, 404, { ok: false, error: { message: '找不到這把金鑰' } });
  const v = body.rag === 'on' || body.rag === 'off' ? body.rag : 'auto';
  u.keys[idx].rag = v;
  await S.setUsers(env, users);
  return json(c, 200, { ok: true, id: u.keys[idx].id, rag: v });
}
async function handleAkDelete(c: any, env: WebEnv, a: AuthClaims, body: any) {
  const { err, users, u } = await needUser(c, env, a) as any;
  if (err) return err;
  u.keys = Array.isArray(u.keys) ? u.keys : [];
  u.keys = u.keys.filter((k: any) => k.id !== body.id);
  await S.setUsers(env, users);
  return json(c, 200, { ok: true });
}


// ========== Routes: /api/admin (全部需 admin) ==========
export const adminApi = new Hono<{ Bindings: WebEnv }>();

adminApi.all('/', async (c) => {
  const env = c.env;
  const url = new URL(c.req.url);
  const method = c.req.method.toUpperCase();
  const body: any = method === 'POST' ? await c.req.json().catch(() => ({})) : {};
  const action = String((method === 'GET' ? url.searchParams.get('action') : body.action) || url.searchParams.get('action') || 'status').trim().toLowerCase();

  const a = await auth(env, c.req.raw);
  if (!requireAdmin(a)) {
    return json(c, 401, { ok: false, error: { message: '需要管理員權限（ADMIN_TOKEN 或 admin 帳號）' } });
  }
  try {
    // ---- 狀態 ----
    if (action === 'status') {
      const users = (await S.getUsers(env)) || {};
      const managed = await S.getManagedKeys(env);
      const list = Object.values(users) as any[];
      const envKeys = String(env.GROQ_KEYS || '').split(/[\s,;]+/).filter(Boolean);
      return json(c, 200, { ok: true, kv: true,
        envKeys: envKeys.length,
        managedKeys: managed.filter((k: any) => !k.disabled).length,
        users: list.length,
        creditsTotal: list.reduce((s, u) => s + (Number(u.credits) || 0), 0),
        hasAdminToken: Boolean(env.ADMIN_TOKEN) });
    }

    // ---- 建第一個 admin ----
    if (action === 'seed') {
      const users = (await S.getUsers(env)) || {};
      const hasAdmin = Object.values(users).some((u: any) => u.role === 'admin' && !u.disabled);
      if (hasAdmin && !body.force) {
        return json(c, 409, { ok: false, error: { message: '已存在 admin 帳號（要重建請帶 force:true）' } });
      }
      const token = randomToken('adm');
      (users as any)[token] = { name: String(body.name || 'admin'), role: 'admin', credits: -1, createdAt: new Date().toISOString(), disabled: false };
      await S.setUsers(env, users);
      return json(c, 200, { ok: true, name: (users as any)[token].name, role: 'admin', token, note: 'token 只顯示這一次，請妥善保存' });
    }

    // ---- keys 管理 ----
    if (action === 'keys') {
      const managed = await S.getManagedKeys(env);
      const envKeys = String(env.GROQ_KEYS || '').split(/[\s,;]+/).filter(Boolean);
      return json(c, 200, { ok: true,
        env: envKeys.map((k: string) => ({ id: 'env:' + k.slice(-6), prefix: S.mask(k), label: 'env', managed: false })),
        managed: managed.map((k: any) => ({ id: k.id, prefix: k.prefix || S.mask(k.key), label: k.label || '', disabled: !!k.disabled, addedAt: k.addedAt ? new Date(Number(k.addedAt) || k.addedAt).toISOString?.() || '' : '' })) });
    }
    if (action === 'keys.add') {
      const key = String(body.key || '').trim();
      if (!key || !key.startsWith('gsk_')) return json(c, 400, { ok: false, error: { message: 'key 格式不對（應為 gsk_ 開頭）' } });
      const managed = await S.getManagedKeys(env);
      if (managed.some((k: any) => k.key === key)) return json(c, 409, { ok: false, error: { message: '這把 key 已存在' } });
      managed.push({ id: (await S.keyIdOf(key)), prefix: S.mask(key), key, label: String(body.label || ''), addedAt: Date.now(), disabled: false, credits: 1000000, rpdUsed: 0, rpmUsed: 0, rpmWindowStart: 0, rpdWindowStart: 0 });
      await S.kvSet(env, 'gr:keys', managed);
      return json(c, 200, { ok: true, count: managed.length });
    }
    if (action === 'keys.remove') {
      const managed = (await S.getManagedKeys(env)).filter((k: any) => k.id !== body.id);
      await S.kvSet(env, 'gr:keys', managed);
      return json(c, 200, { ok: true, count: managed.length });
    }
    if (action === 'keys.toggle') {
      const managed = await S.getManagedKeys(env);
      const k = managed.find((x: any) => x.id === body.id);
      if (!k) return json(c, 404, { ok: false, error: { message: '找不到這把 key' } });
      k.disabled = body.disabled !== false;
      await S.kvSet(env, 'gr:keys', managed);
      return json(c, 200, { ok: true, disabled: k.disabled });
    }

    // ---- users ----
    if (action === 'users') {
      const users = (await S.getUsers(env)) || {};
      let plans: any = null, ev: any = null;
      try { plans = await S.getPlans(env); } catch { plans = null; }
      try { ev = S.activeEvent(await S.getEvent(env)); } catch { ev = null; }
      const list = Object.entries(users).map(([token, u]: [string, any]) => {
        const caps = plans ? S.planCapsFor(plans, S.activePlanOf(u, plans), ev) : null;
        return { token, name: u.name, role: u.role, credits: u.credits,
          usedTokens: u.usedTokens || 0,
          plan: u.plan || 'free', monthlyQuota: u.monthlyQuota || 0,
          subUntil: u.subUntil || '', subCancel: !!u.subCancel,
          disabled: !!u.disabled, createdAt: u.createdAt || '',
          used5: caps ? S.hourlySpend(u, 5) : null,
          usedWk: caps ? S.hourlySpend(u, 168) : null,
          cap5: caps ? caps.h5 : null, capWk: caps ? caps.wk : null,
          planLabel: caps ? caps.label : null,
          unlimited: u.credits === -1, usedTokensTotal: Number(u.usedTokens) || 0 };
      });
      return json(c, 200, { ok: true, users: list });
    }
    if (action === 'users.create') {
      const name = String(body.name || '').trim();
      if (!name) return json(c, 400, { ok: false, error: { message: 'name 不可為空' } });
      const role = body.role === 'admin' ? 'admin' : 'user';
      const credits = body.credits === undefined ? 10000 : Number(body.credits);
      if (!Number.isFinite(credits) || (credits < 0 && credits !== -1)) return json(c, 400, { ok: false, error: { message: 'credits 需為 >=0 的數字（-1 = 無限）' } });
      const users = (await S.getUsers(env)) || {};
      const token = randomToken(role === 'admin' ? 'adm' : 'usr');
      (users as any)[token] = { name, role, credits, createdAt: new Date().toISOString(), disabled: false, keys: [newApiKey('預設金鑰')] };
      await S.setUsers(env, users);
      return json(c, 200, { ok: true, name, role, credits, token, note: '帳號 id 只顯示這一次（登入用，不是 API 金鑰）；用戶登入後自己領金鑰' });
    }
    if (action === 'users.add-credits') {
      const users = (await S.getUsers(env)) || {};
      const u = (users as any)[body.token];
      if (!u) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
      const delta = Number(body.delta);
      if (!Number.isFinite(delta)) return json(c, 400, { ok: false, error: { message: 'delta 需為數字' } });
      if (u.credits === -1) return json(c, 200, { ok: true, credits: -1, note: '無限點數帳號' });
      u.credits = Math.max(0, Math.round(((Number(u.credits) || 0) + delta) * 1e6) / 1e6);
      await S.ledgerToUser(env, String(body.token || ''), { kind: 'admin_credit', dir: delta >= 0 ? 'in' : 'out', amount: Math.abs(delta),
        label: delta >= 0 ? '後台加點' : '後台扣點', detail: '管理 ' + (u.name || body.token), balanceAfter: u.credits });
      await S.setUsers(env, users);
      return json(c, 200, { ok: true, credits: u.credits });
    }
    if (action === 'users.set') {
      const users = (await S.getUsers(env)) || {};
      const u = (users as any)[body.token];
      if (!u) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
      const f = body.fields || {};
      if (f.name !== undefined) u.name = String(f.name);
      if (f.role === 'admin' || f.role === 'user') u.role = f.role;
      if (f.credits !== undefined) {
        const cr = Number(f.credits);
        if (!Number.isFinite(cr) || (cr < 0 && cr !== -1)) return json(c, 400, { ok: false, error: { message: 'credits 需為 >=0（-1 = 無限）' } });
        u.credits = cr;
      }
      if (f.disabled !== undefined) u.disabled = !!f.disabled;
      if (f.plan !== undefined) u.plan = String(f.plan || 'free');
      if (f.subUntil !== undefined) {
        const s = String(f.subUntil || '').trim();
        if (s && isNaN(Date.parse(s))) return json(c, 400, { ok: false, error: { message: 'subUntil 日期格式不對' } });
        u.subUntil = s;
      }
      if (f.subCancel !== undefined) u.subCancel = !!f.subCancel;
      if (f.monthlyQuota !== undefined) {
        const q = Number(f.monthlyQuota);
        if (!Number.isFinite(q) || q < 0) return json(c, 400, { ok: false, error: { message: 'monthlyQuota 需為 >=0（0=無月補）' } });
        u.monthlyQuota = q;
      }
      await S.setUsers(env, users);
      return json(c, 200, { ok: true, user: { name: u.name, role: u.role, credits: u.credits, disabled: !!u.disabled, plan: u.plan || 'free', monthlyQuota: u.monthlyQuota || 0 } });
    }
    if (action === 'users.reset-usage') {
      const scope = String(body.scope || 'all');
      if (!['all', 'plan', 'token'].includes(scope)) return json(c, 400, { ok: false, error: { message: 'scope 需為 all/plan/token' } });
      const token = String(body.token || '').trim();
      const plan = String(body.plan || '').trim();
      const bonus = Number(body.bonus) || 0;
      if (!Number.isFinite(bonus) || bonus < 0) return json(c, 400, { ok: false, error: { message: 'bonus 需為 >=0' } });
      if (scope === 'token' && !token) return json(c, 400, { ok: false, error: { message: 'scope=token 需要 token' } });
      if (scope === 'plan' && !plan) return json(c, 400, { ok: false, error: { message: 'scope=plan 需要 plan' } });
      let allUsers = (await S.getUsers(env)) || {};
      if (scope === 'token' && !(allUsers as any)[token]) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
      const users = allUsers;
      const effPlan = scope === 'plan' ? plan : '';
      const effToken = scope === 'token' ? token : '';
      let matched = 0;
      for (const [tk, u] of Object.entries<any>(users)) {
        if (effToken && tk !== effToken) continue;
        if (effPlan && String(u.plan || 'free') !== effPlan) continue;
        matched++;
      }
      const affected: string[] = [], detail: any[] = [];
      let freed = 0;
      for (const [tk, u] of Object.entries<any>(users)) {
        if (effToken && tk !== effToken) continue;
        if (effPlan && String(u.plan || 'free') !== effPlan) continue;
        const used5 = S.hourlySpend(u, 5), usedWk = S.hourlySpend(u, 168);
        const hadUsage = used5 > 0 || usedWk > 0;
        if (!hadUsage && !(bonus > 0)) { detail.push({ token: tk.slice(0, 12), used5, usedWk, hadUsage: false }); continue; }
        const was5 = used5, wasWk = usedWk;
        u.uh = {};
        freed += Math.max(was5, wasWk);
        if (bonus > 0 && Number.isFinite(Number(u.credits)) && u.credits !== -1) {
          u.credits = Math.round(((Number(u.credits) || 0) + Number(bonus)) * 1e6) / 1e6;
        }
        affected.push(tk);
        detail.push({ token: tk.slice(0, 12), used5: was5, usedWk: wasWk, hadUsage: true });
      }
      await S.setUsers(env, users);
      try {
        const scopeTxt = scope === 'all' ? '全站' : (scope === 'plan' ? `方案 ${effPlan}` : '指定帳號');
        for (const tk of affected) {
          const bonusTxt = bonus > 0 ? `，另贈 ${bonus} 點` : '';
          await pushNotif(env, tk, 'reset', '你的用量已被重置', `管理員對「${scopeTxt}」執行了用量重置：5 小時與每週額度都已歸零${bonusTxt}。`);
        }
      } catch { /* 通知失敗不擋重置本身 */ }
      await S.logRequest(env, { user: 'admin', key: `reset:${scope}`, model: `users.reset-usage(${scope}${effPlan ? ':' + effPlan : ''}${token ? ':' + token : ''})`, tokens: 0, cost: bonus * affected.length });
      return json(c, 200, { ok: true, count: affected.length, tokens: affected.slice(0, 50), affected, freed: Math.round(freed * 1e4) / 1e4,
        checked: detail.length, detail: detail.slice(0, 50), matched, scope, plan: plan || null, token: token || null, bonusPerUser: bonus });
    }
    if (action === 'users.delete') {
      const users = (await S.getUsers(env)) || {};
      const u = (users as any)[body.token];
      if (!u) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
      if (u.role === 'admin' && !u.disabled) {
        const admins = Object.values(users).filter((x: any) => x.role === 'admin' && !x.disabled);
        if (admins.length <= 1) return json(c, 400, { ok: false, error: { message: '不能刪除最後一個啟用中的 admin' } });
      }
      delete (users as any)[body.token];
      await S.setUsers(env, users);
      for (const prefix of ['gr:credits:', 'gr:ledger:', 'gr:chats:', 'gr:ureq:']) {
        try { await env.KV.delete(prefix + body.token); } catch { /* best effort */ }
      }
      return json(c, 200, { ok: true });
    }
    if (action === 'users.set-password') {
      const users = (await S.getUsers(env)) || {};
      const u = (users as any)[body.token];
      if (!u) return json(c, 404, { ok: false, error: { message: '找不到帳號' } });
      const pw = String(body.password || '');
      if (pw.length < 6) return json(c, 400, { ok: false, error: { message: '密碼最少 6 字' } });
      const salt = newSalt();
      u.salt = salt;
      u.passwordHash = await hashPassword(pw, salt);
      u.session = '';
      await S.setUsers(env, users);
      return json(c, 200, { ok: true });
    }

    // ---- 站務設定 ----
    if (action === 'config.get' || action === 'config.set') {
      const ALLOW = ['nvidiaKey'];
      if (action === 'config.set') {
        const k = String(body.key || '');
        if (!ALLOW.includes(k)) return json(c, 400, { ok: false, error: { message: '不允許的設定項' } });
        const v = String(body.value || '');
        if (!v || v.length < 8) return json(c, 400, { ok: false, error: { message: '值太短' } });
        const cfg = await S.getConfig(env);
        cfg[k] = v;
        await S.setConfig(env, cfg);
        return json(c, 200, { ok: true, key: k, saved: true });
      }
      const cfg = await S.getConfig(env);
      const out: Record<string, string> = {};
      for (const k of ALLOW) out[k] = cfg[k] ? `已設定(${String(cfg[k]).length}字,尾${String(cfg[k]).slice(-4)})` : '';
      return json(c, 200, { ok: true, config: out });
    }

    // ---- 邀請碼 ----
    if (action === 'invites') {
      const inv = await S.getInvites(env);
      const list = Object.entries(inv).map(([code, v]: [string, any]) => ({ code, credits: v.credits, maxUses: v.maxUses, used: v.used || 0, disabled: !!v.disabled, createdAt: v.createdAt || '' }));
      return json(c, 200, { ok: true, invites: list });
    }
    if (action === 'invites.create') {
      const credits = Number(body.credits);
      const maxUses = body.maxUses === undefined ? 1 : Number(body.maxUses);
      if (!Number.isFinite(credits) || credits <= 0) return json(c, 400, { ok: false, error: { message: 'credits 需為正數' } });
      if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 10000) return json(c, 400, { ok: false, error: { message: 'maxUses 需為 1~10000' } });
      const inv = await S.getInvites(env);
      let code = S.newInviteCode();
      while (inv[code]) code = S.newInviteCode();
      inv[code] = { credits, maxUses, used: 0, createdBy: (a.user && a.user.name) || 'ADMIN_TOKEN', createdAt: new Date().toISOString(), disabled: false };
      await S.setInvites(env, inv);
      return json(c, 200, { ok: true, code, credits, maxUses });
    }
    if (action === 'invites.toggle') {
      const inv = await S.getInvites(env);
      const v = inv[body.code];
      if (!v) return json(c, 404, { ok: false, error: { message: '找不到邀請碼' } });
      v.disabled = body.disabled !== false;
      await S.setInvites(env, inv);
      return json(c, 200, { ok: true, disabled: v.disabled });
    }
    if (action === 'invites.delete') {
      const inv = await S.getInvites(env);
      if (!inv[body.code]) return json(c, 404, { ok: false, error: { message: '找不到邀請碼' } });
      delete inv[body.code];
      await S.setInvites(env, inv);
      return json(c, 200, { ok: true });
    }

    // ---- 請求日誌 ----
    if (action === 'logs') {
      return json(c, 200, { ok: true, logs: await S.getLogs(env) });
    }

    // ---- 清除舊用量紀錄 ----
    if (action === 'usage.purge') {
      let removed = 0;
      for (let i = 0; i < 400; i++) {
        const d = new Date(Date.now() - i * 86400000);
        try { await env.KV.delete(`gr:usage:${S.dayKey(d)}`); removed++; } catch { /* skip */ }
      }
      try { await env.KV.delete('gr:logs'); } catch { /* skip */ }
      let zapped = 0;
      try {
        const users = (await S.getUsers(env)) || {};
        for (const u of Object.values<any>(users)) { if (u.usedTokens) { u.usedTokens = 0; zapped++; } }
        await S.setUsers(env, users);
      } catch { /* tolerate */ }
      return json(c, 200, { ok: true, removed, usersReset: zapped, note: '舊用量/請求日誌已清除、usedTokens 歸零' });
    }

    // ---- 渠道 ----
    if (action === 'channels') {
      const chs = await S.getChannels(env);
      const list = Object.entries(chs).map(([id, ch]: [string, any]) => ({ id, name: ch.name || id, keys: (ch.keys || []).length, weight: ch.weight || 1, models: ch.models || [], zdr: !!ch.zdr, disabled: !!ch.disabled, createdAt: ch.createdAt || '' }));
      return json(c, 200, { ok: true, channels: list });
    }
    if (action === 'channels.create') {
      const name = String(body.name || '').trim();
      if (!name) return json(c, 400, { ok: false, error: { message: '名稱不可為空' } });
      const chs = await S.getChannels(env);
      const id = S.newChannelId();
      chs[id] = { name, keys: [], weight: Math.max(1, Number(body.weight) || 1),
        models: Array.isArray(body.models) ? body.models.filter(Boolean) : [],
        ...(body.baseUrl ? { baseUrl: normalizeBaseUrl(body.baseUrl) } : {}),
        zdr: !!body.zdr, disabled: false, createdAt: new Date().toISOString() };
      await S.setChannels(env, chs);
      return json(c, 200, { ok: true, id });
    }
    if (action === 'channels.set') {
      const chs = await S.getChannels(env);
      const ch = chs[body.id];
      if (!ch) return json(c, 404, { ok: false, error: { message: '找不到渠道' } });
      const f = body.fields || {};
      if (f.name !== undefined && String(f.name).trim()) ch.name = String(f.name).trim();
      if (f.weight !== undefined) {
        const w = Number(f.weight);
        if (!Number.isFinite(w) || w < 1 || w > 100) return json(c, 400, { ok: false, error: { message: '權重需 1~100' } });
        ch.weight = w;
      }
      if (f.models !== undefined) ch.models = Array.isArray(f.models) ? f.models.filter(Boolean) : [];
      if (f.disabled !== undefined) ch.disabled = !!f.disabled;
      if (f.zdr !== undefined) ch.zdr = !!f.zdr;
      if (f.baseUrl !== undefined) {
        const u2 = normalizeBaseUrl(f.baseUrl);
        if (u2) ch.baseUrl = u2; else delete ch.baseUrl;
      }
      await S.setChannels(env, chs);
      return json(c, 200, { ok: true });
    }
    if (action === 'channels.delete') {
      const chs = await S.getChannels(env);
      if (!chs[body.id]) return json(c, 404, { ok: false, error: { message: '找不到渠道' } });
      delete chs[body.id];
      await S.setChannels(env, chs);
      return json(c, 200, { ok: true });
    }
    if (action === 'channels.set-keys') {
      const chs = await S.getChannels(env);
      const ch = chs[body.id];
      if (!ch) return json(c, 404, { ok: false, error: { message: '找不到渠道' } });
      const parts = String(body.keys || '').split(/[\s,;]+/).map((x: string) => x.trim()).filter(Boolean);
      if (!ch.baseUrl) {
        const bad = parts.filter((k: string) => !k.startsWith('gsk_'));
        if (bad.length) return json(c, 400, { ok: false, error: { message: `${bad.length} 把格式不對（Groq 渠道需 gsk_ 開頭）` } });
      }
      ch.keys = [...new Set(parts)];
      await S.setChannels(env, chs);
      return json(c, 200, { ok: true, count: ch.keys.length });
    }
    if (action === 'channels.test') {
      const chs = await S.getChannels(env);
      const ch = chs[body.id];
      if (!ch || !(ch.keys || []).length) return json(c, 400, { ok: false, error: { message: '渠道無憑證可測' } });
      const url = S.upstreamUrl(ch, 'models');
      try {
        const ac = new AbortController();
        const tm = setTimeout(() => ac.abort(), 8000);
        const r = await fetch(url, { signal: ac.signal, headers: { Authorization: `Bearer ${ch.keys[0]}`, 'User-Agent': 'zixi-router-admin' } });
        clearTimeout(tm);
        const j: any = r.ok ? await r.json().catch(() => null) : null;
        return json(c, 200, { ok: r.ok, status: r.status, url, models: j && Array.isArray(j.data) ? j.data.map((m: any) => m.id) : undefined, error: r.ok ? undefined : (j && j.error && j.error.message) || `HTTP ${r.status}` });
      } catch (e: any) {
        return json(c, 200, { ok: false, url, error: (e && e.name) === 'AbortError' ? '逾時（8 秒）' : String(e && e.message || e) });
      }
    }

    // ---- 活動（全站獎勵倍率） ----
    if (action === 'event') {
      const e = await S.getEvent(env);
      return json(c, 200, { ok: true, event: { ...e, ...S.normalizeEventMult(e) } });
    }
    if (action === 'event.reset') {
      return json(c, 200, { ok: true, event: await S.resetEvent(env) });
    }
    if (action === 'event.set') {
      const cur = await S.getEvent(env);
      const f = body.event || body.fields || {};
      const ev: any = { ...cur };
      if (f.enabled !== undefined) ev.enabled = !!f.enabled;
      if (f.label !== undefined) ev.label = String(f.label || '').slice(0, 60);
      const clampMult = (v: any) => { const n = Number(v); return Number.isFinite(n) && n >= 1 && n <= 100 ? n : null; };
      if (f.mult !== undefined) { const m = clampMult(f.mult); if (m === null) return json(c, 400, { ok: false, error: { message: '倍率需 1~100' } }); ev.mult = m; ev.rewardMult = m; ev.usageMult = m; }
      if (f.rewardMult !== undefined) { const m = clampMult(f.rewardMult); if (m === null) return json(c, 400, { ok: false, error: { message: '獎勵倍率需 1~100' } }); ev.rewardMult = m; }
      if (f.usageMult !== undefined) { const m = clampMult(f.usageMult); if (m === null) return json(c, 400, { ok: false, error: { message: '用量倍率需 1~100' } }); ev.usageMult = m; }
      if (f.until !== undefined) { const s = String(f.until || '').trim(); if (s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) return json(c, 400, { ok: false, error: { message: '結束日格式需 YYYY-MM-DD' } }); ev.until = s; }
      await S.setEvent(env, ev);
      return json(c, 200, { ok: true, event: ev, active: Boolean(S.activeEvent(ev)) });
    }

    // ---- 方案 ----
    if (action === 'plans') {
      return json(c, 200, { ok: true, plans: await S.getPlans(env), defaults: S.DEFAULT_PLANS });
    }
    if (action === 'plans.set') {
      const cur = await S.getPlans(env);
      const inPlans = body.plans || {};
      const num = (v: any, min: number, max: number, id: string, msg: string): number | null => {
        const x = Number(v);
        if (!Number.isFinite(x) || x < min || x > max) return null;
        return x;
      };
      for (const [id, p] of Object.entries<any>(inPlans)) {
        if (!cur[id]) continue;
        if (p.label !== undefined) cur[id].label = String(p.label).slice(0, 20);
        const fields: Array<[string, number, number]> = [['monthlyQuota', 0, 1e9], ['rewardMult', 1, 100], ['fee', 0, 1e9], ['h5', 0, 1e9], ['day', 0, 1e9], ['wk', 0, 1e9], ['disc', 0.01, 1]];
        for (const [fname, min, max] of fields) {
          if (p[fname] !== undefined) {
            const x = num(p[fname], min, max, id, fname);
            if (x === null) return json(c, 400, { ok: false, error: { message: `${id}.${fname} 需 ${min}~${max}` } });
            cur[id][fname] = x;
          }
        }
      }
      await S.setPlans(env, cur);
      return json(c, 200, { ok: true, plans: cur });
    }

    // ---- 自架伺服器效能 ----
    if (action === 'gwstats') {
      const chs = await S.getChannels(env);
      const target = Object.values(chs).find((ch: any) => !ch.disabled && ch.baseUrl) as any;
      if (!target) {
        return json(c, 200, { ok: true, available: false, note: '尚未設定自架渠道（帶 baseUrl 的渠道），沒有可監控的伺服器' });
      }
      const base = String(target.baseUrl).replace(/\/+$/, '');
      const url = `${base}/metrics`;
      const ac = new AbortController();
      const tm = setTimeout(() => ac.abort(), 8000);
      try {
        const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'groq-router-admin' } });
        clearTimeout(tm);
        const txt = await r.text();
        if (!r.ok) {
          return json(c, 200, { ok: false, available: true, name: target.name || 'channel', url, error: `HTTP ${r.status}`, sample: txt.slice(0, 200) });
        }
        let m: any = null;
        try { m = JSON.parse(txt); } catch { /* 非 JSON 就原樣回 */ }
        return json(c, 200, { ok: true, available: true, name: target.name || 'channel', url, ...(m || { raw: txt.slice(0, 400) }) });
      } catch (e: any) {
        clearTimeout(tm);
        return json(c, 200, { ok: false, available: true, name: target.name || 'channel', url, error: (e && e.name) === 'AbortError' ? '逾時（8 秒）' : String((e && e.message) || e) });
      }
    }

    // ---- KEY 壓力 ----
    if (action === 'keypress') {
      const s = await S.getKeyStat(env);
      const lim = S.groqLimits(env as any);
      const limit = lim.rpm;
      const labelBy: Record<string, string> = {};
      const envList = String(env.GROQ_KEYS || '').split(/[\s,;]+/).filter(Boolean);
      for (const k of envList) labelBy[S.mask(k)] = 'env';
      const managed = await S.getManagedKeys(env);
      for (const k of managed) labelBy[k.prefix || S.mask(k.key)] = k.label || '管理';
      const now = Date.now();
      const itpmCaps = await S.getItpmCaps(env);
      const list = Object.entries(s.keys || {}).map(([hash, e]: [string, any]) => {
        const rpm = (e.ts || []).filter((t: number) => now - t < 60000).length;
        return { hash, prefix: e.prefix || hash, source: labelBy[e.prefix] || '渠道', reqs: e.reqs || 0, tokens: e.tokens || 0, errs: e.errs || 0,
          itpm: itpmCaps[e.prefix] || null, rpm, pressure: Math.min(100, Math.round((rpm / limit) * 100)) };
      }).sort((x: any, y: any) => y.rpm - x.rpm || y.reqs - x.reqs);
      const pool = { env: envList.length, managed: managed.filter((k: any) => !k.disabled).length, total: envList.length + managed.filter((k: any) => !k.disabled).length };
      const knownOrgs = [...new Set(Object.values(itpmCaps).map((c: any) => c && c.org).filter(Boolean))] as string[];
      const orgsForCapacity = Math.max(1, knownOrgs.length || pool.total || 1);
      const src = lim.tier === 'env-override' ? 'env 覆寫' : '官方免費層文件＋實測';
      const capacity = Object.entries(S.MODEL_SPECS).map(([model, sp]: [string, any]) => {
        const audio = /^(whisper|canopylabs\/orpheus)/.test(model);
        const known = sp.rpm != null;
        const perOrg = { rpm: sp.rpm ?? lim.rpm, itpm: audio ? null : lim.itpm, tpm: sp.tpm ?? lim.tpm, rpd: sp.rpd ?? lim.rpd, tpd: sp.tpd ?? lim.tpd };
        const x = (v: any) => (v == null ? null : v * orgsForCapacity);
        return { model, ...perOrg, pool_rpm: x(perOrg.rpm), pool_itpm: x(perOrg.itpm), pool_tpm: x(perOrg.tpm), pool_rpd: x(perOrg.rpd), pool_tpd: x(perOrg.tpd),
          orgs: orgsForCapacity, scope: lim.scope, source: known ? src : '官方未公布（沿用主力值）', note: sp.note || '' };
      });
      return json(c, 200, { ok: true, day: s.day || '', limit, limits: lim, scope: lim.scope, pool, capacity, keys: list, itpmCaps,
        sttCapacity: null, orgCount: knownOrgs.length, orgs: knownOrgs });
    }

    // ---- 計費表 ----
    if (action === 'pricing') {
      const pricing = await S.getPricing(env);
      return json(c, 200, { ok: true, pricing, defaults: S.DEFAULT_PRICING, prices: S.MODEL_PRICES, specs: S.MODEL_SPECS, pointsPerUsd: S.POINTS_PER_USD });
    }
    if (action === 'pricing.set') {
      const p = body.pricing || {};
      const clean: Record<string, number> = {};
      for (const [m, mult] of Object.entries(p)) {
        const v = Number(mult);
        if (typeof m !== 'string' || !m || !Number.isFinite(v) || v <= 0 || v > 100) {
          return json(c, 400, { ok: false, error: { message: `倍率不合法: ${m}=${mult}（需 0~100）` } });
        }
        clean[m] = v;
      }
      const cur = await S.getPricing(env);
      await S.setPricing(env, { ...cur, ...clean });
      const after = await S.getPricing(env);
      try {
        const diff = diffPricing(cur, after);
        if (diff.changed.length || diff.added.length || diff.removed.length) {
          const isAdd = diff.changed.length === 0 && diff.added.length > 0;
          await pushNotice(env, isAdd ? 'model' : 'pricing', isAdd ? `新增模型計費：${diff.added.join('、')}` : '計費倍率調整', pricingBody(diff, S.POINTS_PER_USD), { diff });
        }
      } catch { /* 通知失敗不擋儲存 */ }
      return json(c, 200, { ok: true, pricing: after });
    }
    if (action === 'pricing.reset') {
      const cur = await S.getPricing(env);
      await S.setPricing(env, { ...S.DEFAULT_PRICING });
      const after = await S.getPricing(env);
      try {
        const diff = diffPricing(cur, after);
        if (diff.changed.length || diff.added.length) {
          await pushNotice(env, 'pricing', '計費倍率已恢復預設值', pricingBody(diff, S.POINTS_PER_USD), { diff });
        }
      } catch { /* 通知失敗不擋重設 */ }
      return json(c, 200, { ok: true, pricing: after });
    }

    return json(c, 400, { ok: false, error: { message: '未知 action: ' + action } });
  } catch (e: any) {
    return json(c, 500, { ok: false, error: { message: String((e && e.message) || e) } });
  }
});




