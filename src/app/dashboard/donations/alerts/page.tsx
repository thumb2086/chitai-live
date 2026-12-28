"use client";
import Link from "next/link";

import { useState, useEffect, useCallback, useMemo } from "react";
import { Bell, Copy, Check, Palette, Save, RotateCcw, Volume2, MessageSquareText, Coins, Eye, EyeOff } from "lucide-react";
import { api, type ObsSource } from "@/lib/api";
import { maskOverlayUrl } from "@/lib/overlay-url";
import { copyText, COPY_FAILED_MESSAGE } from "@/lib/clipboard";
import { useToast } from "@/components/toast/Toast";
import {
  AMOUNT_TYPE_OPTIONS,
  ANIMATION_OPTIONS,
  DEFAULT_DONATION_ALERT_SETTINGS,
  FONT_FAMILY_OPTIONS,
  FONT_SIZE_OPTIONS,
  POSITION_OPTIONS,
  formatAlertAmount,
  formatAlertMessage,
  normalizeDonationAlertSettings,
  type DonationAlertSettings,
} from "@/lib/donation-alert";

/**
 * 斗內通知編輯器（T-26）。
 *
 * 設定只有一份：API 的 feature_settings（feature_key = 'donation_alert'），
 * minAmount 則存在 user_settings.donation_min_amount（斗內頁也編輯同一個值）。
 * overlay 讀的是同一份資料，所以這裡存的每個欄位 OBS 都吃得到。
 */

const SAMPLE_DONATION = {
  donorName: "小美",
  amount: 300,
  token: "ZXC",
  message: "加油！最喜歡你的台了 💖",
};

const TEMPLATE_VARS = ["{donor}", "{amount}", "{token}", "{message}", "{pct}"];

export default function DonationAlertsPage() {
  const [obsSources, setObsSources] = useState<ObsSource[]>([]);
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  // 預設遮蔽 Browser Source 網址中的 token；完整網址只在 state 供複製。
  const [showUrl, setShowUrl] = useState(false);
  const [settings, setSettings] = useState<DonationAlertSettings>(DEFAULT_DONATION_ALERT_SETTINGS);
  const [goalAmount, setGoalAmount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [previewTrigger, setPreviewTrigger] = useState(0);
  const { show } = useToast();

  const loadSettings = useCallback(async () => {
    try {
      const res = await api.getDonationAlertSettings();
      setSettings(normalizeDonationAlertSettings(res));
    } catch (e: unknown) {
      show(`❌ 載入斗內通知設定失敗：${e instanceof Error && e.message || "未知錯誤"}`, "error");
    } finally {
      setLoading(false);
    }
  }, [show]);

  const saveSettings = useCallback(async (silent = false) => {
    setSaving(true);
    try {
      const res = await api.updateDonationAlertSettings(settings);
      setSettings(normalizeDonationAlertSettings(res));
      if (!silent) show("✅ 斗內通知設定已儲存", "success");
      return true;
    } catch (e: unknown) {
      show(`❌ 儲存失敗：${e instanceof Error && e.message || "未知錯誤"}`, "error");
      return false;
    } finally {
      setSaving(false);
    }
  }, [settings, show]);

  const resetSettings = () => {
    setSettings(DEFAULT_DONATION_ALERT_SETTINGS);
    show("🔄 已重置為預設值（記得儲存）", "info");
  };

  /**
   * 測試通知：先存檔再觸發。
   * 否則 OBS 疊加層讀到的是舊設定，測試結果會與畫面上的編輯不一致。
   * 後端只寫一個時間戳，不會污染斗內紀錄與排行榜。
   */
  const testAlert = async () => {
    const saved = await saveSettings(true);
    if (!saved) return;
    try {
      await api.testDonationAlert();
      setPreviewTrigger((t) => t + 1);
      show("🧪 測試通知已觸發！請看 OBS 疊加層。", "success");
    } catch (e: unknown) {
      show(`❌ 測試通知失敗：${e instanceof Error && e.message || "未知錯誤"}`, "error");
    }
  };

  useEffect(() => {
    api.getOBS?.().then((o) => setObsSources(o?.sources ?? [])).catch(() => {});
    api.getDonations?.().then((d) => {
      const first = d?.goals?.[0];
      setGoalAmount(first?.goal ? Number(first.goal) : null);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    loadSettings();
  }, [loadSettings]);

  const alertSource = (obsSources || []).find((s) => s.key === "donation-alert");
  const url: string | null = alertSource?.url ?? null;

  // 真正 await 複製結果：成功才顯示「已複製」，失敗用既有 toast 提示。
  const copyUrl = async () => {
    if (!url) return;
    setCopying(true);
    try {
      const ok = await copyText(url);
      if (!ok) {
        setCopied(false);
        show(`❌ ${COPY_FAILED_MESSAGE}`, "error");
        return;
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } finally {
      setCopying(false);
    }
  };

  // 預覽用：與 overlay 完全相同的樣板展開與金額格式。
  const previewMessage = useMemo(
    () => formatAlertMessage(settings, SAMPLE_DONATION, goalAmount),
    [settings, goalAmount],
  );
  const previewAmount = useMemo(
    () => formatAlertAmount(settings, SAMPLE_DONATION, goalAmount),
    [settings, goalAmount],
  );
  const belowMinimum = Number(SAMPLE_DONATION.amount) < settings.minAmount;

  const previewStyle = {
    backgroundColor: settings.backgroundColor,
    color: settings.textColor,
    borderRadius: `${settings.borderRadius}px`,
    boxShadow: settings.shadowEnabled ? "0 4px 20px rgba(0,0,0,0.4)" : "none",
    fontFamily:
      settings.fontFamily === "system"
        ? "var(--font-sans)"
        : settings.fontFamily === "rounded"
          ? "'Noto Sans TC', var(--font-sans)"
          : "'JetBrains Mono', monospace",
    fontSize: settings.fontSize === "small" ? "14px" : settings.fontSize === "large" ? "20px" : "16px",
  };
  const amountStyle = {
    color: settings.accentColor,
    fontWeight: 800,
    fontSize: settings.fontSize === "small" ? "18px" : settings.fontSize === "large" ? "26px" : "22px",
  };

  return (
    <div className="max-w-[1080px]">
      <div className="mb-4 text-[13px] text-[var(--ic-ink-subtle)]">
        <Link href="/dashboard" className="text-[var(--ic-primary)] no-underline">控制中心</Link>
        <span className="mx-2 text-[var(--ic-ink-muted)]">/</span>
        <Link href="/dashboard/donations" className="text-[var(--ic-primary)] no-underline">斗內</Link>
        <span className="mx-2 text-[var(--ic-ink-muted)]">/</span>
        <span className="text-[var(--ic-ink-muted)]">斗內通知編輯器</span>
      </div>
      <div className="mb-6 grid gap-2">
        <h1 className="text-[34px] font-[500] leading-[1.12] text-[var(--ic-ink)]">斗內通知編輯器</h1>
        <p className="max-w-[560px] text-[14px] leading-[1.6] text-[var(--ic-ink-muted)]">
          自訂斗內通知的外觀、金額顯示、訊息樣板與音效。儲存後 OBS 疊加層會在數秒內套用。
        </p>
      </div>

      {loading && (
        <div className="flex items-center justify-center py-12 text-[var(--ic-ink-muted)]">
          <div className="animate-spin rounded-full h-8 w-8 border-2 border-[var(--ic-primary)] border-t-transparent" />
          <span className="ml-3">載入設定中…</span>
        </div>
      )}

      {!loading && (
        <div className="grid grid-cols-[1fr_320px] gap-6 items-start max-lg:grid-cols-1">
          <div className="grid gap-4">
            {/* 即時預覽區 */}
            <div className="rounded-[var(--ic-radius-lg)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] p-6">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)]">即時預覽</span>
                <button
                  onClick={testAlert}
                  disabled={saving}
                  className="flex items-center gap-2 rounded-[var(--ic-radius-md)] border border-transparent bg-[var(--ic-primary)] px-4 py-2 text-[13px] font-[500] text-white transition-all hover:bg-[var(--ic-primary-hover)] disabled:opacity-50"
                >
                  <Bell className="h-4 w-4" /> 測試通知
                </button>
              </div>

              <div
                className="relative"
                style={{
                  display: "flex",
                  justifyContent: settings.position.includes("left") ? "flex-start" : settings.position.includes("right") ? "flex-end" : "center",
                  alignItems: settings.position.includes("top") ? "flex-start" : "flex-end",
                  minHeight: "200px",
                  background: "linear-gradient(135deg, #0f0f1a 0%, #1a1a2e 100%)",
                  borderRadius: "var(--ic-radius-lg)",
                  border: "1px dashed var(--ic-hairline)",
                  padding: "20px",
                  position: "relative",
                }}
              >
                <div
                  key={previewTrigger}
                  className={`transition-all duration-300 ${
                    settings.animation === "slide" ? "animate-slide-in" :
                    settings.animation === "fade" ? "animate-fade-in" :
                    settings.animation === "pop" ? "animate-pop-in" :
                    "animate-bounce-in"
                  }`}
                  style={previewStyle}
                >
                  <div className="flex items-center gap-4 p-4 min-w-0 max-w-[420px]">
                    {settings.showAvatar && (
                      <div className="flex h-[52px] w-[52px] flex-shrink-0 items-center justify-center rounded-full bg-[var(--ic-fin-orange)] text-xl font-bold text-white">
                        {SAMPLE_DONATION.donorName.charAt(0)}
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-[16px] font-[600]" style={{ color: settings.textColor }}>
                        {SAMPLE_DONATION.donorName}
                      </div>
                      {settings.showMessage && (
                        <div className="text-[13px] break-words" style={{ color: `${settings.textColor}99` }}>
                          {previewMessage}
                        </div>
                      )}
                    </div>
                    {settings.showAmount && (
                      <div className="flex-shrink-0" style={amountStyle}>{previewAmount}</div>
                    )}
                  </div>
                </div>

                <style jsx>{`
                  @keyframes slide-in {
                    from { transform: translateX(-100%); opacity: 0; }
                    to { transform: translateX(0); opacity: 1; }
                  }
                  @keyframes fade-in {
                    from { opacity: 0; }
                    to { opacity: 1; }
                  }
                  @keyframes pop-in {
                    from { transform: scale(0.5); opacity: 0; }
                    to { transform: scale(1); opacity: 1; }
                  }
                  @keyframes bounce-in {
                    0% { transform: scale(0.3); opacity: 0; }
                    50% { transform: scale(1.05); }
                    70% { transform: scale(0.9); }
                    100% { transform: scale(1); opacity: 1; }
                  }
                  .animate-slide-in { animation: slide-in 0.4s ease-out; }
                  .animate-fade-in { animation: fade-in 0.3s ease-out; }
                  .animate-pop-in { animation: pop-in 0.4s cubic-bezier(0.34, 1.56, 0.64, 1); }
                  .animate-bounce-in { animation: bounce-in 0.6s cubic-bezier(0.34, 1.56, 0.64, 1); }
                `}</style>
              </div>
              {belowMinimum && (
                <p className="mt-3 text-[12px] text-[var(--ic-warning,#b45309)]">
                  ⚠ 範例金額 300 低於最低金額 {settings.minAmount}，實際斗內不會彈出通知（測試通知不受限）。
                </p>
              )}
            </div>

            {/* 編輯器區 */}
            <div className="grid gap-4 rounded-[var(--ic-radius-lg)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] p-6">
              {/* 觸發條件與金額 */}
              <div className="grid gap-4">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)] flex items-center gap-2">
                  <Coins className="h-4 w-4" /> 觸發條件與金額
                </span>
                <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">最低金額（0 = 不限）</label>
                    <input
                      type="number"
                      min="0"
                      value={settings.minAmount}
                      onChange={(e) => setSettings((s) => ({ ...s, minAmount: Math.max(0, parseInt(e.target.value) || 0) }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    />
                    <span className="text-[11px] text-[var(--ic-ink-subtle)]">與斗內頁共用同一個值，低於此金額不彈通知。</span>
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">金額類型</label>
                    <select
                      value={settings.amountType}
                      onChange={(e) => setSettings((s) => ({ ...s, amountType: e.target.value as DonationAlertSettings["amountType"] }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    >
                      {AMOUNT_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                    <span className="text-[11px] text-[var(--ic-ink-subtle)]">
                      {AMOUNT_TYPE_OPTIONS.find((o) => o.value === settings.amountType)?.hint}
                    </span>
                  </div>
                </div>
                {settings.amountType === "custom" && (
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">自訂金額格式</label>
                    <input
                      type="text"
                      value={settings.customAmountText}
                      onChange={(e) => setSettings((s) => ({ ...s, customAmountText: e.target.value }))}
                      placeholder="{amount} {token}（{pct}%）"
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    />
                  </div>
                )}
              </div>

              {/* 訊息樣板 */}
              <div className="grid gap-4 pt-4 border-t border-[var(--ic-hairline)]">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)] flex items-center gap-2">
                  <MessageSquareText className="h-4 w-4" /> 訊息樣板
                </span>
                <div className="grid gap-2">
                  <textarea
                    rows={2}
                    value={settings.messageTemplate}
                    onChange={(e) => setSettings((s) => ({ ...s, messageTemplate: e.target.value }))}
                    placeholder="{donor} 贊助了 {amount}：{message}"
                    className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none resize-y"
                  />
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ic-ink-subtle)]">
                    <span>可用變數：</span>
                    {TEMPLATE_VARS.map((v) => (
                      <code key={v} className="rounded bg-[var(--ic-surface-3)] px-1.5 py-0.5">{v}</code>
                    ))}
                  </div>
                  <span className="text-[11px] text-[var(--ic-ink-subtle)]">
                    展開後為空時顯示「感謝贊助！」。{`{pct}`} 需要斗內目標才有值。
                  </span>
                </div>
              </div>

              {/* 動畫與位置 */}
              <div className="grid gap-4 pt-4 border-t border-[var(--ic-hairline)]">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)] flex items-center gap-2">
                  <RotateCcw className="h-4 w-4" /> 動畫與位置
                </span>
                <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">通知位置</label>
                    <select
                      value={settings.position}
                      onChange={(e) => setSettings((s) => ({ ...s, position: e.target.value }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    >
                      {POSITION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">進場動畫</label>
                    <select
                      value={settings.animation}
                      onChange={(e) => setSettings((s) => ({ ...s, animation: e.target.value }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    >
                      {ANIMATION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">顯示時間（秒）</label>
                    <input
                      type="number"
                      min="1"
                      max="30"
                      value={settings.duration}
                      onChange={(e) => setSettings((s) => ({ ...s, duration: Math.min(30, Math.max(1, parseInt(e.target.value) || 1)) }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    />
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">圓角大小</label>
                    <input
                      type="range"
                      min="0"
                      max="50"
                      value={settings.borderRadius}
                      onChange={(e) => setSettings((s) => ({ ...s, borderRadius: parseInt(e.target.value) }))}
                      className="accent-[var(--ic-primary)]"
                    />
                    <span className="text-[12px] text-[var(--ic-ink-muted)]">{settings.borderRadius}px</span>
                  </div>
                </div>
              </div>

              {/* 色彩設定 */}
              <div className="grid gap-4 pt-4 border-t border-[var(--ic-hairline)]">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)] flex items-center gap-2">
                  <Palette className="h-4 w-4" /> 色彩與外觀
                </span>
                <div className="grid grid-cols-3 gap-3 max-sm:grid-cols-1">
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">背景色</label>
                    <input
                      type="color"
                      value={settings.backgroundColor}
                      onChange={(e) => setSettings((s) => ({ ...s, backgroundColor: e.target.value }))}
                      className="h-10 w-full rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] cursor-pointer"
                    />
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">文字色</label>
                    <input
                      type="color"
                      value={settings.textColor}
                      onChange={(e) => setSettings((s) => ({ ...s, textColor: e.target.value }))}
                      className="h-10 w-full rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] cursor-pointer"
                    />
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">強調色（金額）</label>
                    <input
                      type="color"
                      value={settings.accentColor}
                      onChange={(e) => setSettings((s) => ({ ...s, accentColor: e.target.value }))}
                      className="h-10 w-full rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] cursor-pointer"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">字體大小</label>
                    <select
                      value={settings.fontSize}
                      onChange={(e) => setSettings((s) => ({ ...s, fontSize: e.target.value }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    >
                      {FONT_SIZE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">字體風格</label>
                    <select
                      value={settings.fontFamily}
                      onChange={(e) => setSettings((s) => ({ ...s, fontFamily: e.target.value }))}
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    >
                      {FONT_FAMILY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {/* 顯示選項 */}
              <div className="grid gap-4 pt-4 border-t border-[var(--ic-hairline)]">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)]">顯示選項</span>
                <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                  {([
                    ["showAvatar", "顯示頭像"],
                    ["showAmount", "顯示金額"],
                    ["showMessage", "顯示訊息"],
                    ["shadowEnabled", "陰影效果"],
                  ] as const).map(([key, label]) => (
                    <label key={key} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settings[key]}
                        onChange={(e) => setSettings((s) => ({ ...s, [key]: e.target.checked }))}
                        className="w-4 h-4 accent-[var(--ic-primary)] rounded-[var(--ic-radius-sm)]"
                      />
                      <span className="text-[13px] text-[var(--ic-ink)]">{label}</span>
                    </label>
                  ))}
                </div>
              </div>

              {/* 音效與測試 */}
              <div className="grid gap-4 pt-4 border-t border-[var(--ic-hairline)]">
                <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)] flex items-center gap-2">
                  <Volume2 className="h-4 w-4" /> 音效與測試
                </span>
                <div className="grid gap-2">
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.soundEnabled}
                      onChange={(e) => setSettings((s) => ({ ...s, soundEnabled: e.target.checked }))}
                      className="w-5 h-5 accent-[var(--ic-primary)] rounded-[var(--ic-radius-sm)]"
                    />
                    <span className="text-[13px] text-[var(--ic-ink)]">啟用音效</span>
                  </label>
                  {settings.soundEnabled && (
                    <div className="grid gap-1 ml-8">
                      <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">自訂音效網址（MP3/OGG，留空使用預設）</label>
                      <input
                        type="url"
                        value={settings.soundUrl}
                        onChange={(e) => setSettings((s) => ({ ...s, soundUrl: e.target.value }))}
                        placeholder="https://example.com/alert.mp3"
                        className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                      />
                    </div>
                  )}
                  <div className="grid gap-1">
                    <label className="text-[12px] font-[500] text-[var(--ic-ink-muted)]">測試訊息</label>
                    <input
                      type="text"
                      value={settings.testMessage}
                      onChange={(e) => setSettings((s) => ({ ...s, testMessage: e.target.value }))}
                      placeholder="這是一則測試通知"
                      className="rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[14px] text-[var(--ic-ink)] outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* 操作按鈕 */}
              <div className="flex flex-wrap items-center gap-3 pt-4 border-t border-[var(--ic-hairline)]">
                <button
                  onClick={() => saveSettings()}
                  disabled={saving}
                  className="flex items-center gap-2 rounded-[var(--ic-radius-md)] border border-transparent bg-[var(--ic-primary)] px-5 py-2.5 text-[13px] font-[500] text-white transition-all hover:bg-[var(--ic-primary-hover)] disabled:opacity-50"
                >
                  <Save className="h-4 w-4" />
                  {saving ? "儲存中…" : "儲存設定"}
                </button>
                <button
                  onClick={resetSettings}
                  className="flex items-center gap-2 rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-4 py-2.5 text-[13px] font-[500] text-[var(--ic-ink)] hover:border-[var(--ic-hairline-strong)]"
                >
                  <RotateCcw className="h-4 w-4" /> 重置預設
                </button>
              </div>
            </div>
          </div>

          {/* 側邊欄：OBS 設定 */}
          <div className="sticky top-[82px] grid gap-3.5 rounded-[var(--ic-radius-lg)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] p-[22px] max-lg:static">
            <span className="text-[12px] font-[500] uppercase tracking-[0.04em] text-[var(--ic-ink-subtle)]">輸出設定</span>
            <span className={`inline-flex w-fit items-center rounded-full border px-3 py-1 text-[12px] font-[500] ${alertSource?.enabled ? "border-[rgba(11,223,80,.32)] bg-[rgba(11,223,80,.12)] text-[#075e28]" : "border-[var(--ic-hairline)] bg-[var(--ic-surface-3)] text-[var(--ic-ink-muted)]"}`}>
              {alertSource?.enabled ? "啟用中" : "未啟用"}
            </span>
            <div className="min-w-0 rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-3)] p-3">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-[14px] text-[var(--ic-ink)]">Browser Source 網址</strong>
                {url && (
                  <button
                    type="button"
                    onClick={() => setShowUrl((v) => !v)}
                    aria-label={showUrl ? "隱藏完整網址" : "顯示完整網址"}
                    aria-pressed={showUrl}
                    title={showUrl ? "隱藏完整網址" : "顯示完整網址"}
                    className="flex flex-shrink-0 items-center gap-1 rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-2 py-0.5 text-[11px] font-[500] text-[var(--ic-ink)] hover:border-[var(--ic-hairline-strong)]"
                  >
                    {showUrl ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    {showUrl ? "隱藏" : "顯示"}
                  </button>
                )}
              </div>
              <p className="mt-1 break-all text-[13px] text-[var(--ic-ink-muted)]" data-donation-alert-url="">
                {url ? (showUrl ? url : maskOverlayUrl(url)) : "請先在 OBS 頁面啟用"}
              </p>
            </div>
            {url && (
              <button
                type="button"
                onClick={() => { void copyUrl(); }}
                disabled={copying}
                className="flex w-full items-center justify-center rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-3 py-2.5 text-[13px] font-[500] text-[var(--ic-ink)] hover:border-[var(--ic-hairline-strong)] disabled:opacity-50"
              >
                {copied ? <Check className="h-4 w-4 mr-1 text-green-600" /> : <Copy className="h-4 w-4 mr-1" />}{copied ? "已複製" : "複製網址"}
              </button>
            )}
            <Link href="/dashboard/obs" className="flex w-full items-center justify-center rounded-[var(--ic-radius-md)] border border-transparent bg-[var(--ic-primary)] px-3 py-2.5 text-[13px] font-[500] text-white no-underline hover:bg-[var(--ic-primary-hover)]">管理 OBS 來源</Link>
          </div>
        </div>
      )}
    </div>
  );
}
