"use client";
import Link from "next/link";

import { useState, useEffect } from "react";
import { Monitor, Copy, Check, RefreshCw, Eye, EyeOff } from "lucide-react";
import { api, type ObsSource } from "@/lib/api";
import { maskOverlayUrl } from "@/lib/overlay-url";
import { copyText, COPY_FAILED_MESSAGE } from "@/lib/clipboard";

export default function OBSPage() {
  const [state, setState] = useState<{ sources?: ObsSource[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const [copying, setCopying] = useState<string | null>(null);
  const [origin, setOrigin] = useState("");
  const [err, setErr] = useState<string | null>(null);
  // 預設全部遮蔽；key 是來源 id，只有使用者按眼睛才顯示完整網址。
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});

  // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
  useEffect(() => { setOrigin(window.location.origin); api.getOBS().then(setState).finally(() => setLoading(false)); }, []);

  // 真正 await 複製結果：成功才顯示「已複製」，失敗顯示錯誤且不假裝成功。
  const copyUrl = async (url: string) => {
    setErr(null);
    setCopying(url);
    try {
      const ok = await copyText(url);
      if (!ok) {
        setCopied(null);
        setErr(`${COPY_FAILED_MESSAGE}（按「顯示」後即可選取網址）`);
        return;
      }
      setCopied(url);
      setTimeout(() => setCopied((prev) => (prev === url ? null : prev)), 2000);
    } finally {
      setCopying((prev) => (prev === url ? null : prev));
    }
  };

  const toggle = async (id: string, enabled: boolean) => {
    try {
      setState(await api.toggleOBS(id, enabled));
    } catch (e: unknown) {
      setErr(e instanceof Error && e.message || "切換失敗");
    }
  };

  // api.regenerateOBS 送 `_meta: "regenerate"`；API 的 POST /obs
  // （apps/api/src/routes/dashboard-basic.ts）同時接受 `"reissue"` 與
  // `"regenerate"`（2026-12-24 確認），所以這個按鈕會正常換發 token。
  // 仍保留 try/catch，失敗時把原因顯示出來而不是靜默無反應。
  const regenerate = async (id: string) => {
    setErr(null);
    try {
      setState(await api.regenerateOBS(id));
    } catch (e: unknown) {
      setErr(e instanceof Error && e.message || "重新產生失敗");
    }
  };

  if (loading) return <div className="p-8 text-center text-[var(--ic-ink-muted)]">載入中...</div>;

  const sources = state?.sources || [];

  return (
    <div className="max-w-[1080px]">
      <div className="mb-4 text-[13px] text-[var(--ic-ink-subtle)]">
        <Link href="/dashboard" className="text-[var(--ic-primary)] no-underline">控制中心</Link>
        <span className="mx-2 text-[var(--ic-ink-muted)]">/</span>
        <span className="text-[var(--ic-ink-muted)]">OBS 輸出</span>
      </div>
      <div className="mb-6 grid gap-2">
        <h1 className="text-[34px] font-[500] leading-[1.12] text-[var(--ic-ink)]">OBS 輸出</h1>
        <p className="max-w-[520px] text-[14px] leading-[1.6] text-[var(--ic-ink-muted)]">取得 Browser Source 網址，在 OBS 中新增來源即可顯示疊加層。</p>
      </div>
      {err && (
        <div className="mb-3 rounded-[var(--ic-radius-md)] border border-[var(--ic-danger)] bg-[rgba(196,28,28,.1)] px-3 py-2 text-[13px] text-[var(--ic-danger)]" role="alert">
          {err}
        </div>
      )}
      <div className="grid min-w-0 gap-3.5">
        {sources.map((src) => {
          // The API already returns an absolute, correct `url` built from the
          // overlay key (see api/v1/obs/route.ts). This page used to rebuild it
          // from `src.sourceKey`, which that payload does not have -- the field
          // is `key` -- so every URL was /overlay/undefined/<token> and all 11
          // Browser Sources 404'd in OBS.
          const url: string = src.url || `${origin}/overlay/${src.key}/${src.token}`;
          const isRevealed = !!revealed[src.id];
          const shownUrl = isRevealed ? url : maskOverlayUrl(url);
          if (!src.key) {
            console.warn("[obs] source is missing `key`; the URL above may not resolve", src);
          }
          return (
            <div key={src.id} className="min-w-0 max-w-full rounded-[var(--ic-radius-lg)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] p-5">
              <div className="mb-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Monitor className="h-5 w-5 text-[var(--ic-fin-orange)]" />
                  <strong className="text-[16px] font-[600] text-[var(--ic-ink)]">{src.name}</strong>
                </div>
                <div className="flex items-center gap-2">
                  <button onClick={() => toggle(src.id, !src.enabled)}
                    className={`relative h-6 w-11 rounded-full border p-0 transition-all ${src.enabled ? "border-[var(--ic-fin-orange)] bg-[var(--ic-fin-orange)]" : "border-[var(--ic-hairline-strong)] bg-[var(--ic-surface-4)]"}`}>
                    <span className={`absolute top-[2px] block h-[18px] w-[18px] rounded-full bg-white transition-all ${src.enabled ? "left-[21px]" : "left-[2px]"}`} />
                  </button>
                  <span className={`inline-flex items-center rounded-full border px-3 py-1 text-[11px] font-[500] ${src.enabled ? "border-[rgba(11,223,80,.32)] bg-[rgba(11,223,80,.12)] text-[#075e28]" : "border-[var(--ic-hairline)] bg-[var(--ic-surface-3)] text-[var(--ic-ink-muted)]"}`}>
                    {src.enabled ? "啟用中" : "已停用"}
                  </span>
                </div>
              </div>
              <div className="mb-3 flex min-w-0 items-center gap-2 overflow-hidden rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-canvas)] px-3 py-2.5">
                <code className="min-w-0 flex-1 truncate text-[13px] text-[var(--ic-ink-muted)]" data-obs-url={src.key}>{shownUrl}</code>
                <button
                  type="button"
                  onClick={() => setRevealed((prev) => ({ ...prev, [src.id]: !prev[src.id] }))}
                  aria-label={isRevealed ? "隱藏完整網址" : "顯示完整網址"}
                  aria-pressed={isRevealed}
                  title={isRevealed ? "隱藏完整網址" : "顯示完整網址"}
                  className="flex min-h-[32px] flex-shrink-0 items-center gap-1 rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-2.5 text-[12px] font-[500] text-[var(--ic-ink)] transition-all hover:border-[var(--ic-hairline-strong)]"
                >
                  {isRevealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  {isRevealed ? "隱藏" : "顯示"}
                </button>
                <button
                  type="button"
                  onClick={() => { void copyUrl(url); }}
                  disabled={copying === url}
                  className="flex min-h-[32px] flex-shrink-0 items-center gap-1 rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-2.5 text-[12px] font-[500] text-[var(--ic-ink)] transition-all hover:border-[var(--ic-hairline-strong)] disabled:opacity-50"
                >
                  {copied === url ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied === url ? "已複製" : "複製"}
                </button>
              </div>
              <div className="flex min-w-0 items-center justify-between gap-3">
                <p className="min-w-0 text-[13px] text-[var(--ic-ink-subtle)]">在 OBS 中新增 Browser Source，貼上以上網址，寬度設為 1920，高度設為 1080。</p>
                <button onClick={() => regenerate(src.id)} className="flex flex-shrink-0 items-center gap-1 rounded-[var(--ic-radius-md)] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] px-2.5 py-1.5 text-[12px] font-[500] text-[var(--ic-ink)] transition-all hover:border-[var(--ic-hairline-strong)]">
                  <RefreshCw className="h-3.5 w-3.5" /> 重新產生
                </button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-6 flex items-start gap-3 rounded-[var(--ic-radius-md)] border border-[rgba(196,28,28,.26)] bg-[rgba(196,28,28,.1)] p-3.5">
        <RefreshCw className="mt-0.5 h-4 w-4 flex-shrink-0 text-[var(--ic-danger)]" />
        <div className="text-[13px] text-[var(--ic-danger)]"><strong>安全性提醒：</strong>請勿將 Browser Source 網址分享給他人。若懷疑外洩，請點擊「重新產生」更換 token，舊網址會立即失效。</div>
      </div>
    </div>
  );
}
