/**
 * donate-custody.ts — 斗內頁 custody 流程（R22）
 *
 * 匿名觀眾用 ZIXI 帳號（OAuth 授權碼流程）登入後，chitai-api 保管
 * 他的 oat（AES-256-GCM 加密存 D1），代打 zixi 的餘額查詢與
 * internal p2p-transfer 扣款。觀眾的瀏覽器全程不接觸 oat。
 *
 *   GET  /api/v1/zixi/donate/authorize?creator=&back=   開始 OAuth（302 到 zixi）
 *   GET  /api/v1/zixi/donate/callback?code&state        換 token、建 session、302 回斗內頁
 *   POST /api/v1/zixi-donations {action:"summary"}      餘額（帶 donor cookie）
 *   POST /api/v1/zixi-donations {action:"donate",…}     斗內（creator 由 session 綁定）
 *   POST /api/v1/zixi-donations {action:"logout"}       登出（刪列 + 清 cookie）
 *
 * ★ 安全約定（比照 zixi-identity.ts）
 *   - 服務權杖 / client secret / oat 只從環境變數與加密欄位進來，
 *     不寫日誌、不進錯誤訊息、不回前端。
 *   - state 與 session cookie 都有 HMAC 簽名與效期；cookie HttpOnly+Secure+SameSite=Lax
 *     （www 與 api 同屬 zixilive.dpdns.org 的 subdomain，頂級導覽與同站 fetch 都帶得上）。
 *   - 斗內的收款人由 session 綁定的 creator_user_id 決定，
 *     不收前端指定的收款人（防竄改轉給別人）。
 */

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

// ── 常數 ───────────────────────────────────────────────

const ZIXI_EARTH_DEFAULT = 'https://zixiearth.dpdns.org';
/** 必須與 zixi-earth oauth_clients.redirect_uris 註冊的值完全一致（R22 已加）。 */
export const DONATE_REDIRECT_URI = 'https://api.zixilive.dpdns.org/api/v1/zixi/donate/callback';
const WEB_ORIGIN = 'https://www.zixilive.dpdns.org';

const DONATE_STATE_COOKIE = 'zixi_donate_state';
const DONOR_COOKIE = 'zixi_donor';
const STATE_TTL_MS = 10 * 60 * 1000;
const ZIXI_TIMEOUT_MS = 8000;
const DONOR_COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 天（對齊 oat TTL）

const DONATE_BACK_RE = /^\/donate\/[A-Za-z0-9_.-]{1,60}$/;
const IDEMPOTENCY_PREFIX = 'cl-don:';

// ── 型別（最小宣告） ───────────────────────────────────

export interface DonateEnv {
  DB: D1Database;
  /** 限流計數用（R23）；沒綁時限流 fail-open，斗內照常。 */
  KV?: KVNamespace;
  ZIXI_EARTH_URL?: string;
  ZIXI_CLIENT_ID?: string;
  ZIXI_CLIENT_SECRET?: string;
  ZIXI_INTERNAL_SERVICE_TOKEN?: string;
  DONOR_SESSION_SECRET?: string;
}

interface DonorSessionRow {
  id: string;
  creator_user_id: number;
  zixi_sub: string;
  zixi_username: string;
  oat_enc: string;
  oat_expires_at: number;
  created_at: number;
  expires_at: number;
}

type FetchLike = typeof fetch;

// ── 金鑰推導、oat 加密、cookie/state 簽名 ─────────────

function zixiEarthBase(env: DonateEnv): string {
  return String(env.ZIXI_EARTH_URL || ZIXI_EARTH_DEFAULT).replace(/\/+$/, '');
}

/**
 * 從 DONOR_SESSION_SECRET 推導用途綁定的金鑰材料。
 *
 * 同一個 secret 直接同時當 AES key 與 HMAC key 是危險的
 * （一個用途洩漏等於全部洩漏），所以每個用途各自過一次
 * SHA-256(secret + ":" + label)——label 綁用途，參數分離。
 */
async function keyMaterial(secret: string, label: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${secret}:${label}`),
  );
  return new Uint8Array(digest);
}

async function hmacKey(secret: string, label: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', await keyMaterial(secret, label),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign', 'verify'],
  );
}

async function aesGcmKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', await keyMaterial(secret, 'oat-enc'),
    { name: 'AES-GCM', length: 256 },
    false, ['encrypt', 'decrypt'],
  );
}

function b64encode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64decode(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
}

function hexOf(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function signValue(secret: string, label: string, value: string): Promise<string> {
  const key = await hmacKey(secret, label);
  return hexOf(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
}

async function verifyValue(secret: string, label: string, value: string, sig: string): Promise<boolean> {
  const key = await hmacKey(secret, label);
  return await crypto.subtle.verify(
    'HMAC', key, b64decode(sigToB64(sig)), new TextEncoder().encode(value),
  );
}

/** hex 簽名轉 bytes（verify 需要）。簽名長度錯的直接 false，不丟例外。 */
function sigToB64(sig: string): string {
  if (!/^[0-9a-f]{64}$/.test(sig)) return '';
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(sig.slice(i * 2, i * 2 + 2), 16);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** oat 加密：v1:<iv b64>:<密文+tag b64>。iv 每次隨機（同一 oat 兩次加密結果不同）。 */
export async function encryptOat(oat: string, secret: string): Promise<string> {
  const key = await aesGcmKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(oat),
  );
  return `v1:${b64encode(iv)}:${b64encode(new Uint8Array(ct))}`;
}

export async function decryptOat(enc: string, secret: string): Promise<string> {
  const parts = String(enc || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('bad_oat_enc_format');
  const key = await aesGcmKey(secret);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(parts[1]) },
    key,
    b64decode(parts[2]),
  );
  return new TextDecoder().decode(plain);
}

// ── state cookie（OAuth 防 CSRF）────────────────────────

interface DonateState {
  n: string;        // 隨機 nonce（= 導去 zixi 的 state）
  creator: string;  // 創作者 username（斗內頁 /donate/<creator>）
  back: string;     // 相對路徑，限定 /donate/<name>
  exp: number;      // ms epoch
}

async function bakeStateCookie(env: DonateEnv, st: DonateState): Promise<string> {
  const payload = btoa(JSON.stringify(st));
  const sig = await signValue(env.DONOR_SESSION_SECRET!, 'state-sig', payload);
  return `${payload}.${sig}`;
}

async function readStateCookie(env: DonateEnv, raw: string | undefined): Promise<DonateState | null> {
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!(await verifyValue(env.DONOR_SESSION_SECRET!, 'state-sig', payload, sig))) return null;
  try {
    const st = JSON.parse(atob(payload)) as DonateState;
    if (!st || typeof st !== 'object') return null;
    if (typeof st.n !== 'string' || typeof st.creator !== 'string'
      || typeof st.back !== 'string' || !Number.isFinite(st.exp)) return null;
    if (Date.now() > st.exp) return null;
    return st;
  } catch {
    return null;
  }
}

// ── donor session cookie ────────────────────────────────

async function bakeDonorCookie(env: DonateEnv, sessionId: string): Promise<string> {
  return `${sessionId}.${await signValue(env.DONOR_SESSION_SECRET!, 'session-sig', sessionId)}`;
}

async function readDonorCookie(env: DonateEnv, raw: string | undefined): Promise<string | null> {
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 0) return null;
  const sessionId = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!sessionId) return null;
  return (await verifyValue(env.DONOR_SESSION_SECRET!, 'session-sig', sessionId, sig))
    ? sessionId
    : null;
}

// ── 共用小工具 ──────────────────────────────────────────

type FetchJson = { status: number; ok: boolean; json: any; error?: string };

async function fetchJson(url: string, init: RequestInit, fetchImpl: FetchLike): Promise<FetchJson> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ZIXI_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 留 null */ }
    return { status: res.status, ok: res.ok, json };
  } catch (e: any) {
    return { status: 0, ok: false, json: null, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function backUrl(back: string): string {
  // back 已在 authorize 驗過形狀（/^\/donate\/…$/），這裡只是組絕對 URL
  return `${WEB_ORIGIN}${back}`;
}

// R29：斗內留言降噪——只遮連結，不做內容審查。
// 直播 overlay 上的留言連結幾乎全是廣告/釣魚；顯示端（React 文字節點）
// 已自動 escape（安全），這層是寫入前的字面遮蔽。
// 匯出供 scripts/test-donate-custody.ts 直接測純函式。
export function sanitizeDonationMessage(raw: string): string {
  let m = String(raw ?? '');
  // ① 帶 scheme 或 www. 的字詞
  m = m.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '（連結已隱藏）');
  // ② 裸域名（example.com 等，常見 TLD 白名單——避免把「3.5折」這種誤殺）
  m = m.replace(
    /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|tw|cn|jp|kr|xyz|top|club|live|tv|gg|me|info|biz|shop|store|site|online|fun|pro)\b/gi,
    '（連結已隱藏）',
  );
  // 連續多個遮蔽合併為一個（「（連結已隱藏）（連結已隱藏）」壓回單個）
  m = m.replace(/(?:（連結已隱藏）\s*){2,}/g, '（連結已隱藏）');
  return m;
}

function donateErrorRedirect(c: any, back: string, code: string) {
  const dest = new URL(backUrl(back));
  dest.searchParams.set('donate_error', code);
  return c.redirect(dest.toString(), 302);
}

function ok(c: any, data: any) {
  return c.json({ success: true, data });
}

function err(c: any, status: number, error: string, message?: string) {
  return c.json({ success: false, error, message: message || undefined }, status);
}

// ── donate per-user 限流（R23）─────────────────────────
//
// 防的是「連續小額轟炸」：每筆 donate 都會代打一次 zixi 的
// p2p-transfer（zixi 端要讀寫自己的 D1），zixi 是帳號級瓶頸、
// 永不付費——在 chitai 這層先把量擋下來。
//
// 機制：KV 固定視窗計數，value 格式 "<視窗起點 ms epoch>:<筆數>"。
// KV 的 get→put 非原子（最終一致），同 key 連發有 race——刻意接受：
// 額度寬鬆（60 秒 6 筆、1 小時 60 筆），race 只會偶爾多放行一兩筆，
// 不是資安問題；換來零額外依賴與極簡實作。
export const DONATE_RL_MINUTE = { limit: 6, windowMs: 60_000, keyPrefix: 'donor_rl:m:' } as const;
export const DONATE_RL_HOUR = { limit: 60, windowMs: 3_600_000, keyPrefix: 'donor_rl:h:' } as const;

function parseRlWindow(raw: string | null): { start: number; count: number } | null {
  if (!raw) return null;
  const m = raw.match(/^(\d+):(\d+)$/);
  if (!m) return null;
  const start = Number(m[1]);
  const count = Number(m[2]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(count) && count >= 0
    ? { start, count }
    : null;
}

/**
 * 固定視窗取號：通過 → { ok:true }（計數已寫回）；超額 → { ok:false, retryAfter }。
 * 兩個視窗（分/時）一起檢查，retryAfter 取最久的剩餘秒。
 * KV 故障（get/put 丟例外）→ fail-open 放行：限流是防護層，
 * 防護層壞掉不該連帶把斗內本身弄壞。
 */
export async function takeDonorRateToken(
  kv: KVNamespace,
  zixiSub: string,
  nowMs: number,
): Promise<{ ok: boolean; retryAfter: number }> {
  const windows = [DONATE_RL_MINUTE, DONATE_RL_HOUR];
  const keyOf = (w: { keyPrefix: string }) => `${w.keyPrefix}${zixiSub}`;

  let raws: (string | null)[];
  try {
    raws = await Promise.all(windows.map((w) => kv.get(keyOf(w))));
  } catch {
    return { ok: true, retryAfter: 0 };
  }

  // 先算好兩窗的下一個計數，任一超額 → 不寫回任何計數直接擋。
  const nexts = windows.map((w, i) => {
    const p = parseRlWindow(raws[i]);
    const expired = !p || nowMs - p.start >= w.windowMs;
    return expired ? { start: nowMs, count: 1 } : { start: p!.start, count: p!.count + 1 };
  });
  let retryAfter = 0;
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const n = nexts[i];
    if (n.count > w.limit) {
      const remainSec = Math.max(1, Math.ceil((n.start + w.windowMs - nowMs) / 1000));
      if (remainSec > retryAfter) retryAfter = remainSec;
    }
  }
  if (retryAfter > 0) return { ok: false, retryAfter };

  try {
    await Promise.all(windows.map((w, i) => kv.put(
      keyOf(w),
      `${nexts[i].start}:${nexts[i].count}`,
      // TTL=視窗剩餘秒（KV 下限 60 秒）：過期即重置；
      // 讀側仍以 value 裡的視窗起點判斷，TTL 偏長不影響正確性。
      { expirationTtl: Math.max(60, Math.ceil((nexts[i].start + w.windowMs - nowMs) / 1000)) },
    )));
  } catch {
    /* 已放行；計數寫不進去只影響精準度，不擋人 */
  }
  return { ok: true, retryAfter: 0 };
}

// ── session 載入（summary / donate / logout 共用） ──────

interface LoadedSession {
  row: DonorSessionRow;
  oat: string;
}

async function loadDonorSession(c: any, env: DonateEnv): Promise<LoadedSession | { problem: any }> {
  const sessionId = await readDonorCookie(env, getCookie(c, DONOR_COOKIE));
  if (!sessionId) return { problem: err(c, 401, 'DONOR_NOT_LOGGED_IN', '請先使用 ZIXI 帳號登入。') };

  const row = await env.DB
    .prepare('SELECT * FROM donor_sessions WHERE id = ?')
    .bind(sessionId)
    .first<DonorSessionRow>();
  if (!row) return { problem: err(c, 401, 'DONOR_NOT_LOGGED_IN', '登入資料不存在，請重新登入。') };

  if (Date.now() > Number(row.expires_at)) {
    // 過期的 session 沒有保留價值：立刻刪，前端會顯示「重新登入」。
    await env.DB.prepare('DELETE FROM donor_sessions WHERE id = ?').bind(sessionId).run();
    return { problem: err(c, 401, 'DONOR_SESSION_EXPIRED', '登入已過期，請重新登入。') };
  }

  let oat: string;
  try {
    oat = await decryptOat(row.oat_enc, env.DONOR_SESSION_SECRET!);
  } catch {
    // 解不開＝密文或金鑰壞了（不是過期）：同樣要求重新登入，不嘗試猜測。
    return { problem: err(c, 401, 'DONOR_SESSION_EXPIRED', '登入資料無法讀取，請重新登入。') };
  }
  return { row, oat };
}

// ── 路由 ────────────────────────────────────────────────

export function registerDonateRoutes(app: any, fetchImpl?: FetchLike) {
  const donate = new Hono();

  // fetch 在「呼叫時」解析，不在模組載入時綁死：
  //   生產用 Workers 的 global fetch；測試（scripts/test-donate-custody.ts）
  //   靠替換 globalThis.fetch 注入假網路——閉包綁死會讓替換失效。
  const resolveFetch = (): FetchLike => fetchImpl || (globalThis as any).fetch;

  // ── GET /zixi/donate/authorize — 開始 OAuth ───────────
  donate.get('/zixi/donate/authorize', async (c: any) => {
    const env = c.env as DonateEnv;
    if (!env.DONOR_SESSION_SECRET || !env.ZIXI_CLIENT_ID || !env.ZIXI_CLIENT_SECRET) {
      return err(c, 503, 'DONATE_NOT_CONFIGURED', '斗內登入未設定（DONOR_SESSION_SECRET / ZIXI_CLIENT_*）。');
    }

    const creator = String(c.req.query('creator') || '').trim().slice(0, 60);
    const backRaw = String(c.req.query('back') || '');
    const back = DONATE_BACK_RE.test(backRaw) ? backRaw : `/donate/${encodeURIComponent(creator)}`;

    const fail = (code: string) => donateErrorRedirect(c, back, code);

    if (!creator) return fail('creator_missing');

    // 創作者必須是 chitai 帳號且已連結 ZIXI（收款靠 zixi_user_id）。
    const creatorRow = await env.DB
      .prepare('SELECT id, zixi_user_id FROM users WHERE username = ?')
      .bind(creator)
      .first<{ id: number; zixi_user_id: string | null }>();
    if (!creatorRow) return fail('creator_not_found');
    if (!creatorRow.zixi_user_id) return fail('creator_not_linked');

    const st: DonateState = {
      n: crypto.randomUUID().replace(/-/g, ''),
      creator,
      back,
      exp: Date.now() + STATE_TTL_MS,
    };
    setCookie(c, DONATE_STATE_COOKIE, await bakeStateCookie(env, st), {
      path: '/', httpOnly: true, secure: true, sameSite: 'Lax',
      maxAge: Math.floor(STATE_TTL_MS / 1000),
    });

    // zixi 的授權 UI 是 SPA hash 路由（#/oauth），不是 /api/oauth/authorize
    // （那是回 JSON 的 API；SSO 既有做法就是導向 #/oauth）。
    const url = `${zixiEarthBase(env)}/#/oauth?` + new URLSearchParams({
      client_id: env.ZIXI_CLIENT_ID,
      redirect_uri: DONATE_REDIRECT_URI,
      response_type: 'code',
      state: st.n,
    }).toString();
    return c.redirect(url, 302);
  });

  // ── GET /zixi/donate/callback — code 換 token、建 session ──
  donate.get('/zixi/donate/callback', async (c: any) => {
    const env = c.env as DonateEnv;
    const fail = (code: string) => {
      const st0 = stCache;
      deleteCookie(c, DONATE_STATE_COOKIE, { path: '/', secure: true, sameSite: 'Lax' });
      return donateErrorRedirect(c, st0?.back || '/donate/', code);
    };
    let stCache: DonateState | null = null;

    if (!env.DONOR_SESSION_SECRET || !env.ZIXI_CLIENT_ID || !env.ZIXI_CLIENT_SECRET
      || !env.ZIXI_INTERNAL_SERVICE_TOKEN) {
      // 缺內部服務權杖也進這裡：授權碼已經用掉，重新走 authorize 即可。
      return err(c, 503, 'DONATE_NOT_CONFIGURED', '斗內登入未設定。');
    }

    if (c.req.query('error')) return fail('zixi_denied');
    const code = c.req.query('code');
    const stateParam = String(c.req.query('state') || '');
    if (!code) return fail('no_code');

    // state 一次性：cookie 驗簽 + 比對 + 效期，然後立刻刪 cookie。
    const st = await readStateCookie(env, getCookie(c, DONATE_STATE_COOKIE));
    stCache = st;
    if (!st) return fail('invalid_state');
    if (st.n !== stateParam) return fail('invalid_state');

    // 創作者連結狀態可能在授權期間改變：換 token 前先重查（失敗不消耗 code）。
    const creatorRow = await env.DB
      .prepare('SELECT id, zixi_user_id FROM users WHERE username = ?')
      .bind(st.creator)
      .first<{ id: number; zixi_user_id: string | null }>();
    if (!creatorRow) return fail('creator_not_found');
    if (!creatorRow.zixi_user_id) return fail('creator_not_linked');

    // 1) code → oat（confidential client：redirect_uri 必須與註冊值一致）
    const tokenRes = await fetchJson(`${zixiEarthBase(env)}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        client_id: env.ZIXI_CLIENT_ID,
        client_secret: env.ZIXI_CLIENT_SECRET,
        redirect_uri: DONATE_REDIRECT_URI,
      }),
    }, resolveFetch());
    const oat = String(tokenRes.json?.access_token || '');
    if (!tokenRes.ok || !oat) return fail('token_exchange_failed');

    // 2) oat → 身分（sub = zixi users.id）
    const infoRes = await fetchJson(`${zixiEarthBase(env)}/api/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${oat}` },
    }, resolveFetch());
    const zixiSub = String(infoRes.json?.sub ?? '');
    if (!infoRes.ok || !zixiSub) return fail('userinfo_failed');
    const zixiUsername = String(infoRes.json?.username || '').slice(0, 60);

    // 3) 建 donor session：oat 加密落地，expires 對齊 oat 的 30 天。
    const expiresInMs = Number(tokenRes.json?.expires_in || 30 * 24 * 3600) * 1000;
    const now = Date.now();
    const oatExpires = now + expiresInMs;
    const sessionId = crypto.randomUUID();
    const oatEnc = await encryptOat(oat, env.DONOR_SESSION_SECRET);
    await env.DB.batch([
      // 同一位觀眾重複授權時清掉舊 session（單一活躍 session，列不會累積）。
      env.DB.prepare('DELETE FROM donor_sessions WHERE zixi_sub = ?').bind(zixiSub),
      env.DB.prepare(
        `INSERT INTO donor_sessions (id, creator_user_id, zixi_sub, zixi_username, oat_enc, oat_expires_at, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(sessionId, creatorRow.id, zixiSub, zixiUsername, oatEnc, oatExpires, now, oatExpires),
    ]);

    setCookie(c, DONOR_COOKIE, await bakeDonorCookie(env, sessionId), {
      path: '/', httpOnly: true, secure: true, sameSite: 'Lax',
      maxAge: DONOR_COOKIE_MAX_AGE,
    });
    deleteCookie(c, DONATE_STATE_COOKIE, { path: '/', secure: true, sameSite: 'Lax' });
    return c.redirect(backUrl(st.back), 302);
  });

  // ── GET /donations/public-summary — 斗內頁公開聚合（唯讀，R23）──
  //
  // 斗內頁靜態區塊（進度條／總實收／近期贊助）的資料源統一：
  // 全部從 chitai D1 聚合（donation_goals + donation_records），
  // 不再讀已棄用的 Neon。匿名化：捐贈者名稱只露第一個字。
  // 口徑與 dashboard donationState 一致（confirmed、排除 TEST 測試紀錄）。
  donate.get('/donations/public-summary', async (c: any) => {
    const env = c.env as DonateEnv;
    const creator = String(c.req.query('creator') || '').trim().slice(0, 60);
    if (!creator) return err(c, 400, 'CREATOR_MISSING', '缺少創作者名稱。');

    const u = await env.DB
      .prepare('SELECT id, name, avatar FROM users WHERE username = ?')
      .bind(creator)
      .first<{ id: number; name: string; avatar: string | null }>();
    if (!u) return err(c, 404, 'CREATOR_NOT_FOUND', '找不到這位創作者。');

    const goals = await env.DB
      .prepare(
        'SELECT title, current, goal FROM donation_goals WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC',
      )
      .bind(u.id)
      .all<{ title: string; current: number; goal: number }>();
    const totals = await env.DB
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
           FROM donation_records
          WHERE user_id = ? AND status = 'confirmed' AND COALESCE(tx_hash, '') <> 'TEST'`,
      )
      .bind(u.id)
      .first<{ total: number }>();
    const recent = await env.DB
      .prepare(
        `SELECT donor_name, amount, token, message
           FROM donation_records
          WHERE user_id = ? AND status = 'confirmed' AND COALESCE(tx_hash, '') <> 'TEST'
          ORDER BY created_at DESC LIMIT 10`,
      )
      .bind(u.id)
      .all<{ donor_name: string; amount: number; token: string; message: string }>();

    const maskName = (raw: string): string => {
      const n = String(raw || '').trim();
      return n ? `${n[0]}*` : '匿名';
    };

    return ok(c, {
      name: u.name,
      avatar: u.avatar ?? '',
      goals: (goals.results ?? []).map((g) => ({
        title: g.title,
        current: Number(g.current) || 0,
        goal: Number(g.goal) || 0,
      })),
      totalReceived: Number(totals?.total) || 0,
      recent: (recent.results ?? []).map((r) => ({
        name: maskName(r.donor_name),
        amount: Number(r.amount) || 0,
        token: r.token || 'YJC',
        msg: String(r.message || '').slice(0, 200),
      })),
    });
  });

  // ── GET /donations/public-creators — 靜態導出 build 用的創作者清單 ──
  //
  // generateStaticParams（build 時）從這裡拿清單。Neon "User"."publicPage"
  // 在 D1 沒有對應欄位（遷移時沒搬、PATCH 也 ignored），實質語意就是
  // 「有 username 的使用者就有公開斗內頁」。
  donate.get('/donations/public-creators', async (c: any) => {
    const env = c.env as DonateEnv;
    const rows = await env.DB
      .prepare('SELECT username FROM users WHERE username IS NOT NULL ORDER BY id ASC')
      .all<{ username: string }>();
    return ok(c, { creators: (rows.results ?? []).map((r) => String(r.username)) });
  });

  // ── POST /zixi-donations — summary / donate / logout ───
  donate.post('/zixi-donations', async (c: any) => {
    const env = c.env as DonateEnv;
    const body = await c.req.json().catch(() => ({}) as any);
    const action = String(body?.action || '');

    if (action === 'logout') {
      const sessionId = await readDonorCookie(env, getCookie(c, DONOR_COOKIE));
      if (sessionId) {
        await env.DB.prepare('DELETE FROM donor_sessions WHERE id = ?').bind(sessionId).run();
      }
      deleteCookie(c, DONOR_COOKIE, { path: '/', secure: true, sameSite: 'Lax' });
      return ok(c, { loggedOut: true });
    }

    if (!env.DONOR_SESSION_SECRET || !env.ZIXI_INTERNAL_SERVICE_TOKEN) {
      return err(c, 503, 'DONATE_NOT_CONFIGURED', '斗內功能未設定。');
    }

    const loaded = await loadDonorSession(c, env);
    if ('problem' in loaded) return loaded.problem;
    const { row, oat } = loaded;

    if (action === 'summary') {
      // 餘額直接用 zixi 既有的 GET /api/oauth/balance（Bearer oat），不新增端點。
      const res = await fetchJson(`${zixiEarthBase(env)}/api/oauth/balance`, {
        headers: { Authorization: `Bearer ${oat}` },
      }, resolveFetch());
      if (res.status === 401 || res.json?.error === 'invalid_token') {
        return err(c, 401, 'ZIXI_TOKEN_EXPIRED', '登入已過期，請重新登入。');
      }
      if (!res.ok) return err(c, 502, 'ZIXI_BALANCE_FAILED', '無法查詢 ZIXI 餘額，請稍後再試。');
      const yjc = Number(res.json?.balances?.YJC ?? 0);
      return ok(c, {
        name: row.zixi_username || `zixi_${row.zixi_sub}`,
        zixiSub: row.zixi_sub,
        yjcBalance: Number.isFinite(yjc) ? yjc : 0,
        creator: null, // 前端從頁面就知道創作者是誰；回呼裡不需要
      });
    }

    if (action === 'donate') {
      // 金額：正整數 YJC，上限 1,000,000（防呆；多一個 0 也擋得住）。
      // typeof 先擋：Number("10") 會隱式轉換成合法整數，字串不該被接受。
      const amountRaw = body?.amountYjc;
      if (typeof amountRaw !== 'number'
        || !Number.isSafeInteger(amountRaw) || amountRaw < 1 || amountRaw > 1_000_000) {
        return err(c, 400, 'INVALID_AMOUNT', '斗內金額必須是 1 以上的整數 YJC。');
      }
      const amountYjc = amountRaw;
      const message = sanitizeDonationMessage(String(body?.message ?? '').trim()).slice(0, 200);

      // ★ 收款人由 session 綁定的 creator_user_id 決定，
      //   前端傳來的任何 creator / toUserId 一律忽略。
      const creatorRow = await env.DB
        .prepare('SELECT id, username, zixi_user_id FROM users WHERE id = ?')
        .bind(row.creator_user_id)
        .first<{ id: number; username: string | null; zixi_user_id: string | null }>();
      if (!creatorRow || !creatorRow.zixi_user_id) {
        return err(c, 400, 'CREATOR_NOT_LINKED', '此創作者已解除 ZIXI 連結，暫時無法收斗內。');
      }

      // 冪等鍵：前端生成（重試同一顆），後端綁上 session id 防跨 session 重放。
      const clientKey = String(body?.idempotencyKey || '');
      if (!/^[A-Za-z0-9-]{8,64}$/.test(clientKey)) {
        return err(c, 400, 'INVALID_IDEMPOTENCY_KEY', 'idempotencyKey 格式不正確。');
      }
      const idempotencyKey = `${IDEMPOTENCY_PREFIX}${row.id}:${clientKey}`;

      // ★ R23 限流：同一捐贈者（session 的 zixi_sub，換 cookie 繞不過）
      //   60 秒 6 筆、1 小時 60 筆。
      //   冪等重送不得被誤傷：donation_records.id 就是這顆冪等鍵，
      //   已入帳代表 zixi 會回相同結果的重送 → 不佔額度、不被擋。
      //   先查一列 D1（本來就要讀），比把限流放前面更省 zixi 額度。
      const already = await env.DB
        .prepare('SELECT 1 FROM donation_records WHERE id = ?')
        .bind(idempotencyKey).first();
      if (!already && env.KV) {
        const rl = await takeDonorRateToken(env.KV, row.zixi_sub, Date.now());
        if (!rl.ok) {
          c.header('Retry-After', String(rl.retryAfter));
          return err(c, 429, 'RATE_LIMITED', '斗內太頻繁，請稍後再試。');
        }
      }

      const transferRes = await fetchJson(`${zixiEarthBase(env)}/api/internal/balance/p2p-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Token': env.ZIXI_INTERNAL_SERVICE_TOKEN,
          Authorization: `Bearer ${oat}`,
        },
        body: JSON.stringify({
          toUserId: Number(creatorRow.zixi_user_id),
          amountMicro: amountYjc * 1_000_000,
          reason: `chitai-live 斗內（來自 ${row.zixi_username || `zixi_${row.zixi_sub}`}）`,
          idempotencyKey,
        }),
      }, resolveFetch());

      if (transferRes.status === 401) {
        return err(c, 401, 'ZIXI_TOKEN_EXPIRED', '登入已過期，請重新登入。');
      }
      const zerr = String(transferRes.json?.error || '');
      if (!transferRes.ok) {
        if (zerr === 'INSUFFICIENT_WALLET_BALANCE') {
          return err(c, 400, 'BALANCE_INSUFFICIENT', 'ZIXI 錢包 YJC 餘額不足。');
        }
        if (zerr === 'USER_NOT_FOUND' || zerr === 'RECIPIENT_WALLET_NOT_FOUND') {
          return err(c, 400, 'CREATOR_NOT_LINKED', '此創作者的 ZIXI 帳號無法收款。');
        }
        if (zerr === 'IDEMPOTENCY_CONFLICT') {
          return err(c, 409, 'IDEMPOTENCY_CONFLICT', '這筆斗內的識別碼已用於不同金額，請重新送出。');
        }
        return err(c, 502, 'ZIXI_TRANSFER_FAILED', 'ZIXI 轉帳失敗，請稍後再試。');
      }

      const sentMicro = Number(transferRes.json?.sentMicro || 0);
      const receivedMicro = Number(transferRes.json?.receivedMicro || 0);
      const feeMicro = Number(transferRes.json?.feeMicro || 0);

      // 寫進既有斗內紀錄（dashboard 斗內列表與 overlay 通知鏈的資料來源）。
      // ★ 冪等：id 直接用轉帳冪等鍵 + INSERT OR IGNORE——
      //   網路失敗後前端用同一顆 key 重送時，zixi 端不重複扣款（同 key 回相同
      //   結果），這裡也不得重複寫紀錄／重複加目標進度（E2E 實測抓到的 bug）。
      // tx_hash 同冪等鍵：可辨識、非 'TEST'（會計入 donationTotal/donorCount）。
      try {
        const ins = await env.DB.prepare(
          `INSERT OR IGNORE INTO donation_records (id, user_id, donor_name, amount, token, message, tx_hash, status)
           VALUES (?, ?, ?, ?, 'YJC', ?, ?, 'confirmed')`,
        ).bind(idempotencyKey, creatorRow.id, row.zixi_username || `zixi_${row.zixi_sub}`,
          amountYjc, message, idempotencyKey).run();
        if (Number((ins as any)?.meta?.changes || 0) === 1) {
          // 這是真實的新寫入（不是重送）→ 斗內目標進度才往前。
          // 與 dashboard 模擬斗內同一條規則（第一個目標，封頂 goal）。
          await env.DB.prepare(
            `UPDATE donation_goals SET current = MIN(goal, current + ?)
              WHERE id = (SELECT id FROM donation_goals WHERE user_id = ?
                           ORDER BY sort_order ASC, created_at ASC LIMIT 1)
                AND user_id = ?`,
          ).bind(amountYjc, creatorRow.id, creatorRow.id).run();
        }
      } catch {
        // 錢已經轉過了（zixi 冪等鍵會擋重複扣款），但紀錄寫不進 chitai。
        // 不能回「成功」——那是假成功；也不能默默吞掉——那筆錢就對不上帳。
        return err(c, 500, 'RECORD_WRITE_FAILED',
          '轉帳已完成，但斗內紀錄寫入失敗；請勿重複送出，並聯絡管理員核對。');
      }

      return ok(c, {
        sentYjc: sentMicro / 1_000_000,
        feeYjc: feeMicro / 1_000_000,
        receivedYjc: receivedMicro / 1_000_000,
        message,
      });
    }

    return err(c, 400, 'UNKNOWN_ACTION', `未知的操作：${action || '(空)'}`);
  });

  // dashboard 的舊 GET（getZixiDonations）由 index.ts 尾端的 stub 回空列表，
  // 這裡只掛 v1 與無前綴兩個基底，且只掛 donate 子路由。
  app.route('/api/v1', donate);
  app.route('/api', donate);
}
