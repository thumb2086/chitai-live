/**
 * ZIXI SSO 流程測試（不打真的網路、不動真的資料庫）。
 *
 * 用假的 D1（只實作 callback 會用到的 SQL）、假的 KV 與假的 fetch，
 * 直接呼叫 Hono app 的 /api/auth/zixi/callback，檢查：
 *   ① 本地 zixi_user_id 已對應 → 直接登入，不建新帳號
 *   ② 本地沒有、子熙上有 chitai-live 連結 → 綁回那個帳號，不建新帳號
 *   ③ 兩邊都沒有 → 才建立新帳號
 *   ④ 子熙身分查詢失敗 → 中止登入（不冒險建重複帳號）
 *   ⑤ 子熙連結指向已綁其他 ZIXI 身分的帳號 → 衝突，不建新帳號
 *   ⑥ state 一次性（重放失敗）
 *   ⑦ 成功後會回寫 POST /api/internal/identity/link（帶 oat_ 與服務權杖）
 *   ⑧ 權杖不會出現在任何回傳結果或導向網址中
 *
 * 用法：node_modules\.bin\jiti.cmd scripts\test-zixi-sso.ts
 */
import app from "../apps/api/src/index";
import { normalizeLinks, linkedLocalUserId } from "../apps/api/src/zixi-identity";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!ok) failures++;
}

/* ── 假的 KV ─────────────────────────────────────────────────────────── */
function fakeKV() {
  const map = new Map<string, string>();
  return {
    map,
    async get(k: string) { return map.has(k) ? map.get(k)! : null; },
    async put(k: string, v: string) { map.set(k, v); },
    async delete(k: string) { map.delete(k); },
  };
}

/* ── 假的 D1：只認 callback 路徑上的 SQL ──────────────────────────────── */
type Row = Record<string, any>;
function fakeDb(rows: Row[]) {
  let nextId = Math.max(0, ...rows.map((r) => Number(r.id) || 0)) + 1;
  function runSql(sql: string, args: any[]): Row[] {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^SELECT \* FROM users WHERE zixi_user_id = \?$/i.test(s)) {
      return rows.filter((r) => r.zixi_user_id != null && String(r.zixi_user_id) === String(args[0]));
    }
    if (/^SELECT \* FROM users WHERE id = \?$/i.test(s)) {
      return rows.filter((r) => Number(r.id) === Number(args[0]));
    }
    if (/^UPDATE users SET zixi_user_id = \?, zixi_username = \?, zixi_linked_at = datetime\('now'\), updated_at = datetime\('now'\) WHERE id = \? AND \(zixi_user_id IS NULL OR zixi_user_id = \?\)$/i.test(s)) {
      for (const r of rows) {
        if (Number(r.id) === Number(args[2]) && (r.zixi_user_id == null || String(r.zixi_user_id) === String(args[3]))) {
          r.zixi_user_id = args[0];
          r.zixi_username = args[1];
          r.zixi_linked_at = "now";
        }
      }
      return [];
    }
    if (/^INSERT INTO users \(/i.test(s)) {
      // 對應 index.ts 的欄位順序：email, password_hash, name, [NULL username], [user role], [0 credits], [datetime], zixi_user_id, zixi_username, [datetime]
      const row: Row = {
        id: nextId++, email: args[0], password_hash: args[1], name: args[2],
        username: null, role: "user", credits: 0, created_at: "now",
        zixi_user_id: args[3], zixi_username: args[4], zixi_linked_at: "now",
      };
      if (rows.some((r) => r.zixi_user_id != null && String(r.zixi_user_id) === String(row.zixi_user_id))) {
        throw new Error("UNIQUE constraint failed: users.zixi_user_id");
      }
      rows.push(row);
      return [row];
    }
    throw new Error("fakeDb 未實作的 SQL: " + s);
  }
  return {
    rows,
    prepare(sql: string) {
      let args: any[] = [];
      const stmt = {
        bind(...a: any[]) { args = a; return stmt; },
        async first<T = any>(): Promise<T | null> {
          return (runSql(sql, args)[0] ?? null) as T | null;
        },
        async run() { runSql(sql, args); return { success: true, meta: { changes: 1 } }; },
      };
      return stmt;
    },
  };
}

/* ── 假的 fetch：依 URL 分派，並記錄每次呼叫 ───────────────────────────── */
type Call = { url: string; method: string; headers: Record<string, string>; body: any };
function fakeFetch(handler: (url: string, init: any) => { status?: number; json?: any }) {
  const calls: Call[] = [];
  const fn = async (input: any, init: any = {}) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    try { new Headers(init.headers || {}).forEach((v, k) => { headers[k.toLowerCase()] = v; }); } catch { /* 略 */ }
    let body: any = null;
    if (typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    calls.push({ url, method: String(init.method || "GET").toUpperCase(), headers, body });
    const r = handler(url, init) || { status: 404, json: { error: "not_found" } };
    return new Response(JSON.stringify(r.json ?? {}), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

const TOKEN = "svc_test_token_value";
const OAT = "oat_test_access_token";

function baseEnv(db: any, kv: any) {
  return {
    DB: db, KV: kv,
    JWT_SECRET: "test-secret-0123456789abcdef0123456789",
    JWT_ISSUER: "zixi-ecosystem",
    JWT_AUDIENCE: "zixi-services",
    ENVIRONMENT: "test",
    ZIXI_EARTH_URL: "https://zixiearth.dpdns.org",
    ZIXI_CLIENT_ID: "livestream-dashboard",
    ZIXI_CLIENT_SECRET: "client-secret-not-real",
    ZIXI_INTERNAL_SERVICE_TOKEN: TOKEN,
  };
}

function defaultHandler(identity: { status?: number; json?: any }) {
  return (url: string) => {
    if (url.endsWith("/api/oauth/token")) return { json: { access_token: OAT, token_type: "Bearer" } };
    if (url.endsWith("/api/oauth/userinfo")) return { json: { sub: 290, username: "thumb" } };
    if (url.includes("/api/internal/identity/link")) return { json: { success: true } };
    if (url.includes("/api/internal/identity/")) return identity;
    return { status: 404, json: { error: "not_found" } };
  };
}

async function runCallback(opts: {
  users: Row[];
  identity?: { status?: number; json?: any };
  linkUserId?: number | null;
  stateKey?: string;
  code?: string;
}) {
  const db = fakeDb(opts.users);
  const kv = fakeKV();
  const state = crypto.randomUUID();
  const stateKey = opts.stateKey ?? `oauth_state:${state}`;
  const payload: any = { provider: "zixi", next: "/dashboard" };
  if (opts.linkUserId) payload.linkUserId = opts.linkUserId;
  kv.map.set(stateKey, JSON.stringify(payload));
  const f = fakeFetch(defaultHandler(opts.identity ?? { json: { sub: 290, links: [] } }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f.fn;
  try {
    const env = baseEnv(db, kv);
    const res = await app.request(
      `/api/auth/zixi/callback?code=${encodeURIComponent(opts.code ?? "authcode")}&state=${state}`,
      {},
      env as any,
    );
    const location = res.headers.get("location") || "";
    return { res, location, db, kv, calls: f.calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function main() {
  // ── 0. 單元：link 正規化 ──
  console.log("--- 0. normalizeLinks / linkedLocalUserId ---");
  {
    const links = normalizeLinks([
      { service: "chitai-live", external_user_id: "7", external_username: "alice" },
      { service: "groq-router", externalUserId: "9" },
      { service: "", externalUserId: "1" },
      { service: "chitai-live" },
    ]);
    check("接受 snake_case 與 camelCase、濾掉壞資料", links.length === 2, JSON.stringify(links));
    check("只取本服務的連結", linkedLocalUserId(links) === 7);
    check("非數字 externalUserId 不採用", linkedLocalUserId([{ service: "chitai-live", externalUserId: "abc" }]) === null);
  }

  // ── ① 已綁定：直接登入 ──
  console.log("\n--- 1. 本地 zixi_user_id 已對應 ---");
  {
    const r = await runCallback({ users: [{ id: 1, email: "a@x", name: "A", zixi_user_id: "290" }] });
    check("導回前端且帶一次性 code", r.location.startsWith("https://www.zixilive.dpdns.org/dashboard?code="), r.location);
    check("沒有建立新帳號", r.db.rows.length === 1);
    const linkCall = r.calls.find((c) => c.url.includes("/api/internal/identity/link"));
    check("有回寫身分連結", !!linkCall && linkCall.method === "POST");
    check("連結帶本次 oat_", linkCall?.headers["authorization"] === `Bearer ${OAT}`);
    check("連結帶服務權杖", linkCall?.headers["x-service-token"] === TOKEN);
    check("連結帶本地 user id", linkCall?.body?.externalUserId === "1", JSON.stringify(linkCall?.body));
    check("連結 service=chitai-live", linkCall?.body?.service === "chitai-live");
  }

  // ── ② 本地沒有、子熙有連結：綁回 ──
  console.log("\n--- 2. 子熙上已有 chitai-live 連結 ---");
  {
    const r = await runCallback({
      users: [{ id: 7, email: "b@x", name: "B" }],
      identity: { json: { sub: 290, username: "thumb", links: [{ service: "chitai-live", externalUserId: "7" }] } },
    });
    check("成功導回", r.location.includes("code=") && !r.location.includes("error="), r.location);
    check("没有建立重複帳號", r.db.rows.length === 1);
    check("把 ZIXI 身分綁回既有帳號", r.db.rows[0].zixi_user_id === "290");
    const linkCall = r.calls.find((c) => c.url.includes("/api/internal/identity/link"));
    check("回寫的 externalUserId 是 7", linkCall?.body?.externalUserId === "7");
  }

  // ── ③ 都沒有：才建新帳號 ──
  console.log("\n--- 3. 兩邊都沒有 → 新建 ---");
  {
    const r = await runCallback({ users: [], identity: { json: { sub: 290, links: [] } } });
    check("成功導回", r.location.includes("code=") && !r.location.includes("error="), r.location);
    check("建立了一個帳號", r.db.rows.length === 1);
    check("新帳號以 zixi_user_id 為鍵", r.db.rows[0]?.zixi_user_id === "290");
    check("email 用保留網域", String(r.db.rows[0]?.email || "").startsWith("zixi_290@"));
  }

  // ── ④ 身分查詢失敗：中止 ──
  console.log("\n--- 4. 子熙身分查詢失敗 → 中止 ---");
  {
    const r = await runCallback({ users: [], identity: { status: 500, json: { error: "boom" } } });
    check("導回錯誤而不是登入", r.location.includes("error=identity_lookup_failed"), r.location);
    check("沒有建立任何帳號", r.db.rows.length === 0);
    check("導向網址不含服務權杖", !r.location.includes(TOKEN));
  }

  // ── ⑤ 連結指向已綁其他 ZIXI 身分的帳號：衝突 ──
  console.log("\n--- 5. 連結指向已綁別的 ZIXI 身分的帳號 ---");
  {
    const r = await runCallback({
      users: [{ id: 8, email: "c@x", name: "C", zixi_user_id: "111" }],
      identity: { json: { sub: 290, links: [{ service: "chitai-live", externalUserId: "8" }] } },
    });
    check("回報 zixi_already_linked", r.location.includes("error=zixi_already_linked"), r.location);
    check("沒有建立新帳號", r.db.rows.length === 1);
    check("原本的連結沒有被覆蓋", r.db.rows[0].zixi_user_id === "111");
  }

  // ── ⑥ state 一次性 ──
  console.log("\n--- 6. state 重放 ---");
  {
    const db = fakeDb([{ id: 1, email: "a@x", name: "A", zixi_user_id: "290" }]);
    const kv = fakeKV();
    kv.map.set("oauth_state:fixed", JSON.stringify({ provider: "zixi", next: "/dashboard" }));
    const f = fakeFetch(defaultHandler({ json: { sub: 290, links: [] } }));
    const realFetch = globalThis.fetch;
    globalThis.fetch = f.fn;
    try {
      const env = baseEnv(db, kv);
      const first = await app.request("/api/auth/zixi/callback?code=c1&state=fixed", {}, env as any);
      const second = await app.request("/api/auth/zixi/callback?code=c2&state=fixed", {}, env as any);
      check("第一次成功", (first.headers.get("location") || "").includes("code="));
      check("第二次被拒", (second.headers.get("location") || "").includes("error=invalid_state"));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ── ⑦ 沒有設定服務權杖：照常登入（本機開發），但不呼叫內部 API ──
  console.log("\n--- 7. 未設定 ZIXI_INTERNAL_SERVICE_TOKEN ---");
  {
    const db = fakeDb([{ id: 1, email: "a@x", name: "A", zixi_user_id: "290" }]);
    const kv = fakeKV();
    kv.map.set("oauth_state:s", JSON.stringify({ provider: "zixi", next: "/dashboard" }));
    const f = fakeFetch(defaultHandler({ json: { sub: 290, links: [] } }));
    const realFetch = globalThis.fetch;
    globalThis.fetch = f.fn;
    try {
      const env: any = baseEnv(db, kv);
      delete env.ZIXI_INTERNAL_SERVICE_TOKEN;
      const res = await app.request("/api/auth/zixi/callback?code=c&state=s", {}, env);
      check("照常登入", (res.headers.get("location") || "").includes("code="));
      check("沒有打內部身分 API", !f.calls.some((c) => c.url.includes("/api/internal/identity")));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log(`\n${failures === 0 ? "全部通過" : failures + " 項失敗"}`);
  if (failures > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
