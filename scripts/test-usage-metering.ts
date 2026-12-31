// Node 24：node_modules\.bin\jiti.cmd scripts\test-usage-metering.ts
// 用記憶體 SQLite 執行用量模組的 SQL，會員路由直接交給 Hono，不載入環境檔。
import "./_boot";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mock } from "node:test";

// 專案沿用 Node 20 型別，測試在 Node 24 載入內建 SQLite。
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

async function main() {
  const db = new DatabaseSync(":memory:");
  const network = mock.method(globalThis, "fetch", async () => { throw new Error("用量測試禁止連外"); });
  try {
    mock.timers.enable({ apis: ["Date"], now: new Date(2024, 2, 31, 23, 59, 59, 999) });
    db.exec(`
      CREATE TABLE UsageEvent (id TEXT PRIMARY KEY, userId TEXT, metric TEXT, quantity REAL, note TEXT, createdAt TEXT);
      CREATE TABLE Subscription (userId TEXT PRIMARY KEY, planKey TEXT, billingMode TEXT, status TEXT, currentPeriodEnd TEXT);
    `);
    db.function("NOW", () => new Date().toISOString());
    // 保留原查詢條件與參數順序，只調整 PostgreSQL 的型別轉換與參數綁定。
    const execute = (sql: string, params: (string | number)[]) => {
      const values = Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value]));
      return db.prepare(sql.replace("::text", "")).all(values);
    };
    const database = await import("@/lib/db-http");
    mock.method(database, "query", execute);
    mock.method(database, "queryOne", (sql: string, params: (string | number)[]) => execute(sql, params)[0] ?? null);
    const { recordUsage, usedThisPeriod, checkQuota, quotaMessage } = await import("@/lib/usage");
    const { QUOTAS, effectivePlan } = await import("@/lib/plans");
    const user = "測試帳號";
    const metric = "caption_minutes";
    const total = () => usedThisPeriod(user, metric);
    const count = (): number => db.prepare("SELECT COUNT(*) AS n FROM UsageEvent").get().n;

    assert.equal(await total(), 0);
    await recordUsage(user, metric, 3.4);
    assert.equal(await total(), 3.4);
    await recordUsage(user, metric, 0);
    await recordUsage(user, metric, -1);
    assert.equal(count(), 1, "零與負數不得新增紀錄");
    await recordUsage(user, metric, 1e9);
    assert.equal(await total(), 100003.4, "單筆用量應限制在十萬以內");
    assert.equal((await checkQuota(user, metric, 1)).used, 100003.4);
    mock.timers.tick(1);
    assert.equal(await total(), 0, "跨月後應排除上月用量");
    assert.equal((await checkQuota(user, metric, 1)).used, 0, "跨月後不可沿用上月快取");
    await recordUsage(user, metric, 1 / 60);
    assert.equal((await checkQuota(user, metric, 0)).used, 0.0167, "一秒字幕應立即反映到快取");
    assert.equal(await total(), 0.0167, "月初第一毫秒的紀錄不可漏算");
    assert.equal(await usedThisPeriod(user, "ai_credits"), 0, "不同計量項目應分開累計");
    assert.equal(await usedThisPeriod("另一帳號", metric), 0);
    console.log("通過：用量精度、上限、跨月快取與帳號隔離");

    const limit = (plan: string, key: string) => QUOTAS[plan].find(q => q.metric === key)!.limit;
    const overlay = () => checkQuota(user, "overlay", 1);
    assert.equal((await overlay()).limit, limit("free", "overlay"));
    db.prepare("INSERT INTO Subscription (userId, planKey, status) VALUES (?, 'studio', 'pending')").run(user);
    assert.equal((await overlay()).limit, limit("free", "overlay"), "待付款仍適用免費額度");
    db.prepare("UPDATE Subscription SET status = 'active' WHERE userId = ?").run(user);
    assert.equal((await overlay()).limit, limit("studio", "overlay"), "生效後應立即更新額度");
    const ceiling = limit("studio", metric);
    await recordUsage(user, metric, ceiling - 0.0167);
    const blocked = await checkQuota(user, metric, 60);
    assert.deepEqual(blocked, { allowed: false, used: ceiling, limit: ceiling });
    assert.equal((await checkQuota(user, metric, 0)).allowed, true);
    const unknown = await checkQuota(user, "unknown", 1);
    assert(unknown.allowed && unknown.unmetered);
    const message = quotaMessage(metric, blocked, " 分鐘");
    assert(message.includes("字幕") && message.includes(`${ceiling}/${ceiling}`));
    assert.equal(effectivePlan({ planKey: "pro", status: "pending" }), "free");
    assert.equal(effectivePlan({ planKey: "pro", status: "active" }), "pro");
    assert.equal(effectivePlan({ planKey: "pro", status: "trialing" }), "pro");
    assert.equal(effectivePlan(null), "free");
    console.log("通過：方案生效、額度邊界與超額提示");

    const { default: app } = await import("../apps/api/src/index");
    const before = count();
    for (const path of ["/api/v1/membership", "/api/membership"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ _meta: "recordUsage", metric, quantity: 10 }),
      }, {});
      assert.equal(response.status, 401, `${path} 必須拒絕未登入寫入`);
      assert.equal((await response.json()).success, false);
      assert.equal(count(), before);
    }
    assert.equal(network.mock.callCount(), 0, "測試期間不得發出網路請求");
    console.log("通過：兩條會員路徑均拒絕未登入寫入，全程未呼叫外部服務");
  } finally {
    mock.restoreAll();
    mock.timers.reset();
    db.close();
  }
}

main().catch(error => {
  console.error("用量測試失敗", error);
  process.exitCode = 1;
});
