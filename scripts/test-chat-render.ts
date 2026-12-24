/**
 * 聊天室疊加層（T-27）的顯示邏輯測試。
 *
 * 驗 src/lib/chat-render.ts：徽章／表情／身分組顏色／訊息切段。
 *
 * 用法：node_modules\.bin\jiti.cmd scripts\test-chat-render.ts
 */
import "./_boot";
import {
  chatBadgeClass,
  chatNameColor,
  chatRoleLabel,
  normalizeChatBadges,
  normalizeChatEmotes,
  normalizeChatRole,
  splitChatMessage,
  twitchEmoteUrl,
} from "@/lib/chat-render";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!ok) failures++;
}
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

/* ── 徽章 ───────────────────────────────────────────────── */
eq("徽章：JSON 字串", normalizeChatBadges('[{"id":"moderator","label":"管理"}]'), [{ id: "moderator", label: "管理" }]);
eq("徽章：缺 label → 用 id", normalizeChatBadges([{ id: "vip" }]), [{ id: "vip", label: "vip" }]);
eq("徽章：壞資料 → 空陣列", normalizeChatBadges("not json"), []);
eq("徽章：最多 6 個", normalizeChatBadges(Array.from({ length: 9 }, (_, i) => ({ id: `b${i}` }))).length, 6);

/* ── 表情 ───────────────────────────────────────────────── */
eq(
  "表情：合法範圍排序",
  normalizeChatEmotes([
    { id: "2", name: "b", start: 6, end: 7 },
    { id: "1", name: "a", start: 0, end: 2 },
  ]),
  [
    { id: "1", name: "a", start: 0, end: 2 },
    { id: "2", name: "b", start: 6, end: 7 },
  ],
);
eq("表情：end < start 丟棄", normalizeChatEmotes([{ id: "x", name: "x", start: 5, end: 2 }]), []);
eq("表情：非整數丟棄", normalizeChatEmotes([{ id: "x", name: "x", start: 1.5, end: 2 }]), []);

/* ── 訊息切段 ───────────────────────────────────────────── */
const text = "hi Kappa yo";
eq(
  "切段：文字／表情／文字",
  splitChatMessage(text, [{ id: "25", name: "Kappa", start: 3, end: 7 }]),
  [
    { type: "text", text: "hi " },
    { type: "emote", text: "Kappa", id: "25" },
    { type: "text", text: " yo" },
  ],
);
eq(
  "切段：重疊範圍跳過",
  splitChatMessage(text, [
    { id: "a", name: "a", start: 3, end: 7 },
    { id: "b", name: "b", start: 5, end: 9 },
  ]).filter((s) => s.type === "emote").length,
  1,
);
eq(
  "切段：超出範圍跳過",
  splitChatMessage(text, [{ id: "a", name: "a", start: 3, end: 99 }]),
  [{ type: "text", text }],
);
eq("切段：沒有表情 → 原文", splitChatMessage(text, []), [{ type: "text", text }]);

/* ── 身分組與顏色 ───────────────────────────────────────── */
eq("角色：owner", normalizeChatRole("owner"), "owner");
eq("角色：未知 → viewer", normalizeChatRole("god"), "viewer");
eq("角色：isOwner 優先", normalizeChatRole("viewer", true), "owner");
eq("角色標籤：管理", chatRoleLabel("moderator"), "管理");
eq("顏色：平台色優先", chatNameColor({ userName: "A", color: "#123456", role: "moderator" }), "#123456");
eq("顏色：身分組色", chatNameColor({ userName: "A", role: "moderator" }), "#34d399");
eq("顏色：關閉身分組色 → 雜湊色", chatNameColor({ userName: "A", role: "moderator" }, false), chatNameColor({ userName: "A" }));
eq("顏色：非法平台色被忽略", chatNameColor({ userName: "A", color: "red", role: "vip" }), "#f472b6");

/* ── 其他 ──────────────────────────────────────────────── */
eq("Twitch 表情 URL", twitchEmoteUrl("25"), "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0");
eq("Twitch 表情 URL：編碼 id", twitchEmoteUrl("a/b"), "https://static-cdn.jtvnw.net/emoticons/v2/a%2Fb/default/dark/2.0");
eq("徽章 class：一般", chatBadgeClass("moderator"), "ovl-badge ovl-badge-moderator");
eq("徽章 class：去除危險字元", chatBadgeClass('x" onclick="'), "ovl-badge ovl-badge-xonclick");

console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exit(failures === 0 ? 0 : 1);
