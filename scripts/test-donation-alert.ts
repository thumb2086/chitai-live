/**
 * 斗內通知（T-26）的設定收斂與樣板展開測試。
 *
 * 不打網路、不動資料庫：只驗 src/lib/donation-alert.ts 這個
 * dashboard 與 overlay 共用的純邏輯。
 *
 * 用法：node_modules\.bin\jiti.cmd scripts\test-donation-alert.ts
 */
import "./_boot";
import {
  DEFAULT_DONATION_ALERT_SETTINGS,
  formatAlertAmount,
  formatAlertMessage,
  normalizeDonationAlertSettings,
  passesAlertThreshold,
  renderAlertTemplate,
} from "@/lib/donation-alert";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!ok) failures++;
}
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

/* ── 預設值要等於改版前行為 ─────────────────────────────────── */
const d = normalizeDonationAlertSettings(undefined);
eq("空設定 → 預設值", d, DEFAULT_DONATION_ALERT_SETTINGS);
eq("預設最低金額 0", d.minAmount, 0);
eq("預設金額類型 fixed", d.amountType, "fixed");
eq("預設訊息樣板 {message}", d.messageTemplate, "{message}");

/* ── 壞值收斂 ─────────────────────────────────────────────── */
const bad = normalizeDonationAlertSettings({
  backgroundColor: "url(javascript:alert(1))",
  accentColor: "#12",
  textColor: "#AbCdEf",
  duration: 999,
  borderRadius: -10,
  minAmount: -5,
  amountType: "hacked",
  fontSize: "巨大",
  messageTemplate: "x".repeat(400),
});
check("非法背景色 → 預設", bad.backgroundColor === DEFAULT_DONATION_ALERT_SETTINGS.backgroundColor);
check("非法強調色 → 預設", bad.accentColor === DEFAULT_DONATION_ALERT_SETTINGS.accentColor);
check("合法 hex 大小寫保留", bad.textColor === "#AbCdEf");
eq("duration 夾在 30", bad.duration, 30);
eq("borderRadius 夾在 0", bad.borderRadius, 0);
eq("minAmount 夾在 0", bad.minAmount, 0);
eq("非法 amountType → fixed", bad.amountType, "fixed");
eq("非法字級 → medium", bad.fontSize, "medium");
eq("樣板長度上限 300", bad.messageTemplate.length, 300);

/* ── 樣板展開 ─────────────────────────────────────────────── */
eq(
  "已知變數全部替換",
  renderAlertTemplate("{donor} 給了 {amount} {token}：{message}（{pct}%）", {
    donor: "小美", amount: "300", token: "ZXC", message: "加油", pct: "30",
  }),
  "小美 給了 300 ZXC：加油（30%）",
);
eq("未知變數原樣保留", renderAlertTemplate("{donor} {unknown}", { donor: "小美" }), "小美 {unknown}");
eq("空樣板 → 空字串", renderAlertTemplate("", { donor: "小美" }), "");
eq("重複變數全部替換", renderAlertTemplate("{donor}/{donor}", { donor: "A" }), "A/A");

/* ── 金額顯示 ─────────────────────────────────────────────── */
const donation = { donorName: "小美", amount: 300, token: "ZXC", message: "加油" };
const fixed = normalizeDonationAlertSettings({ amountType: "fixed" });
eq("固定金額", formatAlertAmount(fixed, donation, 1000), "300 ZXC");

const pct = normalizeDonationAlertSettings({ amountType: "percentage" });
eq("百分比（有目標）", formatAlertAmount(pct, donation, 1000), "300 ZXC（30%）");
eq("百分比（無目標 → 退回固定）", formatAlertAmount(pct, donation, null), "300 ZXC");

const custom = normalizeDonationAlertSettings({ amountType: "custom", customAmountText: "贊助 {amount} {token}（{pct}%）" });
eq("自訂格式", formatAlertAmount(custom, donation, 1000), "贊助 300 ZXC（30%）");
eq(
  "自訂格式空字串 → 退回固定",
  formatAlertAmount(normalizeDonationAlertSettings({ amountType: "custom", customAmountText: "  " }), donation, 1000),
  "300 ZXC",
);
eq("字串金額（D1 numeric）", formatAlertAmount(fixed, { amount: "1200", token: "YJC" }), "1,200 YJC");
eq("非數字金額視為 0", formatAlertAmount(fixed, { amount: "abc", token: "ZXC" }), "0 ZXC");

/* ── 訊息 ───────────────────────────────────────────────── */
eq("有留言 → 留言", formatAlertMessage(fixed, donation, 1000), "加油");
eq("沒留言 → 感謝贊助", formatAlertMessage(fixed, { amount: 300 }, 1000), "感謝贊助！");
eq(
  "樣板可用 {donor} 與 {pct}",
  formatAlertMessage(normalizeDonationAlertSettings({ messageTemplate: "{donor} 達成 {pct}%" }), donation, 1000),
  "小美 達成 30%",
);

/* ── 最低金額 ───────────────────────────────────────────── */
const min = normalizeDonationAlertSettings({ minAmount: 500 });
check("300 < 500 → 不彈", !passesAlertThreshold(min, donation));
check("500 = 500 → 彈", passesAlertThreshold(min, { amount: 500 }));
check("minAmount 0 → 一律彈", passesAlertThreshold(normalizeDonationAlertSettings({ minAmount: 0 }), { amount: 1 }));

console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exit(failures === 0 ? 0 : 1);
