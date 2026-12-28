import { api, type ApiUser } from "@/lib/api";

/**
 * 登入後共用一次 `/api/v1/user`（2026-12-20）。
 *
 * 原本 RequireAuth、TopNav、Sidebar、dashboard 首頁各自在 mount 時打一次，
 * 登入後同一個分頁會看到 4 次相同的請求（實測 363ms / 259ms / 185ms / 174ms）。
 * 這裡做兩件事：
 *   1. in-flight 去重：同時發起的呼叫共用同一個 Promise。
 *   2. 60 秒記憶體快取：導航到下一頁時直接沿用。
 *
 * 只存在記憶體，重新整理就失效；登出時呼叫 clearUser() 清掉。
 */

const TTL_MS = 60_000;
const STORAGE_KEY = "chitai_user_cache";

let cached: { user: ApiUser; at: number } | null = null;
let inflight: Promise<ApiUser> | null = null;

/** 目前的登入 token（localStorage 優先，其次 cookie）。 */
export function readToken(): string {
  try {
    return localStorage.getItem("chitai_token") || (document.cookie.match(/token=([^;]+)/)?.[1] ?? "");
  } catch {
    return "";
  }
}

/** 登入／註冊回應本身就含 user，記下來讓下一個頁面（/dashboard）不用再問一次。 */
export function rememberUser(user: ApiUser | null | undefined): void {
  if (!user) return;
  cached = { user, at: Date.now() };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ token: readToken(), user, at: Date.now() }));
  } catch {}
}

function fromStorage(): ApiUser | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (!rec?.user || rec.token !== readToken() || Date.now() - (rec.at ?? 0) > TTL_MS) return null;
    cached = { user: rec.user, at: rec.at };
    return rec.user;
  } catch {
    return null;
  }
}

export function loadUser(force = false): Promise<ApiUser> {
  if (!force && cached && Date.now() - cached.at < TTL_MS) return Promise.resolve(cached.user);
  if (!force && inflight) return inflight;
  if (!force) {
    const stored = fromStorage();
    if (stored) return Promise.resolve(stored);
  }
  inflight = api
    .getUser()
    .then((user) => {
      cached = { user, at: Date.now() };
      return user;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function clearUser(): void {
  cached = null;
  inflight = null;
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {}
}
