/** 僅列出前端實際讀取的欄位；其餘由 [k: string]: unknown 吸收。 */
export type PlatformConnections = Record<string, { connected: boolean; channelName: string | null; channelAvatar: string | null }>;

export interface ApiUser {
  id?: string;
  username?: string;
  name?: string;
  demoMode?: boolean;
  zixiWallet?: string;
  zixiConnected?: boolean;
  zixiUsername?: string;
  [k: string]: unknown;
}

/** OBS 疊加層來源（GET/POST /obs 的 sources 項）——頁面實際消費的欄位。 */
export type ObsSource = {
  id: string;
  key: string;
  name?: string;
  url?: string;
  token?: string;
  path?: string;
  enabled?: boolean;
};

/** 指令列（GET /commands 項）——頁面實際消費的欄位。 */
export type CommandRow = { id: string; trigger: string; response: string; enabled?: boolean };
export interface ApiDonations {
  /** 與 donations 頁面既有 Goal 型別同形（頁面以此消費 id/title/goal/current/emoji）。 */
  goals?: Array<{ id: string; title: string; goal: number; current: number; emoji: string }>;
  totalReceived?: number;
  donorCount?: number;
  /** 設定頁「最低斗內金額」（POST /donations _meta:"meta" 讀寫）。 */
  minAmount?: number;
  [k: string]: unknown;
}
/** 抽獎活動 DTO（與 giveaways 頁面形狀一致；權威在後端 /api/v1/giveaways）。 */
export type Entrant = { id: string; name: string; createdAt: string };
export type Giveaway = {
  id: string;
  title: string;
  keyword: string;
  enabled: boolean;
  winner: string;
  createdAt: string;
  entrants: Entrant[];
};

import { type DonationAlertSettings } from "./donation-alert";

/** API 基礎網址。靜態導出（Cloudflare Pages）沒有同源 API，預設指向 Workers API。 */
const DEFAULT_API_BASE = "https://api.zixilive.dpdns.org/api/v1";

function getBase(): string {
  // Next.js 在 build 時會把 process.env.NEXT_PUBLIC_* 內聯成字面值；有設就用它
  const envBase = process.env.NEXT_PUBLIC_API_BASE;
  if (envBase) return envBase.replace(/\/$/, "");
  // ★ 不能用相對路徑 '/api/v1'：靜態站（www.zixilive.dpdns.org）沒有 /api，
  //   實測 https://www.zixilive.dpdns.org/api/v1/user 回 404，
  //   所有透過 api.* 的頁面都會失敗。API 是獨立的 Workers（api.zixilive.dpdns.org）。
  // ★ 也不能用 import.meta.env：Next/Turbopack 只給 {MODE,BASE_URL,SSR}，
  //   不會注入 NEXT_PUBLIC_*，所以那些變數永遠是 undefined。
  return DEFAULT_API_BASE;
}

/** 對外共用：靜態站（Pages）沒有同源 /api，任何直接 fetch 都必須用這個 base。 */
export const API_BASE = getBase();

const BASE = API_BASE;

/** 需要直接 fetch（不經過 req）時用的授權標頭。 */
export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  try {
    const t = localStorage.getItem("chitai_token") || (document.cookie.match(/token=([^;]+)/)?.[1] ?? "");
    if (t) headers["Authorization"] = `Bearer ${t}`;
  } catch {}
  return headers;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = authHeaders({ "Content-Type": "application/json" });
  const res = await fetch(`${BASE}${url}`, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> || {}) },
  });
  if (res.status === 401) {
    // Not logged in (or expired): callers treat this as empty state, not a crash.
    throw Object.assign(new Error("Unauthorized"), { status: 401 });
  }
  if (!res.ok) throw new Error(`API ${res.status}: ${res.statusText}`);
  const json = await res.json();
  // Worker API wraps payloads as { success, data }; legacy dashboard code
  // expects the bare payload (e.g. user.name, obs.sources). Unwrap once so
  // pages do not read undefined fields off the envelope.
  if (json && typeof json === "object" && "data" in json && "success" in json) {
    return (json as { data: T }).data;
  }
  return json;
}

export const api = {
  seed: () => req<{ ok: boolean; userId: string }>("/seed", { method: "POST" }),

  getUser: () => req<ApiUser>("/user"),
  updateUser: (data: Record<string, unknown>) => req<unknown>("/user", { method: "PATCH", body: JSON.stringify(data) }),

  getChat: () => req<unknown>("/chat"),
  saveChat: (data: Record<string, unknown>) => req<unknown>("/chat", { method: "PUT", body: JSON.stringify(data) }),

  getSubtitles: () => req<unknown>("/subtitles"),
  saveSubtitles: (data: Record<string, unknown>) => req<unknown>("/subtitles", { method: "PUT", body: JSON.stringify(data) }),

  getDonations: () => req<ApiDonations>("/donations"),
  addGoal: (data: Record<string, unknown>) => req<unknown>("/donations", { method: "POST", body: JSON.stringify({ _meta: "addGoal", ...data }) }),
  updateGoal: (data: Record<string, unknown>) => req<unknown>("/donations", { method: "POST", body: JSON.stringify({ _meta: "updateGoal", ...data }) }),
  deleteGoal: (id: string) => req<unknown>("/donations", { method: "POST", body: JSON.stringify({ _meta: "deleteGoal", id }) }),
  updateDonationMeta: (data: Record<string, unknown>) => req<unknown>("/donations", { method: "POST", body: JSON.stringify({ _meta: "updateUser", ...data }) }),
  simulateDonation: (amount: number) => req<unknown>("/donations", { method: "POST", body: JSON.stringify({ _meta: "simulate", amount }) }),
  getDonationAlertSettings: () => req<unknown>("/donations/alert-settings"),
  updateDonationAlertSettings: (settings: DonationAlertSettings) => req<unknown>("/donations/alert-settings", { method: "POST", body: JSON.stringify(settings) }),
  /** 觸發一次測試通知（只寫時間戳，不污染斗內紀錄）。 */
  testDonationAlert: () => req<{ at: number }>("/donations/alert-test", { method: "POST", body: JSON.stringify({}) }),

  getOBS: () => req<{ sources: ObsSource[] }>("/obs"),
  toggleOBS: (id: string, enabled: boolean) => req<{ sources: ObsSource[] }>("/obs", { method: "POST", body: JSON.stringify({ _meta: "toggle", id, enabled }) }),
  regenerateOBS: (id: string) => req<{ sources: ObsSource[] }>("/obs", { method: "POST", body: JSON.stringify({ _meta: "regenerate", id }) }),

  getStats: () => req<unknown>("/stats"),
  addSession: (data: Record<string, unknown>) => req<unknown>("/stats", { method: "POST", body: JSON.stringify({ _meta: "add", ...data }) }),
  deleteSession: (id: string) => req<unknown>("/stats", { method: "POST", body: JSON.stringify({ _meta: "delete", id }) }),

  getConnections: () => req<PlatformConnections>("/connections"),
  toggleConnection: (platform: string, connected: boolean) => req<PlatformConnections>("/connections", { method: "POST", body: JSON.stringify({ _meta: "toggle", platform, connected }) }),
  refreshConnection: (platform: string) => req<Record<string, { connected: boolean; channelName: string | null; channelAvatar: string | null }>>("/connections", { method: "POST", body: JSON.stringify({ _meta: "refresh", platform }) }),

  getOnboard: () => req<unknown>("/onboard"),
  saveOnboard: (data: Record<string, unknown>) => req<unknown>("/onboard", { method: "POST", body: JSON.stringify(data) }),

  zixiProxy: (data: Record<string, unknown>) => req<unknown>("/zixi/proxy", { method: "POST", body: JSON.stringify(data) }),
  zixiCheckTx: () => req<unknown>("/zixi/check-tx", { method: "POST" }),
  getZixiDonations: () => req<unknown>("/zixi-donations"),
  /** 取得 ZIXI SSO 授權網址（已登入時會把 ZIXI 身分連結到目前帳號）。 */
  zixiStart: (next?: string) => req<{ url: string }>("/auth/zixi/start", { method: "POST", body: JSON.stringify({ next }) }),

  getCommands: () => req<{ commands: CommandRow[] }>("/commands"),
  addCommand: (data: Record<string, unknown>) => req<{ commands: CommandRow[] }>("/commands", { method: "POST", body: JSON.stringify({ _meta: "add", ...data }) }),
  updateCommand: (data: Record<string, unknown>) => req<{ commands: CommandRow[] }>("/commands", { method: "POST", body: JSON.stringify({ _meta: "update", ...data }) }),
  toggleCommand: (id: string, enabled: boolean) => req<{ commands: CommandRow[] }>("/commands", { method: "POST", body: JSON.stringify({ _meta: "toggle", id, enabled }) }),
  deleteCommand: (id: string) => req<{ commands: CommandRow[] }>("/commands", { method: "POST", body: JSON.stringify({ _meta: "delete", id }) }),

  // 抽獎：後端 13 個端點早就有了，但這裡一直沒接（前端缺頁面）。

  /** 登出時清除本機 token（localStorage + cookie）。只打 API 不清本機的話，
   *  登出後 RequireAuth 仍讀得到舊 token，表現像「登出沒成功」。 */
  logout: () => {
    try { localStorage.removeItem("chitai_token"); } catch {}
    try { document.cookie = "token=; path=/; max-age=0; Secure; SameSite=Lax"; } catch {}
  },
  //
  // ⚠️ draw / join / clear 的隨機與所有權都在**伺服器端**：
  //    · draw 的隨機數由伺服器產生（前端抽就能重複抽）
  //    · join / draw / clear 都檢查 giveaway 屬於自己
  //    這裡只是薄封裝，不要把那些邏輯搬到前端。
  getGiveaways: () => req<{ giveaways: Giveaway[] }>("/giveaways"),
  addGiveaway: (data: { title: string; keyword?: string }) =>
    req<{ giveaways: Giveaway[] }>("/giveaways", { method: "POST", body: JSON.stringify({ _meta: "add", ...data }) }),
  toggleGiveaway: (id: string, enabled: boolean) =>
    req<{ giveaways: Giveaway[] }>("/giveaways", { method: "POST", body: JSON.stringify({ _meta: "toggle", id, enabled }) }),
  deleteGiveaway: (id: string) =>
    req<{ giveaways: Giveaway[] }>("/giveaways", { method: "POST", body: JSON.stringify({ _meta: "delete", id }) }),
  joinGiveaway: (id: string, name: string) =>
    req<{ giveaways: Giveaway[] }>("/giveaways", { method: "POST", body: JSON.stringify({ _meta: "join", id, name }) }),
  drawGiveaway: (id: string) =>
    req<{ giveaways: Giveaway[] }>("/giveaways", { method: "POST", body: JSON.stringify({ _meta: "draw", id }) }),
  clearGiveaway: (id: string) =>
    req<{ giveaways: Giveaway[] }>("/giveaways", { method: "POST", body: JSON.stringify({ _meta: "clear", id }) }),

    // ── 知識庫（2026-10-14）─────────────────────────────
    //
    // ★ search 與 ask 分開，不是多餘：
    //   生成要花 Groq 的錢，而「東西在不在知識庫裡」不該花錢。
    //   search 的結果先給使用者看，要不要展開成回答由他決定。
    ragStats: () => req<{
      ok: boolean; total: number;
      byType: { type: string; n: number }[];
      captionSegments: number; captionIndexed: number;
    }>("/rag"),
    ragIndex: () => req<{ ok: boolean; synced: number; chunks: number }>("/rag", {
      method: "POST", body: JSON.stringify({ action: "index" }),
    }),
    ragSearch: (q: string, topK = 5) => req<{
      ok: boolean;
      results: {
        id: string; sourceType: string; sourceId: string;
        text: string; similarity: number;
      }[];
    }>("/rag", { method: "POST", body: JSON.stringify({ action: "search", query: q, topK }) }),
    ragAsk: (question: string, topK = 5) => req<{
      ok: boolean; answer: string;
      // ★ grounded：這次回答有沒有真的用到知識庫。
      //   沒有 sources 卻看起來像在回答，是最需要被標示出來的情況。
      grounded: boolean;
      sources: { id: string; sourceType: string; sourceId: string; text: string; similarity: number }[];
      usage?: { promptTokens: number; completionTokens: number };
    }>("/rag", { method: "POST", body: JSON.stringify({ action: "ask", question, topK }) }),

    // ── Podcast 來源 ──
    //
    // ★ 走 PATCH 而非 POST：POST 已被知識庫的 index/search/ask 佔用，
    //   再塞 podcast-* 進去會讓一個 handler 混兩種生命週期
    //   （查詢毫秒級、轉錄數十秒級）。要改排隊時改動只落在這條。
    ragFeeds: () => req<{
      ok: boolean;
      feeds: {
        id: string; title: string; author: string;
        episodeCount: number; indexedCount: number;
      }[];
    }>("/rag?action=feeds"),
    ragEpisodes: (feedId: string) => req<{
      ok: boolean;
      episodes: {
        guid: string; title: string; durationSec: number | null;
        status: string; error: string | null; segments: number;
      }[];
    }>(`/rag?action=episodes&feedId=${encodeURIComponent(feedId)}`),
    ragSubscribe: (feedUrl: string) => req<{
      ok: boolean; feedId: string; added: number; truncatedFrom?: number;
    }>("/rag", { method: "PATCH", body: JSON.stringify({ action: "podcast-subscribe", feedUrl }) }),
    /** 回傳的 segments 是寫進知識庫的片段數。整包要等轉錄完成（數十秒）。 */
    ragIngest: (guid: string) => req<{
      ok: boolean; segments: number; chunks: number; durationSec: number | null;
    }>("/rag", { method: "PATCH", body: JSON.stringify({ action: "podcast-ingest", guid }) }),
};
