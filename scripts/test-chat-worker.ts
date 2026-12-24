/**
 * 聊天匯入 Worker 的解析與慢速模式判斷測試。
 *
 * 驗：
 *   · Twitch IRC tags → 身分組／顏色／徽章／表情
 *   · 表情範圍的邊界（重疊、超出、非數字）
 *   · 慢速模式的核心判斷（apps/api/src/slow-mode.ts）
 *
 * 用法：node_modules\.bin\jiti.cmd scripts\test-chat-worker.ts
 */
import { parsePrivmsg, twitchBadges, twitchEmotes, twitchRole } from "../apps/chat-worker/src/twitch";
import { slowModeDecision } from "../apps/api/src/slow-mode";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!ok) failures++;
}
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

/* ── Twitch IRC 解析 ────────────────────────────────────── */
const line =
  "@badge-info=subscriber/18;badges=broadcaster/1,subscriber/12;color=#FF0000;display-name=TestUser;" +
  "emotes=25:6-10;id=abc-123;mod=1;room-id=111;subscriber=1;tmi-sent-ts=1700000000000;user-id=222 " +
  ":testuser!testuser@testuser.tmi.twitch.tv PRIVMSG #testchannel :hello Kappa world";
const parsed = parsePrivmsg(line);
check("解析 PRIVMSG 成功", parsed !== null);
eq("頻道", parsed?.channel, "testchannel");
eq("顯示名稱", parsed?.message.user, "TestUser");
eq("訊息 id", parsed?.message.id, "abc-123");
eq("時間", parsed?.message.at, "2023-11-14T22:13:20.000Z");
eq("顏色", parsed?.message.color, "#FF0000");
eq("身分組：主播優先", parsed?.message.role, "owner");
eq(
  "徽章",
  parsed?.message.badges,
  [
    { id: "broadcaster", label: "主播" },
    { id: "subscriber", label: "訂閱" },
  ],
);
eq("表情", parsed?.message.emotes, [{ id: "25", name: "Kappa", start: 6, end: 10 }]);

const modLine =
  "@badges=moderator/1;color=#00FF00;display-name=Mod;id=m1;mod=1;tmi-sent-ts=1700000000000 :mod!mod@mod.tmi.twitch.tv PRIVMSG #c :hi";
eq("身分組：管理", parsePrivmsg(modLine)?.message.role, "moderator");

const subLine =
  "@badges=subscriber/6;display-name=Sub;id=s1;subscriber=1;tmi-sent-ts=1700000000000 :sub!sub@sub.tmi.twitch.tv PRIVMSG #c :hi";
eq("身分組：訂閱", parsePrivmsg(subLine)?.message.role, "subscriber");

const plain = parsePrivmsg(":someone!someone@someone.tmi.twitch.tv PRIVMSG #channel :hello there");
check("無 tags 也能解析", plain !== null);
eq("無 tags：顯示名稱退回登入名", plain?.message.user, "someone");
eq("無 tags：身分組是觀眾", plain?.message.role, "viewer");
eq("無 tags：沒有徽章", plain?.message.badges, []);
check("無 tags：id 是組合鍵", String(plain?.message.id).startsWith("twitch:channel:someone:"));

eq("非 PRIVMSG → null", parsePrivmsg("@badges=x PING :tmi.twitch.tv"), null);
eq("空訊息 → null", parsePrivmsg(":a!a@a PRIVMSG #c :"), null);

/* ── 表情邊界 ───────────────────────────────────────────── */
eq("表情：超出長度 → 空", twitchEmotes("25:0-99", "hi"), []);
eq("表情：end < start → 空", twitchEmotes("25:5-2", "hello world"), []);
eq("表情：非數字 → 空", twitchEmotes("25:a-b", "hello"), []);
eq(
  "表情：多段",
  twitchEmotes("25:0-1,9-10", "Kappa hi Kappa"),
  [
    { id: "25", name: "Ka", start: 0, end: 1 },
    { id: "25", name: "Ka", start: 9, end: 10 },
  ],
);

/* ── 徽章與角色 ─────────────────────────────────────────── */
eq("徽章：未知 id 保留", twitchBadges("mystery/2"), [{ id: "mystery", label: "mystery" }]);
eq("徽章：空字串", twitchBadges(""), []);
eq("角色：VIP", twitchRole({}, [{ id: "vip", label: "VIP" }]), "vip");
eq("角色：一般觀眾", twitchRole({}, []), "viewer");

/* ── 慢速模式 ───────────────────────────────────────────── */
check("慢速 0 → 放行", !slowModeDecision(0, 1).blocked);
check("沒有上一則 → 放行", !slowModeDecision(10, null).blocked);
check("年齡不是數字 → 放行", !slowModeDecision(10, Number.NaN).blocked);
check("負年齡（時鐘歪掉）→ 放行", !slowModeDecision(10, -3).blocked);
check("剛好滿 10 秒 → 放行", !slowModeDecision(10, 10).blocked);
eq("5 秒前講過 → 再等 5 秒", slowModeDecision(10, 5).retryAfter, 5);
eq("0.2 秒前講過 → 無條件進位 10 秒", slowModeDecision(10, 0.2).retryAfter, 10);
eq("9.2 秒前講過 → 再等 1 秒", slowModeDecision(10, 9.2).retryAfter, 1);
check("被擋時有明確中文訊息", String(slowModeDecision(10, 5).message).includes("請再等 5 秒"));
check("被擋時 retryAfter 至少 1", (slowModeDecision(10, 9.9).retryAfter ?? 0) >= 1);

console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exit(failures === 0 ? 0 : 1);
