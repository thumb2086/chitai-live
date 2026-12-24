/**
 * zixi-identity.ts — 與子熙（zixi-earth）的「內部身分 API」對接。
 *
 * 角色分工：
 *   - zixi-earth 是身分提供者（OAuth provider），也是身分對應的唯一來源。
 *   - 本站是 client：OAuth 拿到 sub（= zixi users.id）後，用本檔查／寫
 *     「這個 ZIXI 身分在 chitai-live 對應到哪個本地帳號」。
 *
 * 契約（zixi-earth 內部 API，只限服務權杖）：
 *   GET  /api/internal/identity/:sub
 *   POST /api/internal/identity/link
 *        body { service, externalUserId, externalUsername? }
 *        Authorization: Bearer <oat_>（本次登入換到的 ZIXI access token）
 *        X-Service-Token: <ZIXI_INTERNAL_SERVICE_TOKEN>
 *
 * ★ 安全約定
 *   - 服務權杖與 access token 只從環境變數／參數進來，不寫日誌、不進錯誤訊息。
 *   - 回傳的錯誤只帶 HTTP 狀態與上游的 error 代碼，不帶任何 token。
 *   - 身分查詢失敗時**不要**當成「沒有連結」直接建新帳號：那會讓同一個人
 *     變成兩個帳號。呼叫端拿到 identity_lookup_failed 就中止登入。
 */

export const ZIXI_SERVICE_NAME = 'chitai-live';
export const ZIXI_EARTH_DEFAULT = 'https://zixiearth.dpdns.org';

/** 只需要這幾個欄位；Worker 的 env 與測試的假 env 都結構相容。 */
export interface ZixiIdentityEnv {
  ZIXI_EARTH_URL?: string;
  ZIXI_INTERNAL_SERVICE_TOKEN?: string;
}

/** 子熙 identity API 回傳的單一連結（camelCase 與 snake_case 都接受）。 */
export interface IdentityLink {
  service: string;
  externalUserId: string;
  externalUsername?: string | null;
}

/** 本地 users 列的最小型別（只宣告本模組會碰到的欄位）。 */
export interface LocalUser {
  id: number;
  name?: string | null;
  username?: string | null;
  zixi_user_id?: string | null;
  zixi_username?: string | null;
  zixi_linked_at?: string | null;
  [key: string]: unknown;
}

/** D1 的最小介面（結構上 D1Database 就符合）。 */
export interface ZixiDbStatement {
  bind(...values: unknown[]): ZixiDbStatement;
  first<T = unknown>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface ZixiDb {
  prepare(sql: string): ZixiDbStatement;
}

export type ResolveResult =
  | { ok: true; user: LocalUser }
  | { ok: false; code: 'not_found' | 'zixi_already_linked' | 'identity_lookup_failed' };

export type LinkResult = { ok: boolean; status: number; reason?: string };

type FetchLike = typeof fetch;

const IDENTITY_TIMEOUT_MS = 8000;

export function zixiEarthBase(env: ZixiIdentityEnv): string {
  return String(env.ZIXI_EARTH_URL || ZIXI_EARTH_DEFAULT).replace(/\/+$/, '');
}

/** 服務權杖每次都現讀：Worker 的 env 是逐請求注入的，測試也會在 import 後才設值。 */
function serviceToken(env: ZixiIdentityEnv): string {
  return String(env.ZIXI_INTERNAL_SERVICE_TOKEN || '');
}

/** 有逾時的 fetch；不拋例外，回傳統一的結果物件。 */
async function fetchJson(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
): Promise<{ status: number; ok: boolean; json: any; error?: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), IDENTITY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 就留 null */ }
    return { status: res.status, ok: res.ok, json };
  } catch (e: any) {
    return { status: 0, ok: false, json: null, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** 把 API 回傳的 links 正規化；壞資料直接濾掉，不做猜測。 */
export function normalizeLinks(raw: unknown): IdentityLink[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l: any) => ({
      service: String(l?.service ?? ''),
      externalUserId: String(l?.externalUserId ?? l?.external_user_id ?? ''),
      externalUsername: l?.externalUsername ?? l?.external_username ?? null,
    }))
    .filter((l) => l.service && l.externalUserId);
}

/**
 * 查這個 ZIXI 身分在整個生態系裡的連結。
 * 404（沒有這個 sub）視為「沒有連結」；其他失敗回 ok:false。
 */
export async function fetchIdentity(
  env: ZixiIdentityEnv,
  sub: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ ok: true; links: IdentityLink[] } | { ok: false; status: number; reason: string }> {
  const token = serviceToken(env);
  if (!token) return { ok: false, status: 0, reason: 'not_configured' };
  const url = `${zixiEarthBase(env)}/api/internal/identity/${encodeURIComponent(String(sub))}`;
  const r = await fetchJson(url, { headers: { 'X-Service-Token': token } }, fetchImpl);
  if (r.status === 404) return { ok: true, links: [] };
  if (!r.ok || !r.json) {
    const reason = (r.json && typeof r.json.error === 'string' && r.json.error) || r.error || `HTTP ${r.status}`;
    return { ok: false, status: r.status, reason };
  }
  return { ok: true, links: normalizeLinks((r.json as any)?.links) };
}

/** 從連結中挑出本服務對應的本地 user id；沒有或不是正整數就回 null。 */
export function linkedLocalUserId(links: IdentityLink[], service = ZIXI_SERVICE_NAME): number | null {
  const hit = links.find((l) => l.service === service);
  if (!hit) return null;
  const id = Number(hit.externalUserId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 把 ZIXI 身分回寫到子熙的連結表（service=chitai-live）。
 * 由呼叫端決定失敗要不要擋登入；本函式只回報結果。
 */
export async function linkIdentity(
  env: ZixiIdentityEnv,
  accessToken: string,
  localUser: Pick<LocalUser, 'id' | 'name' | 'username'>,
  fetchImpl: FetchLike = fetch,
): Promise<LinkResult> {
  const token = serviceToken(env);
  if (!token) return { ok: false, status: 0, reason: 'not_configured' };
  if (!accessToken) return { ok: false, status: 0, reason: 'missing_access_token' };
  const externalUsername = String(localUser.username || localUser.name || '').slice(0, 60);
  const body: Record<string, string> = {
    service: ZIXI_SERVICE_NAME,
    externalUserId: String(localUser.id),
  };
  if (externalUsername) body.externalUsername = externalUsername;
  const r = await fetchJson(
    `${zixiEarthBase(env)}/api/internal/identity/link`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Token': token,
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    },
    fetchImpl,
  );
  if (r.ok) return { ok: true, status: r.status };
  const reason = (r.json && typeof r.json.error === 'string' && r.json.error) || r.error || `HTTP ${r.status}`;
  return { ok: false, status: r.status, reason };
}

/** 把 ZIXI 身分綁到指定本地帳號；帳號已綁別的 ZIXI 身分就回 null（衝突）。 */
async function attachIdentity(
  db: ZixiDb,
  userId: number,
  zixiId: string,
  zixiName: string,
): Promise<LocalUser | null> {
  const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<LocalUser>();
  if (!target) return null;
  if (target.zixi_user_id && target.zixi_user_id !== zixiId) return null;
  if (!target.zixi_user_id) {
    // 條件式 UPDATE：兩個請求同時要綁同一個帳號時，只有一個會成功。
    await db.prepare(
      `UPDATE users SET zixi_user_id = ?, zixi_username = ?, zixi_linked_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ? AND (zixi_user_id IS NULL OR zixi_user_id = ?)`,
    ).bind(zixiId, zixiName, userId, zixiId).run();
  }
  const after = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<LocalUser>();
  return after && after.zixi_user_id === zixiId ? after : null;
}

/**
 * 找出（或綁定）這個 ZIXI 身分對應的本地帳號。
 *
 * 順序（每一步能對上就不建新帳號）：
 *   ① users.zixi_user_id 直接對應
 *   ② 本次是「已登入時連結」→ 綁到那個帳號
 *   ③ 問子熙：這個 sub 在 chitai-live 連結過哪個本地帳號 → 綁回來
 *   ④ 都沒有 → not_found（呼叫端才建新帳號）
 */
export async function resolveZixiLocalUser(
  db: ZixiDb,
  env: ZixiIdentityEnv,
  opts: { zixiId: string; zixiName: string; linkUserId?: number | null; fetchImpl?: FetchLike },
): Promise<ResolveResult> {
  const { zixiId, zixiName, linkUserId } = opts;

  const direct = await db.prepare('SELECT * FROM users WHERE zixi_user_id = ?').bind(zixiId).first<LocalUser>();
  if (direct) return { ok: true, user: direct };

  if (linkUserId) {
    const linked = await attachIdentity(db, linkUserId, zixiId, zixiName);
    return linked ? { ok: true, user: linked } : { ok: false, code: 'zixi_already_linked' };
  }

  const identity = await fetchIdentity(env, zixiId, opts.fetchImpl);
  // 沒設定權杖（本機開發）就當作沒有連結可用；真的查詢失敗則中止，
  // 絕不把「查不到」當成「沒有」而建出重複帳號。
  if (!identity.ok) {
    if (identity.reason === 'not_configured') return { ok: false, code: 'not_found' };
    return { ok: false, code: 'identity_lookup_failed' };
  }
  const localId = linkedLocalUserId(identity.links);
  if (localId) {
    const linked = await attachIdentity(db, localId, zixiId, zixiName);
    return linked ? { ok: true, user: linked } : { ok: false, code: 'zixi_already_linked' };
  }
  return { ok: false, code: 'not_found' };
}
