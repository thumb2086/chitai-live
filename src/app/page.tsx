"use client";
import Link from "next/link";

import { useEffect, useState } from "react";
import {
  Gamepad2, TvMinimalPlay, MessageSquare, Captions, Heart,
  Terminal, Clapperboard, Monitor, ArrowRight, Zap,
} from "lucide-react";
import { api } from "@/lib/api";
import AuthModal from "@/components/AuthModal";
import BrandMark from "@/components/BrandMark";
import { PLANS, formatPrice } from "@/lib/plans";

/**
 * 落地頁。
 *
 * ★ 為什麼要這頁（2026-10-14）：
 *   原本首頁就是一個登入框。訪客進來只看到「選 OAuth 按鈕」，
 *   不知道這是什麼、要做幾件事、要花多少錢。
 *   登入牆不等於介紹頁 —— 它把「這產品對我有什麼用」變成要註冊才知道。
 *
 * ★ 這頁寫的是**我們真的有的功能**（對照 Sidebar 那 15 條），
 *   不是競品的功能清單。少寫一個不存在的功能比多寫更誠實。
 *
 * ★ 沒有寫「免費開源」：專案沒有 LICENSE 檔，宣稱開源是無憑據的。
 */
const ACCENT = "var(--ct-brand)";

const TOOLS = [
  {
    icon: Captions,
    title: "即時字幕",
    body: "逐句浮現的即時字幕，繁中、英文、混合都認得。OBS 放一個瀏覽來源就上線。",
    tag: "免費", tone: "orange",
  },
  {
    icon: MessageSquare,
    title: "聊天室",
    body: "把觀眾留言直接放進直播畫面，可調主題、字級與顯示筆數。",
    tag: "免費", tone: "orange",
  },
  {
    icon: Heart,
    title: "斗內通知與進度條",
    body: "收到子熙幣立刻在畫面彈出提示；想追募款就加一條進度條，觀眾看得到差多少。",
    tag: "子熙幣", tone: "purple",
  },
  {
    icon: Terminal,
    title: "直播指令與抽獎",
    body: "觀眾打 !簽到 !點歌 !抽獎 就會觸發。抽獎可設資格、亂數抽出並自動公布。",
    tag: "免費", tone: "orange",
  },
  {
    icon: Clapperboard,
    title: "回放分析",
    body: "丟一段回放上來，自動標出聊天室提問高峰與互動熱點，剪輯時不用從頭看到尾。",
    tag: "計點", tone: "slate",
  },
  {
    icon: Monitor,
    title: "OBS 輸出",
    body: "每個工具都是一個網址，貼進 OBS 的瀏覽來源就能用，不用安裝任何東西。",
    tag: "免費", tone: "orange",
  },
];

const STEPS = [
  { t: "用 Twitch 或 Google 帳號登入", d: "不用另外註冊，也不用填密碼。" },
  { t: "連接你的直播頻道", d: "授權之後就能讀取直播狀態與觀眾留言。" },
  { t: "把工具網址貼進 OBS", d: "聊天室、字幕、斗內提示各自一個來源，開台就能用。" },
];

const TONE: Record<string, { bg: string; fg: string }> = {
  // 全部收斂到品牌翡翠綠與中性色，不再有橘／紫兩套
  orange: { bg: "var(--ct-brand-soft)", fg: "var(--ct-brand-ink)" },
  purple: { bg: "var(--ic-surface-3)", fg: "var(--ic-ink-muted)" },
  slate: { bg: "var(--ic-surface-2)", fg: "var(--ic-ink-subtle)" },
};

export default function Home() {
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let hasToken = false;
    try { hasToken = !!(localStorage.getItem("chitai_token") || document.cookie.match(/token=([^;]+)/)?.[1]); } catch {}
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    if (!hasToken) { setChecking(false); return; }
    api.getUser()
      .then((u) => { if (u?.id) window.location.assign(new URL("/dashboard", window.location.origin).toString()); })
      .catch(() => {})
      .finally(() => setChecking(false));
  }, []);

  if (checking) {
    return (
      <div data-pc-public="home" className="flex min-h-screen items-center justify-center bg-[var(--ic-canvas)]">
        <div className="text-[14px] text-[var(--ic-ink-muted)]">載入中...</div>
      </div>
    );
  }

  return (
    <div data-pc-public="home" className="min-h-screen bg-[var(--ic-canvas)]">
      {/* 頂部導覽：自有品牌標誌 + 錨點 + 登入 */}
      <div className="sticky top-0 z-50 border-b border-[var(--ct-line)] bg-white/85 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-3">
          <BrandMark size={30} wordmark />
          <nav className="hidden items-center gap-6 text-[13px] text-[var(--ct-ink-muted)] min-[640px]:flex">
            <a href="#tools" className="hover:text-[var(--ct-ink)]">產品</a>
            <a href="#suite" className="hover:text-[var(--ct-ink)]">功能</a>
            <a href="#plans" className="hover:text-[var(--ct-ink)]">方案</a>
            <a href="#support" className="hover:text-[var(--ct-ink)]">支援</a>
          </nav>
          <span className="flex items-center gap-2">
            <AuthModal />
            <a href="https://api.zixilive.dpdns.org/api/auth/youtube" className="ct-btn ct-btn-primary ct-btn-sm">
              使用 Google 開始
            </a>
          </span>
        </div>
      </div>

      {/* ── Hero ── */}
      <header className="ct-hero relative overflow-hidden px-5 pt-16 pb-24">
        <div className="mx-auto flex max-w-4xl flex-col items-center text-center">
          <div className="flex flex-col items-center gap-3">
            <BrandMark size={76} />
            <div className="flex flex-col items-center gap-1">
              <span className="text-[30px] font-[750] tracking-tight text-white">熾台</span>
              <span className="text-[11px] font-semibold uppercase tracking-[0.34em] text-white/50">CHITAI</span>
            </div>
          </div>

          {/* ★ 這裡用 <br/> 而不是 {"\n"}。
               上次用 {"\n"} 換行結果三段文字黏成一行 ——
               JSX 裡的 \n 不是斷行，只是一個空白字元。*/}
          <h1 className="mt-9 text-[clamp(30px,6vw,52px)] font-[750] leading-[1.22] tracking-tight text-white">
            直播互動工具
            <br />
            <span style={{ color: ACCENT }}>一次設定，全部掛上畫面</span>
          </h1>

          <p className="mt-6 max-w-[600px] text-[15px] leading-[1.9] text-white/70">
            不用安裝。每一個工具都是一個網址，貼進 OBS 的瀏覽來源就會出現在你的直播畫面。
          </p>
          <p className="mt-2 max-w-[600px] text-[15px] leading-[1.9] text-white/70">
            計費以<b style={{ color: "#6ee7b7" }}>子熙幣</b>儲值扣點，沒有月費、不綁方案。
          </p>

          <div className="mt-9 flex w-full max-w-[380px] flex-col gap-3">
            <a
              href="https://api.zixilive.dpdns.org/api/auth/youtube"
              className="ct-btn ct-btn-on-dark ct-btn-lg ct-btn-block"
            >
              <TvMinimalPlay size={20} style={{ color: "#ff0033" }} /> 使用 Google 帳號開始
            </a>
            <a
              href="https://api.zixilive.dpdns.org/api/auth/twitch"
              className="ct-btn ct-btn-outline-dark ct-btn-lg ct-btn-block"
            >
              <Gamepad2 size={19} /> 使用 Twitch 帳號開始
            </a>
          </div>

          {/* ★ 三個小標記取代原本那行小字 ——
               「免費工具不扣點」是賣點，不該用 12px 灰字帶過。*/}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-[12px] text-white/55">
            <span className="flex items-center gap-1.5"><Zap size={13} style={{ color: "#34d399" }} />六項工具不扣點</span>
            <span>隨時停用沒有合約</span>
            <span>不用重裝 OBS</span>
          </div>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-2 text-[12px] text-white/55">
            <span>目前支援的直播來源</span>
            <span className="rounded-full border border-white/20 px-3 py-1 text-white/80">YouTube</span>
            <span className="rounded-full border border-white/20 px-3 py-1 text-white/80">Twitch</span>
          </div>
        </div>
      </header>

      {/* ── 功能 ── */}
      <section id="tools" className="mx-auto max-w-5xl px-5 py-20">
        <h2 className="text-center text-[26px] font-[700] tracking-tight text-[var(--ic-ink)]">
          開台前後要的工具，都在這裡
        </h2>
        <p className="mx-auto mt-3 max-w-[560px] text-center text-[14px] leading-[1.8] text-[var(--ic-ink-muted)]">
          我們只做直播互動。不做電商、不做活動報名、不做一堆你不會開的功能。
        </p>

        <div className="mt-11 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {TOOLS.map((t) => {
            const Icon = t.icon;
            const tone = TONE[t.tone] || TONE.orange;
            return (
              <div
                key={t.title}
                className="group rounded-[14px] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] p-6 transition-all hover:border-[var(--ic-hairline-strong)]"
                style={{ boxShadow: "0 1px 2px rgba(15,23,42,0.04)" }}
              >
                <div className="flex items-center justify-between gap-3">
                  <span
                    className="flex h-11 w-11 items-center justify-center rounded-[11px] transition-transform group-hover:scale-105"
                    style={{ background: tone.bg, color: tone.fg }}
                  >
                    <Icon size={21} strokeWidth={2.1} />
                  </span>
                  <span
                    className="rounded-full px-2.5 py-1 text-[11px] font-[600]"
                    style={{ background: tone.bg, color: tone.fg }}
                  >
                    {t.tag}
                  </span>
                </div>
                <h3 className="mt-5 text-[16px] font-[700] tracking-tight text-[var(--ic-ink)]">{t.title}</h3>
                <p className="mt-2 text-[13px] leading-[1.8] text-[var(--ic-ink-muted)]">{t.body}</p>
              </div>
            );
          })}
        </div>
      </section>

      {/* ── 三步驟 ──
           ★ 背景用橘色極淡底，與上下白色區隔開，
             且呼應品牌色（不用灰色分隔線）。*/}
      <section id="suite"
        className="px-5 py-20"
        style={{ background: "linear-gradient(180deg, rgba(5,150,105,0.05) 0%, rgba(5,150,105,0.015) 100%)" }}
      >
        <div className="mx-auto max-w-4xl">
          <h2 className="text-center text-[26px] font-[700] tracking-tight text-[var(--ic-ink)]">
            三步開始，不用重裝 OBS
          </h2>
          <div className="mt-11 grid gap-5 sm:grid-cols-3">
              {STEPS.map((s, i) => (
                <div
                  key={s.t}
                className="rounded-[14px] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)] p-7"
              >
                <span
                  className="flex h-9 w-9 items-center justify-center rounded-full text-[15px] font-[750] text-white"
                  style={{ background: ACCENT }}
                >
                  {i + 1}
                </span>
                <h3 className="mt-5 text-[15px] font-[700] leading-[1.5] text-[var(--ic-ink)]">{s.t}</h3>
                <p className="mt-2 text-[13px] leading-[1.8] text-[var(--ic-ink-muted)]">{s.d}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── 計費（子熙幣方案）──────────────────────────────
          ★ 之前這區只有一張「子熙幣儲值扣點」卡，沒有金額、沒有分級，
          訪客看不到要花多少、不同方案差在哪裡。
          現在直接渲染 lib/plans.ts 的 PLANS（Free/Pro/Creator/Studio，
          ZXC 計價），金額有單一來源，改價只改那一檔。*/}
      <section id="plans" className="mx-auto max-w-5xl px-5 py-20">
        <h2 className="text-center text-[26px] font-[700] tracking-tight text-[var(--ic-ink)]">
          方案
        </h2>
        <p className="mx-auto mt-3 max-w-[560px] text-center text-[14px] leading-[1.8] text-[var(--ic-ink-muted)]">
          以子熙幣（ZXC）計價，充值多少用多少。沒有月費、沒有合約，
          不想用了就不再充值，餘額不會過期作廢。
        </p>

        <div className="mt-11 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {PLANS.map((p) => (
            <div
              key={p.key}
              className={`rounded-[14px] border p-6 ${
                p.key === "free"
                  ? "border-[var(--ic-hairline)] bg-[var(--ic-surface-1)]"
                  : "border-[var(--ic-hairline-strong)] bg-[var(--ic-surface-1)]"
              }`}
              style={{ boxShadow: "0 1px 2px rgba(15,23,42,0.04)" }}
            >
              <h3 className="text-[15px] font-[700] tracking-tight text-[var(--ic-ink)]">{p.name}</h3>
              <p className="mt-2 text-[22px] font-[750] tracking-tight text-[var(--ic-ink)]">
                {formatPrice(p.monthly)}
                <span className="ml-1 text-[12px] font-[500] text-[var(--ic-ink-subtle)]">／月</span>
              </p>
              <ul className="mt-4 space-y-2 text-[13px] leading-[1.6] text-[var(--ic-ink-muted)]">
                {p.features.map((f) => (
                  <li key={f} className="flex gap-2">
                    <span className="text-[var(--ic-success)]">✓</span>
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div
          className="mt-6 overflow-hidden rounded-[16px] border border-[var(--ic-hairline)] bg-[var(--ic-surface-1)]"
        >
          <div className="border-t border-[var(--ic-hairline-tertiary)] px-7 py-6">
            <div className="space-y-3 text-[13px] leading-[1.7] text-[var(--ic-ink-muted)]">
              <div className="flex gap-3">
                <span className="font-[700] text-[#0f9d58]">免費</span>
                <span>聊天室、即時字幕、直播指令、抽獎、OBS 輸出（自由方案的公開頁與授權同樣免費）</span>
              </div>
              <div className="flex gap-3">
                <span className="font-[700]" style={{ color: "var(--ct-brand-strong)" }}>計點</span>
                <span>回放分析 —— 依影片長度計，用多少扣多少</span>
              </div>
              <div className="flex gap-3">
                <span className="font-[700] text-[var(--ct-brand-strong)]">直接付</span>
                <span>觀眾的斗內直接用子熙幣支付，不經過第三方金流</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── 結尾 CTA ──
           ★ 與 hero 同一套 ct-hero（墨黑 + 翡翠綠光暈），形成首尾呼應。*/}
      <section className="ct-hero relative overflow-hidden px-5 py-24 text-center">
        <h2 className="text-[clamp(24px,4.5vw,36px)] font-[750] tracking-tight text-white">
          下一場直播就用得上
        </h2>
        <p className="mx-auto mt-5 max-w-[460px] text-[14px] leading-[1.85] text-white/65">
          登入後馬上能取得 OBS 來源網址，先把聊天室和字幕掛上試一次。
        </p>
        <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
          <a href="https://api.zixilive.dpdns.org/api/auth/youtube" className="ct-btn ct-btn-on-dark">
            <TvMinimalPlay size={18} style={{ color: "#ff0033" }} /> Google 登入 <ArrowRight size={16} />
          </a>
          <a href="https://api.zixilive.dpdns.org/api/auth/twitch" className="ct-btn ct-btn-outline-dark">
            <Gamepad2 size={18} /> Twitch 登入 <ArrowRight size={16} />
          </a>
        </div>
        <p className="mt-10 text-[12px] text-white/30">熾台 CHITAI · 直播互動工具</p>
      </section>

      <footer id="support" className="border-t border-[var(--ct-line)] bg-white/60">
        <div className="mx-auto flex max-w-5xl flex-col gap-8 px-5 py-12 md:flex-row md:items-start md:justify-between">
          <div>
            <BrandMark size={32} wordmark />
            <p className="mt-3 max-w-xs text-[13px] text-[var(--ct-ink-subtle)]">一站式直播工具：斗內、聊天室、即時字幕與機器人。</p>
          </div>
          <div className="flex gap-12 text-[13px]">
            <div>
              <p className="mb-3 font-[650]">產品</p>
              <p className="mb-2"><a href="#tools" className="text-black/55 no-underline hover:text-black">工具</a></p>
              <p className="mb-2"><a href="https://api.zixilive.dpdns.org/api/auth/youtube" className="text-black/55 no-underline hover:text-black">控制台</a></p>
            </div>
            <div>
              <p className="mb-3 font-[650]">資源</p>
              <p className="mb-2"><a href="#tools" className="text-black/55 no-underline hover:text-black">工具</a></p>
              <p className="mb-2"><a href="#plans" className="text-black/55 no-underline hover:text-black">方案</a></p>
            </div>
            <div>
              <p className="mb-3 font-[650]">支援</p>
              <p className="mb-2"><a href="mailto:support@zixilive.dpdns.org" className="text-black/55 no-underline hover:text-black">聯絡我們</a></p>
            </div>
            <div>
              <p className="mb-3 font-[650]">法律</p>
              <p className="mb-2"><Link href="/privacy" className="text-black/55 no-underline hover:text-black">隱私權政策</Link></p>
              <p className="mb-2"><Link href="/terms" className="text-black/55 no-underline hover:text-black">服務條款</Link></p>
            </div>
          </div>
        </div>
        <p className="border-t border-black/5 px-5 py-4 text-center text-[12px] text-black/40">© 2026 熾台 CHITAI | 子熙幣儲值計費</p>
      </footer>
    </div>
  );
}
