/**
 * 斗內通知設定的單一實作（T-26）。
 *
 * 為什麼要獨立成一個模組：設定同時被「dashboard 編輯器」與「OBS overlay」讀取，
 * 兩邊各自寫一份 normalize／樣板展開，遲早會漂移 ——
 * 編輯器預覽看得到、OBS 卻不生效，正是這種漂移最常見的症狀。
 *
 * 資料來源只有一個：API 的 feature_settings（feature_key = 'donation_alert'）。
 * minAmount 例外：它存在 user_settings.donation_min_amount，
 * 由 API 在讀取時合併進來，避免同一個值有兩份真值。
 */

/** 金額顯示方式：固定金額／佔斗內目標百分比／自訂格式。 */
export type DonationAmountType = "fixed" | "percentage" | "custom";

export interface DonationAlertSettings {
  position: string;
  duration: number;
  animation: string;
  backgroundColor: string;
  textColor: string;
  accentColor: string;
  fontSize: string;
  fontFamily: string;
  showAvatar: boolean;
  showAmount: boolean;
  showMessage: boolean;
  soundEnabled: boolean;
  soundUrl: string;
  borderRadius: number;
  shadowEnabled: boolean;
  /* ── T-26 新增 ── */
  /** 最低金額；低於此金額的斗內不彈通知（0 = 不限）。 */
  minAmount: number;
  amountType: DonationAmountType;
  /** 訊息列樣板，可用 {donor} {amount} {token} {message} {pct}。 */
  messageTemplate: string;
  /** amountType = custom 時的金額樣板，可用 {amount} {token} {pct}。 */
  customAmountText: string;
  /** 「測試通知」按鈕要顯示的訊息。 */
  testMessage: string;
}

/**
 * 預設值刻意等於 T-26 之前的行為：
 *   · minAmount 0 → 所有斗內都彈
 *   · amountType fixed → 金額顯示「300 ZXC」
 *   · messageTemplate {message} → 有留言顯示留言、沒留言顯示「感謝贊助！」
 * 舊帳號沒有這些欄位，normalize 之後仍與改版前一致。
 */
export const DEFAULT_DONATION_ALERT_SETTINGS: DonationAlertSettings = {
  position: "top-center",
  duration: 6,
  animation: "slide",
  backgroundColor: "#1a1a2e",
  textColor: "#ffffff",
  accentColor: "#fcc025",
  fontSize: "medium",
  fontFamily: "system",
  showAvatar: true,
  showAmount: true,
  showMessage: true,
  soundEnabled: true,
  soundUrl: "",
  borderRadius: 12,
  shadowEnabled: true,
  minAmount: 0,
  amountType: "fixed",
  messageTemplate: "{message}",
  customAmountText: "{amount} {token}",
  testMessage: "這是一則測試通知",
};

export const POSITION_OPTIONS = [
  { value: "top-center", label: "頂部置中" },
  { value: "bottom-center", label: "底部置中" },
  { value: "top-right", label: "右上角" },
  { value: "top-left", label: "左上角" },
];

export const ANIMATION_OPTIONS = [
  { value: "slide", label: "滑入" },
  { value: "fade", label: "淡入" },
  { value: "pop", label: "彈出" },
  { value: "bounce", label: "彈跳" },
];

export const FONT_SIZE_OPTIONS = [
  { value: "small", label: "小" },
  { value: "medium", label: "中" },
  { value: "large", label: "大" },
];

export const FONT_FAMILY_OPTIONS = [
  { value: "system", label: "系統預設" },
  { value: "rounded", label: "圓體" },
  { value: "mono", label: "等寬字體" },
];

export const AMOUNT_TYPE_OPTIONS: { value: DonationAmountType; label: string; hint: string }[] = [
  { value: "fixed", label: "固定金額", hint: "顯示「300 ZXC」" },
  { value: "percentage", label: "百分比", hint: "顯示「300 ZXC（30%）」，以第一個斗內目標為分母" },
  { value: "custom", label: "自訂格式", hint: "用下方格式字串，可用 {amount} {token} {pct}" },
];

/** 模板變數縮短成安全長度：overlay 會被大量斗內餵入，長字串不該拖垮畫面。 */
function clip(value: unknown, max: number): string {
  return String(value ?? "").slice(0, max);
}

/**
 * 把 API 回來的任意值收斂成安全設定。
 * 顏色只接受 6 位 hex、數字夾在範圍內 —— 這些值最後會進 inline style，
 * 不能讓任意字串（例如 url(...)）進到 CSS。
 */
export function normalizeDonationAlertSettings(raw: unknown): DonationAlertSettings {
  const d = DEFAULT_DONATION_ALERT_SETTINGS;
  if (!raw || typeof raw !== "object") return { ...d };
  const r = raw as Record<string, unknown>;
  const hex = (v: unknown, fallback: string) => (/^#[0-9a-fA-F]{6}$/.test(String(v || "")) ? String(v) : fallback);
  const num = (v: unknown, lo: number, hi: number, fallback: number) => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : fallback;
  };
  const oneOf = (v: unknown, list: string[], fallback: string) => (list.includes(String(v)) ? String(v) : fallback);

  return {
    position: oneOf(r.position, ["top-center", "bottom-center", "top-right", "top-left"], d.position),
    duration: num(r.duration, 1, 30, d.duration),
    animation: oneOf(r.animation, ["slide", "fade", "pop", "bounce"], d.animation),
    backgroundColor: hex(r.backgroundColor, d.backgroundColor),
    textColor: hex(r.textColor, d.textColor),
    accentColor: hex(r.accentColor, d.accentColor),
    fontSize: oneOf(r.fontSize, ["small", "medium", "large"], d.fontSize),
    fontFamily: oneOf(r.fontFamily, ["system", "rounded", "mono"], d.fontFamily),
    showAvatar: r.showAvatar !== false,
    showAmount: r.showAmount !== false,
    showMessage: r.showMessage !== false,
    soundEnabled: r.soundEnabled !== false,
    soundUrl: /^https?:\/\//i.test(String(r.soundUrl || "")) ? String(r.soundUrl) : "",
    borderRadius: num(r.borderRadius, 0, 50, d.borderRadius),
    shadowEnabled: r.shadowEnabled !== false,
    minAmount: num(r.minAmount, 0, 100_000_000, d.minAmount),
    amountType: oneOf(r.amountType, ["fixed", "percentage", "custom"], d.amountType) as DonationAmountType,
    messageTemplate: clip(r.messageTemplate ?? d.messageTemplate, 300),
    customAmountText: clip(r.customAmountText ?? d.customAmountText, 120),
    testMessage: clip(r.testMessage ?? d.testMessage, 200) || d.testMessage,
  };
}

export interface AlertTemplateVars {
  donor: string;
  amount: string;
  token: string;
  message: string;
  pct: string;
}

/**
 * 展開模板。只替換已知變數，未知的 {foo} 原樣保留
 * （使用者打錯字時看得到自己打了什麼，而不是默默消失）。
 */
export function renderAlertTemplate(template: string, vars: Partial<AlertTemplateVars>): string {
  const map: Record<string, string> = {
    donor: clip(vars.donor, 60),
    amount: clip(vars.amount, 30),
    token: clip(vars.token, 12),
    message: clip(vars.message, 300),
    pct: clip(vars.pct, 10),
  };
  return String(template ?? "").replace(/\{(donor|amount|token|message|pct)\}/g, (_m, key: string) => map[key] ?? "");
}

export interface AlertDonationLike {
  donorName?: unknown;
  name?: unknown;
  amount?: unknown;
  token?: unknown;
  currency?: unknown;
  message?: unknown;
}

/** 金額數字：接受字串（D1 的 numeric 可能回字串），非數字視為 0。 */
export function alertAmountOf(donation: AlertDonationLike): number {
  const n = Number(donation?.amount);
  return Number.isFinite(n) ? n : 0;
}

function fmtNumber(n: number): string {
  return n.toLocaleString("zh-TW");
}

/** 相對斗內目標的百分比（沒有目標時回 null，不是 0）。 */
export function alertPercent(amount: number, goalAmount: number | null | undefined): number | null {
  const goal = Number(goalAmount);
  if (!Number.isFinite(goal) || goal <= 0) return null;
  return Math.round((amount / goal) * 100);
}

/**
 * 金額欄位要顯示的文字。
 * percentage 沒有目標可當分母時退回固定金額（不要顯示「（0%）」騙人）。
 */
export function formatAlertAmount(
  settings: DonationAlertSettings,
  donation: AlertDonationLike,
  goalAmount?: number | null,
): string {
  const amount = alertAmountOf(donation);
  const token = clip(donation?.token ?? donation?.currency ?? "ZXC", 12);
  const pct = alertPercent(amount, goalAmount);
  const vars: AlertTemplateVars = {
    donor: clip(donation?.donorName ?? donation?.name ?? "匿名", 60),
    amount: fmtNumber(amount),
    token,
    message: clip(donation?.message, 300),
    pct: pct === null ? "" : String(pct),
  };

  if (settings.amountType === "percentage" && pct !== null) {
    return `${vars.amount} ${token}（${pct}%）`;
  }
  if (settings.amountType === "custom") {
    const text = renderAlertTemplate(settings.customAmountText, vars).trim();
    if (text) return text;
  }
  return `${vars.amount} ${token}`;
}

/** 低於最低金額就不彈；minAmount 0 一律通過。 */
export function passesAlertThreshold(settings: DonationAlertSettings, donation: AlertDonationLike): boolean {
  if (!settings.minAmount) return true;
  return alertAmountOf(donation) >= settings.minAmount;
}

/** 訊息列文字；樣板展開後是空的就沿用改版前的「感謝贊助！」。 */
export function formatAlertMessage(
  settings: DonationAlertSettings,
  donation: AlertDonationLike,
  goalAmount?: number | null,
): string {
  const amount = alertAmountOf(donation);
  const pct = alertPercent(amount, goalAmount);
  const text = renderAlertTemplate(settings.messageTemplate, {
    donor: clip(donation?.donorName ?? donation?.name ?? "匿名", 60),
    amount: fmtNumber(amount),
    token: clip(donation?.token ?? donation?.currency ?? "ZXC", 12),
    message: clip(donation?.message, 300),
    pct: pct === null ? "" : String(pct),
  }).trim();
  return text || "感謝贊助！";
}
