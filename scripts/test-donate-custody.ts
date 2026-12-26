/**
 * 斗內頁 custody 流程測試（不打真網路、不動真資料庫）。
 *
 * 用假的 D1（只實作 donate-custody 會用到的 SQL）、假的 fetch，
 * 直接呼叫 Hono app 的 authorize / callback / zixi-donations，
 * 檢查：
 *   ① authorize：creator 已連結 → 302 到 zixi #/oauth 帶註冊的 redirect_uri，
 *      state cookie HttpOnly；未連結 / 不存在 → 導回斗內頁帶 donate_error
 *   ② callback：token 交換參數（client 憑證 + redirect_uri）、userinfo、
 *      oat 加密落地（參數無明文 oat）、state 一次性與比對、session cookie 簽名
 *   ③ summary：無 cookie 401；有 session → 代打 zixi /api/oauth/balance；
 *      zixi 端 401 → ZIXI_TOKEN_EXPIRED
 *   ④ donate：收款人由 session 綁定（body 塞別人無效）、冪等鍵格式與
 *      綁 session、金額驗證、zixi 錯誤對映、donation_records 寫入形狀
 *   ⑤ logout：刪 session 列 + 清 cookie
 *   ⑥ 加密往返與竄改（錯 secret 解不開、cookie 簽名改一個 byte 就失效）
 *
 * 用法：node_modules\.bin\jiti.cmd scripts\test-donate-custody.ts
 */
import app from "../apps/api/src/index";
import { encryptOat, decryptOat, DONATE_REDIRECT_URI } from "../apps/api/src/donate-custody";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!ok) failures++;
}

type Row = Record<string, any>;

const DONOR_SECRET = "test-donor-session-secret-0123456789abcdef";
const SVC_TOKEN = "svc_test_token_value";
const OAT = "zixi_oat_test_access_token_0123456789";

/* ── 假的 D1 ──────────────────────────────────────────────────────────────── */
function fakeDb(users: Row[]) {
  const donorSessions: Row[] = [];
  const donationRecords: Row[] = [];
  const inserted: Array<{ table: string; args: any[] }> = [];
  const deleted: Array<{ table: string; args: any[] }> = [];
  const goalRows: Row[] = [];

  function runSql(sql: string, args: any[]): Row[] {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^SELECT id, zixi_user_id FROM users WHERE username = \?$/i.test(s)) {
      return users.filter((u) => String(u.username) === String(args[0]));
    }
    if (/^SELECT id, username, zixi_user_id FROM users WHERE id = \?$/i.test(s)) {
      return users.filter((u) => Number(u.id) === Number(args[0]));
    }
    if (/^SELECT \* FROM donor_sessions WHERE id = \?$/i.test(s)) {
      return donorSessions.filter((r) => r.id === args[0]);
    }
    if (/^DELETE FROM donor_sessions WHERE zixi_sub = \?$/i.test(s)) {
      deleted.push({ table: "donor_sessions_by_sub", args });
      for (let i = donorSessions.length - 1; i >= 0; i--) {
        if (String(donorSessions[i].zixi_sub) === String(args[0])) donorSessions.splice(i, 1);
      }
      return [];
    }
    if (/^DELETE FROM donor_sessions WHERE id = \?$/i.test(s)) {
      deleted.push({ table: "donor_sessions", args });
      const i = donorSessions.findIndex((r) => r.id === args[0]);
      if (i >= 0) donorSessions.splice(i, 1);
      return [];
    }
    if (/^INSERT INTO donor_sessions/i.test(s)) {
      inserted.push({ table: "donor_sessions", args });
      donorSessions.push({
        id: args[0], creator_user_id: args[1], zixi_sub: args[2], zixi_username: args[3],
        oat_enc: args[4], oat_expires_at: args[5], created_at: args[6], expires_at: args[7],
      });
      return [];
    }
    if (/^INSERT (OR IGNORE )?INTO donation_records/i.test(s)) {
      inserted.push({ table: "donation_records", args });
      // PK = id（chitai 端用轉帳冪等鍵當 id）：重送撞 PK 時 OR IGNORE → 0 列
      if (donationRecords.some((r) => r.id === args[0])) return [];
      donationRecords.push({
        id: args[0], user_id: args[1], donor_name: args[2], amount: args[3],
        token: "YJC", message: args[4], tx_hash: args[5], status: "confirmed",
      });
      return [];
    }
    if (/^UPDATE donation_goals SET current = MIN\(goal, current \+ \?\)/i.test(s)) {
      const g = goalRows.find((r) => Number(r.user_id) === Number(args[2]));
      if (g) g.current = Math.min(Number(g.goal), Number(g.current) + Number(args[0]));
      return [];
    }
    throw new Error("fakeDb 未實作的 SQL: " + s);
  }

  const db = {
    rows: users,
    donorSessions,
    donationRecords,
    inserted,
    deleted,
    goalRows,
    prepare(sql: string) {
      let args: any[] = [];
      const stmt = {
        bind(...a: any[]) { args = a; return stmt; },
        async first<T = any>(): Promise<T | null> {
          return (runSql(sql, args)[0] ?? null) as T | null;
        },
        async run() {
          const m = /^INSERT OR IGNORE INTO donation_records/i.test(sql.replace(/\s+/g, " ").trim());
          if (m) {
            const existed = donationRecords.some((r) => r.id === args[0]);
            runSql(sql, args);
            return { success: true, meta: { changes: existed ? 0 : 1 } };
          }
          runSql(sql, args);
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: any[]) {
      for (const st of stmts) await st.run();
      return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  return db;
}

/* ── 假的 fetch ───────────────────────────────────────────────────────────── */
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

function baseEnv(db: any, extra: Record<string, any> = {}) {
  return {
    DB: db,
    KV: { async get() { return null; }, async put() {}, async delete() {} },
    JWT_SECRET: "test-secret-0123456789abcdef0123456789",
    JWT_ISSUER: "zixi-ecosystem",
    JWT_AUDIENCE: "zixi-services",
    ENVIRONMENT: "test",
    ZIXI_EARTH_URL: "https://zixiearth.dpdns.org",
    ZIXI_CLIENT_ID: "livestream-dashboard",
    ZIXI_CLIENT_SECRET: "client-secret-not-real",
    ZIXI_INTERNAL_SERVICE_TOKEN: SVC_TOKEN,
    DONOR_SESSION_SECRET: DONOR_SECRET,
    ...extra,
  };
}

function cookiesOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const m = line.match(/^([^=]+)=([^;]*)/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * zixi 的授權頁是 SPA hash 路由（…/#/oauth?client_id=…）：
 * query 在 fragment 裡，new URL().searchParams 讀不到，
 * 要從 hash 內側再解析一次。
 */
function hashParams(href: string): URLSearchParams {
  const u = new URL(href);
  const h = u.hash.startsWith("#") ? u.hash.slice(1) : "";
  const qi = h.indexOf("?");
  return new URLSearchParams(qi >= 0 ? h.slice(qi + 1) : "");
}

/** authorize → callback → 拿到 donor cookie 的完整流程（happy path 工具） */
async function loginFlow(db: any, fetchFn: typeof fetch, creator: string) {
  const env = baseEnv(db);
  const res1 = await app.request(
    `/api/v1/zixi/donate/authorize?creator=${encodeURIComponent(creator)}&back=${encodeURIComponent(`/donate/${creator}`)}`,
    {}, env as any,
  );
  const stateCookies = cookiesOf(res1);
  const loc = res1.headers.get("location") || "";
  const state = hashParams(loc).get("state") || "";
  const res2 = await app.request(
    `/api/v1/zixi/donate/callback?code=authcode123&state=${encodeURIComponent(state)}`,
    { headers: { Cookie: `zixi_donate_state=${stateCookies["zixi_donate_state"]}` } },
    env as any,
  );
  return { res1, res2, stateCookies, donorCookie: cookiesOf(res2)["zixi_donor"] || "" };
}

async function main() {
  const users: Row[] = [
    { id: 2, username: "thumb2086", name: "創作者A", zixi_user_id: "555" },
    { id: 3, username: "nolink", name: "沒連結", zixi_user_id: null },
    { id: 4, username: "zzz", name: "別人", zixi_user_id: "999" },
  ];

  const realFetch = globalThis.fetch;

  console.log("--- 0. oat 加密單元 ---");
  {
    const enc = await encryptOat(OAT, DONOR_SECRET);
    check("加密結果是 v1:… 格式且不含明文", enc.startsWith("v1:") && !enc.includes(OAT), enc.slice(0, 12));
    const dec = await decryptOat(enc, DONOR_SECRET);
    check("同一 secret 解得回明文", dec === OAT);
    let threw = false;
    try { await decryptOat(enc, "wrong-secret-aaaaaaaaaaaaaaaaaaaaa"); } catch { threw = true; }
    check("錯的 secret 解不開（AES-GCM tag 驗證）", threw);
    const enc2 = await encryptOat(OAT, DONOR_SECRET);
    check("同一明文兩次加密 iv 不同（密文不同）", enc !== enc2);
  }

  console.log("\n--- 1. authorize ---");
  {
    const db = fakeDb(users);
    const f = fakeFetch(() => ({ json: {} }));
    globalThis.fetch = f.fn;
    try {
      const res = await app.request(
        `/api/v1/zixi/donate/authorize?creator=thumb2086&back=${encodeURIComponent("/donate/thumb2086")}`,
        {}, baseEnv(db) as any,
      );
      check("已連結 creator → 302", res.status === 302);
      const loc = res.headers.get("location") || "";
      check("導向 zixi #/oauth 授權頁", loc.startsWith("https://zixiearth.dpdns.org/#/oauth?"), loc);
      const hp = hashParams(loc);
      check("client_id 正確", hp.get("client_id") === "livestream-dashboard", hp.toString());
      check("redirect_uri 是斗內 callback（已註冊的新路徑）",
        hp.get("redirect_uri") === DONATE_REDIRECT_URI, hp.get("redirect_uri") || "");
      check("response_type=code", hp.get("response_type") === "code");
      check("state 非空", !!hp.get("state"));
      const sc = cookiesOf(res)["zixi_donate_state"] || "";
      check("state cookie 已設", !!sc);
      check("state cookie HttpOnly+Secure+Lax",
        (res.headers.getSetCookie?.()[0] || "").includes("HttpOnly")
        && (res.headers.getSetCookie?.()[0] || "").includes("Secure")
        && (res.headers.getSetCookie?.()[0] || "").includes("SameSite=Lax"),
        res.headers.getSetCookie?.()[0]);

      const res2 = await app.request(
        `/api/v1/zixi/donate/authorize?creator=nolink&back=${encodeURIComponent("/donate/nolink")}`,
        {}, baseEnv(db) as any,
      );
      check("未連結 creator → 導回斗內頁帶 creator_not_linked",
        (res2.headers.get("location") || "").includes("donate_error=creator_not_linked"),
        res2.headers.get("location") || "");

      const res3 = await app.request(
        `/api/v1/zixi/donate/authorize?creator=ghost&back=${encodeURIComponent("/donate/ghost")}`,
        {}, baseEnv(db) as any,
      );
      check("不存在的 creator → creator_not_found",
        (res3.headers.get("location") || "").includes("donate_error=creator_not_found"));

      // back 不合法（跨站）→ fallback 到 /donate/<creator>，不開放外站
      const res4 = await app.request(
        `/api/v1/zixi/donate/authorize?creator=thumb2086&back=${encodeURIComponent("https://evil.example.com/x")}`,
        {}, baseEnv(db) as any,
      );
      const loc4 = res4.headers.get("location") || "";
      const sc4raw = cookiesOf(res4)["zixi_donate_state"] || "";
      // Set-Cookie 的值是 URL-encoded（%3D 等）；Hono getCookie 讀時會自動 decode
      const sc4 = decodeURIComponent(sc4raw);
      const payload4 = JSON.parse(atob(sc4.split(".")[0]));
      check("非法 back → 仍導 zixi（不導去 evil.example.com）",
        loc4.startsWith("https://zixiearth.dpdns.org/#/oauth?") && !loc4.includes("evil.example.com"), loc4);
      check("非法 back → state 落地為 fallback /donate/thumb2086",
        payload4.back === "/donate/thumb2086", JSON.stringify(payload4));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("\n--- 2. callback：換 token、建 session、oat 加密落地 ---");
  let donorCookie = "";
  let sessionId = "";
  {
    const db = fakeDb(users);
    const usedCodes = new Set<string>();
    const f = fakeFetch((url, init) => {
      // 模擬 zixi 端的 code 一次性（原子 consume）：重放的 code 換不到 token。
      if (url.endsWith("/api/oauth/token")) {
        const code = String(JSON.parse(String(init.body || "{}")).code || "");
        if (usedCodes.has(code)) return { status: 400, json: { error: "invalid_grant: code 已用過" } };
        usedCodes.add(code);
        return { json: { access_token: OAT, token_type: "Bearer", expires_in: 2592000 } };
      }
      if (url.endsWith("/api/oauth/userinfo")) return { json: { sub: 777, username: "qa_donor" } };
      return { status: 404, json: { error: "not_found" } };
    });
    globalThis.fetch = f.fn;
    try {
      const flow = await loginFlow(db, f.fn, "thumb2086");
      check("authorize → 302", flow.res1.status === 302);
      check("callback → 302 回斗內頁",
        flow.res2.status === 302 && (flow.res2.headers.get("location") || "") === "https://www.zixilive.dpdns.org/donate/thumb2086",
        flow.res2.headers.get("location") || "");

      const tokenCall = f.calls.find((c) => c.url.endsWith("/api/oauth/token"));
      check("token 交換帶 code 與 client 憑證與 redirect_uri",
        tokenCall?.body?.code === "authcode123"
        && tokenCall?.body?.client_id === "livestream-dashboard"
        && tokenCall?.body?.client_secret === "client-secret-not-real"
        && tokenCall?.body?.redirect_uri === DONATE_REDIRECT_URI,
        JSON.stringify(tokenCall?.body));
      const infoCall = f.calls.find((c) => c.url.endsWith("/api/oauth/userinfo"));
      check("userinfo 帶 Bearer oat", infoCall?.headers["authorization"] === `Bearer ${OAT}`);

      const ins = db.inserted.find((i) => i.table === "donor_sessions");
      check("session 綁 creator_user_id=2", ins?.args[1] === 2, JSON.stringify(ins?.args?.[1]));
      check("session 存 zixi_sub=777 與名稱", ins?.args[2] === "777" && ins?.args[3] === "qa_donor");
      check("oat 加密落地（無明文 oat）", String(ins?.args[4]).startsWith("v1:") && !String(ins?.args[4]).includes(OAT));
      const dec = await decryptOat(String(ins?.args[4]), DONOR_SECRET);
      check("加密值解回正確的 oat", dec === OAT);
      check("expires 對齊 30 天（expires_in 秒）",
        Number(ins?.args[7]) - Number(ins?.args[6]) === 2592000 * 1000,
        `${ins?.args[7]} - ${ins?.args[6]}`);

      donorCookie = flow.donorCookie;
      check("donor cookie 已設（id.sig）", /^\w{8}-\w{4}-\w{4}-\w{4}-\w{12}\.[0-9a-f]{64}$/.test(donorCookie), donorCookie.slice(0, 20));
      sessionId = donorCookie.split(".")[0];
      const delSub = db.deleted.find((d) => d.table === "donor_sessions_by_sub");
      check("同 zixi_sub 的舊 session 被清（單一活躍 session）", !!delSub && String(delSub.args[0]) === "777");

      // 重放同一組 (cookie, state, code)：state cookie 在瀏覽器端已被 callback 刪除，
      // 這裡模擬截獲舊 cookie 的攻擊者。縱深防禦由 zixi 端的 code 一次性提供：
      // 重放會在 token 交換失敗，不會建立第二個 session。
      const replay = await app.request(
        `/api/v1/zixi/donate/callback?code=authcode123&state=${encodeURIComponent(hashParams(flow.res1.headers.get("location") || "").get("state") || "")}`,
        { headers: { Cookie: `zixi_donate_state=${flow.stateCookies["zixi_donate_state"]}` } },
        baseEnv(db) as any,
      );
      check("重放被 zixi code 一次性擋下（token_exchange_failed，無第二個 session）",
        (replay.headers.get("location") || "").includes("donate_error=token_exchange_failed"),
        replay.headers.get("location") || "");
      check("重放後 donor_sessions 只有一列", db.donorSessions.length === 1,
        String(db.donorSessions.length));

      // state 比對：cookie 的 n 與 query 的 state 不同
      const mismatch = await app.request(
        `/api/v1/zixi/donate/callback?code=x&state=not-the-state`,
        { headers: { Cookie: `zixi_donate_state=${flow.stateCookies["zixi_donate_state"]}` } },
        baseEnv(db) as any,
      );
      check("query state ≠ cookie state → invalid_state",
        (mismatch.headers.get("location") || "").includes("donate_error=invalid_state"));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("\n--- 3. summary ---");
  {
    const db = fakeDb(users);
    const f = fakeFetch((url) => {
      if (url.endsWith("/api/oauth/balance")) {
        return { json: { sub: 777, username: "qa_donor", balances: { ZXC: "100", YJC: "9.05" } } };
      }
      return { status: 404, json: {} };
    });
    globalThis.fetch = f.fn;
    try {
      const noCookie = await app.request("/api/v1/zixi-donations", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "summary" }),
      }, baseEnv(db) as any);
      check("無 cookie → 401 DONOR_NOT_LOGGED_IN", noCookie.status === 401 && (await noCookie.json()).error === "DONOR_NOT_LOGGED_IN");

      // 先建一個 session（借用 callback 流程的 db 形狀）：直接 INSERT 假列最快
      const enc = await encryptOat(OAT, DONOR_SECRET);
      await db.batch([
        db.prepare("INSERT INTO donor_sessions (id, creator_user_id, zixi_sub, zixi_username, oat_enc, oat_expires_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .bind("sess-1", 2, "777", "qa_donor", enc, Date.now() + 86400e3, Date.now(), Date.now() + 86400e3),
      ]);
      const signed = `${"sess-1"}.${await (async () => {
        // 用同一套推導算簽名：走 API 的 logout 不行（會刪列），所以這裡重算
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${DONOR_SECRET}:session-sig`));
        const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("sess-1"));
        return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
      })()}`;

      const good = await app.request("/api/v1/zixi-donations", {
        method: "POST", headers: { "Content-Type": "application/json", Cookie: `zixi_donor=${signed}` },
        body: JSON.stringify({ action: "summary" }),
      }, baseEnv(db) as any);
      const goodJson = await good.json();
      check("帶 cookie → 200，回名稱與 YJC 餘額",
        good.status === 200 && goodJson?.data?.name === "qa_donor" && goodJson?.data?.yjcBalance === 9.05,
        JSON.stringify(goodJson));

      const balCall = f.calls.find((c) => c.url.endsWith("/api/oauth/balance"));
      check("餘額走 zixi /api/oauth/balance（Bearer oat）",
        balCall?.headers["authorization"] === `Bearer ${OAT}`);

      // zixi 端 401 → ZIXI_TOKEN_EXPIRED
      const f2 = fakeFetch(() => ({ status: 401, json: { error: "invalid_token: 過期" } }));
      globalThis.fetch = f2.fn;
      const expired = await app.request("/api/v1/zixi-donations", {
        method: "POST", headers: { "Content-Type": "application/json", Cookie: `zixi_donor=${signed}` },
        body: JSON.stringify({ action: "summary" }),
      }, baseEnv(db) as any);
      check("zixi oat 失效 → 401 ZIXI_TOKEN_EXPIRED",
        expired.status === 401 && (await expired.json()).error === "ZIXI_TOKEN_EXPIRED");

      // cookie 簽名竄改
      const tampered = signed.slice(0, -2) + (signed.endsWith("00") ? "11" : "00");
      const bad = await app.request("/api/v1/zixi-donations", {
        method: "POST", headers: { "Content-Type": "application/json", Cookie: `zixi_donor=${tampered}` },
        body: JSON.stringify({ action: "summary" }),
      }, baseEnv(db) as any);
      check("cookie 簽名竄改 → 401", bad.status === 401);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("\n--- 4. donate ---");
  {
    const db = fakeDb(users);
    const f = fakeFetch((url) => {
      if (url.endsWith("/api/internal/balance/p2p-transfer")) {
        return { json: { ok: true, sentMicro: 1_000_000, feeMicro: 50_000, receivedMicro: 950_000 } };
      }
      return { status: 404, json: {} };
    });
    globalThis.fetch = f.fn;
    try {
      const enc = await encryptOat(OAT, DONOR_SECRET);
      const exp = Date.now() + 86400e3;
      await db.batch([
        db.prepare("INSERT INTO donor_sessions (id, creator_user_id, zixi_sub, zixi_username, oat_enc, oat_expires_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .bind("sess-d1", 2, "777", "qa_donor", enc, exp, Date.now(), exp),
      ]);
      const key = await (async () => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${DONOR_SECRET}:session-sig`));
        const k = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("sess-d1"));
        return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
      })();
      const cookie = `zixi_donor=sess-d1.${key}`;
      const post = (body: any, c = cookie) => app.request("/api/v1/zixi-donations", {
        method: "POST", headers: { "Content-Type": "application/json", Cookie: c },
        body: JSON.stringify(body),
      }, baseEnv(db) as any);

      // 金額驗證
      for (const bad of [0, -1, 1.5, "10"]) {
        const r = await post({ action: "donate", amountYjc: bad });
        check(`非法金額 ${JSON.stringify(bad)} → 400`, r.status === 400 && (await r.json()).error === "INVALID_AMOUNT");
      }

      // 冪等鍵格式
      const r2 = await post({ action: "donate", amountYjc: 1, idempotencyKey: "壞_key!" });
      check("非法 idempotencyKey → 400", r2.status === 400 && (await r2.json()).error === "INVALID_IDEMPOTENCY_KEY");

      // 成功：收款人由 session 綁定（body 惡意指定 creator 無效）
      // 目標進度列要先存在（第一次斗內就會加 current）
      db.goalRows.push({ user_id: 2, current: 0, goal: 100 });
      const ok1 = await post({ action: "donate", amountYjc: 1, message: "加油！", idempotencyKey: "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee", creator: "zzz", toUserId: 4 });
      const j1 = await ok1.json();
      check("斗內成功 → 200，回實收/費用", ok1.status === 200 && j1?.data?.receivedYjc === 0.95 && j1?.data?.feeYjc === 0.05, JSON.stringify(j1));

      const tCall = f.calls.find((c) => c.url.endsWith("/api/internal/balance/p2p-transfer"));
      check("p2p 呼叫帶服務權杖與 Bearer oat",
        tCall?.headers["x-service-token"] === SVC_TOKEN && tCall?.headers["authorization"] === `Bearer ${OAT}`);
      check("toUserId 由 session 綁定的 creator（=555），body 惡意值被忽略",
        tCall?.body?.toUserId === 555, JSON.stringify(tCall?.body));
      check("amountMicro = YJC × 1e6", tCall?.body?.amountMicro === 1_000_000);
      check("冪等鍵綁 session：cl-don:<session>:<clientKey>",
        tCall?.body?.idempotencyKey === "cl-don:sess-d1:aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        tCall?.body?.idempotencyKey);
      check("reason 標示來源（斗內者名稱）", String(tCall?.body?.reason || "").includes("qa_donor"));

      const rec = db.inserted.find((i) => i.table === "donation_records");
      check("donation_records 寫到 creator_user_id=2", rec?.args[1] === 2);
      check("斗內者名稱 = session 名稱（不收前端）", rec?.args[2] === "qa_donor");
      check("金額 1 YJC、token=YJC、confirmed、tx_hash=冪等鍵",
        rec?.args[3] === 1 && rec?.args[5] === "cl-don:sess-d1:aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee");
      check("留言寫入", rec?.args[4] === "加油！");
      check("紀錄 id = 冪等鍵（重送時 OR IGNORE 撞 PK）",
        rec?.args[0] === "cl-don:sess-d1:aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee");

      // ★ 同 key 重送：zixi 回相同成功結果，chitai 不得重複寫紀錄／重複加目標進度
      const goalAfterFirst = db.goalRows[0].current;
      check("第一次斗內 → 目標進度 +1", goalAfterFirst === 1, String(goalAfterFirst));
      const retry = await post({ action: "donate", amountYjc: 1, message: "加油！", idempotencyKey: "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
      check("同 key 重送 → 200 相同結果（zixi 冪等）", retry.status === 200);
      check("同 key 重送 → donation_records 仍只有一列",
        db.donationRecords.filter((r) => r.tx_hash === "cl-don:sess-d1:aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee").length === 1,
        String(db.donationRecords.length));
      check("同 key 重送 → 目標進度只加一次（current 仍=1）",
        db.goalRows[0].current === 1, String(db.goalRows[0].current));

      // zixi 餘額不足對映
      const f2 = fakeFetch(() => ({ status: 400, json: { error: "INSUFFICIENT_WALLET_BALANCE", message: "不足" } }));
      globalThis.fetch = f2.fn;
      const r3 = await post({ action: "donate", amountYjc: 1, idempotencyKey: "cccc1111-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
      check("zixi 餘額不足 → 400 BALANCE_INSUFFICIENT",
        r3.status === 400 && (await r3.json()).error === "BALANCE_INSUFFICIENT");

      // zixi 端收款人不存在
      const f3 = fakeFetch(() => ({ status: 404, json: { error: "USER_NOT_FOUND" } }));
      globalThis.fetch = f3.fn;
      const r4 = await post({ action: "donate", amountYjc: 1, idempotencyKey: "dddd1111-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
      check("zixi USER_NOT_FOUND → 400 CREATOR_NOT_LINKED",
        r4.status === 400 && (await r4.json()).error === "CREATOR_NOT_LINKED");

      // creator 事後解除連結
      users[0].zixi_user_id = null;
      const f4 = fakeFetch(() => ({ json: { ok: true } }));
      globalThis.fetch = f4.fn;
      const r5 = await post({ action: "donate", amountYjc: 1, idempotencyKey: "eeee1111-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
      check("creator 解除連結 → 400 CREATOR_NOT_LINKED（不打 zixi）",
        r5.status === 400 && (await r5.json()).error === "CREATOR_NOT_LINKED"
        && !f4.calls.some((c) => c.url.includes("p2p-transfer")));
      users[0].zixi_user_id = "555";
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("\n--- 5. logout ---");
  {
    const db = fakeDb(users);
    const enc = await encryptOat(OAT, DONOR_SECRET);
    const exp = Date.now() + 86400e3;
    await db.batch([
      db.prepare("INSERT INTO donor_sessions (id, creator_user_id, zixi_sub, zixi_username, oat_enc, oat_expires_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind("sess-x", 2, "777", "qa_donor", enc, exp, Date.now(), exp),
    ]);
    const key = await (async () => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${DONOR_SECRET}:session-sig`));
      const k = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("sess-x"));
      return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
    })();
    const res = await app.request("/api/v1/zixi-donations", {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: `zixi_donor=sess-x.${key}` },
      body: JSON.stringify({ action: "logout" }),
    }, baseEnv(db) as any);
    check("logout → 200", res.status === 200);
    check("session 列已刪", db.donorSessions.length === 0);
    const sc = (res.headers.getSetCookie?.() || []).join(" | ");
    check("donor cookie 被清（Max-Age=0）", /zixi_donor=;\s*Max-Age=0|zixi_donor=; Expires=Thu, 01 Jan 1970/.test(sc), sc);
  }

  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURES`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("測試程序崩潰：", e);
  process.exit(1);
});
