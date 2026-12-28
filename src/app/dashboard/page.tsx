"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Globe, Cable, MessageSquare, Target, Bell, Monitor,
  BarChart3, Terminal, Trophy, Wallet, Check, ArrowRight, Gift, Captions, type LucideIcon,
} from "lucide-react";
import { api, authHeaders } from "@/lib/api";
import { loadUser } from "@/components/user-session";
import { Loading, Badge } from "@/components/ui";

type DashObsSource = { key?: string; enabled?: boolean; [k: string]: unknown };
type DashGiveaway = { enabled?: boolean; entrants?: unknown[] };
type DashData = {
  user?: Record<string, unknown>;
  conn?: Record<string, { connected?: boolean }>;
  don?: { goals?: unknown[] };
  commands?: unknown[];
  obs?: DashObsSource[];
  giveaways?: DashGiveaway[];
  [k: string]: unknown;
};

type Feature = {
  label: string;
  href: string;
  icon: LucideIcon;
  status: (d: DashData) => { ready: boolean; text: string };
};

/* ★ 2026-10-14：13 張 → 12 張，並修掉一個用錯圖示的問題。
 *
 * 移除的是「即時比分板」（已搬到 src/app/_archive/，選單也拿掉了）。
 * 「同時觀看人數」保留 —— 它是 OBS 疊加層，屬於直播中會用到的。
 */
const FEATURES: Feature[] = [
  { label: "觀眾斗內頁設定", href: "/dashboard/public-page", icon: Globe, status: (d) => ({ ready: !!d?.publicPage, text: d?.publicPage ? "已啟用" : "未啟用" }) },
  { label: "平台串接", href: "/dashboard/connections", icon: Cable, status: (d) => {
      const on = ["twitch", "youtube"].filter((p) => d?.conn?.[p]?.connected);
      return { ready: on.length > 0, text: on.length ? on.join(" / ") : "未串接" };
    } },
  { label: "聊天室", href: "/dashboard/chat", icon: MessageSquare, status: (d) => ({ ready: !!overlayOn(d, "chat"), text: overlayOn(d, "chat") ? "已啟用" : "已停用" }) },
  { label: "斗內進度條", href: "/dashboard/donations", icon: Target, status: (d) => {
      const n = d?.don?.goals?.length ?? 0;
      return { ready: n > 0, text: n ? `${n} 個目標` : "未設定" };
    } },
  { label: "斗內通知", href: "/dashboard/donations/alerts", icon: Bell, status: (d) => ({ ready: !!overlayOn(d, "donation-alert"), text: overlayOn(d, "donation-alert") ? "已啟用" : "已停用" }) },
  // ★ 這張卡原本用 MessageSquare，跟「聊天室」同一個圖示 ——
  //   兩張卡看起來一模一樣。字幕就該是字幕的圖示。
  { label: "即時字幕", href: "/dashboard/subtitles", icon: Captions, status: (d) => ({ ready: !!overlayOn(d, "captions"), text: overlayOn(d, "captions") ? "已啟用" : "已停用" }) },
  { label: "同時觀看人數", href: "/dashboard/live-viewers", icon: BarChart3, status: (d) => ({ ready: !!overlayOn(d, "live-viewers"), text: overlayOn(d, "live-viewers") ? "已啟用" : "已停用" }) },
  { label: "OBS 輸出", href: "/dashboard/obs", icon: Monitor, status: (d) => {
      const on = (d?.obs ?? []).filter((s) => s.enabled).length;
      return { ready: on > 0, text: `${on} 個啟用` };
    } },
  { label: "直播指令機器人", href: "/dashboard/commands", icon: Terminal, status: (d) => {
      const n = d?.commands?.length ?? 0;
      return { ready: n > 0, text: n ? `${n} 個指令` : "尚未建立" };
    } },
  { label: "抽獎活動", href: "/dashboard/giveaways", icon: Gift, status: (d) => {
      const gs = d?.giveaways ?? [];
      const open = gs.filter((g) => g.enabled).length;
      const total = gs.reduce((n: number, g) => n + (g.entrants?.length ?? 0), 0);
      return { ready: open > 0, text: open > 0 ? `${open} 個進行中 · ${total} 報名` : gs.length ? "全部停用" : "尚未建立" };
    } },
  { label: "斗內紀錄", href: "/dashboard/donations/records", icon: Trophy, status: () => ({ ready: true, text: "查看" }) },
  { label: "子熙幣錢包", href: "/dashboard/zixi", icon: Wallet, status: (d) => ({ ready: !!d?.user?.zixiWallet, text: d?.user?.zixiWallet ? "已設定" : "未設定" }) },
];

const STEPS = [
  { num: 1, title: "串接你的平台", desc: "連結 Twitch 或 YouTube 帳號", href: "/dashboard/connections" },
  { num: 2, title: "設定疊加層", desc: "聊天室、字幕、斗內進度條", href: "/dashboard/chat" },
  { num: 3, title: "串接 ZIXI 錢包", desc: "接收 ZXC / YJC 贊助", href: "/dashboard/zixi" },
  { num: 4, title: "輸出到 OBS", desc: "取得 Browser Source 網址", href: "/dashboard/obs" },
];

/* 卡片副標：原本直接印 href（/dashboard/public-page），對使用者沒有意義。 */
const FEATURE_DESC: Record<string, string> = {
  "/dashboard/public-page": "公開斗內頁的外觀與開關",
  "/dashboard/connections": "Twitch、YouTube 授權狀態",
  "/dashboard/chat": "聊天室疊加層",
  "/dashboard/donations": "斗內目標與進度",
  "/dashboard/donations/alerts": "斗內通知動畫",
  "/dashboard/subtitles": "即時字幕疊加層",
  "/dashboard/live-viewers": "同時觀看人數",
  "/dashboard/obs": "OBS 瀏覽來源網址",
  "/dashboard/commands": "觀眾指令與回覆",
  "/dashboard/giveaways": "抽獎與報名名單",
  "/dashboard/donations/records": "收到的每一筆斗內",
  "/dashboard/zixi": "ZXC / YJC 餘額與連線",
};

function overlayOn(d: DashData, key: string) {
  return (d?.obs ?? []).find((s) => s.key === key)?.enabled === true;
}

export default function DashboardPage() {
  const [data, setData] = useState<DashData>({});
  const [onboard, setOnboard] = useState<Record<string, unknown> | null>(null);
  // ready 只看「畫面需要的關鍵資料」（onboard + user），
  // 其餘卡片（斗內、指令、OBS、抽獎）各自回來各自更新。
  // 原本是 Promise.all 全部等完才畫 —— 只要 /api/v1/obs 慢（實測 1.4 秒），
  // 整個控制中心就白屏到那個時候。
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    const put = (patch: Record<string, unknown>) => { if (alive) setData((d) => ({ ...d, ...patch })); };

    loadUser().then((u) => put({ user: u })).catch(() => {});
    api.getOnboard()
      .then((o) => { if (alive) setOnboard((o as Record<string, unknown>) ?? null); })
      .catch(() => {})
      .finally(() => { if (alive) setReady(true); });
    api.getConnections().then((c) => put({ conn: c })).catch(() => {});
    api.getDonations().then((don) => put({ don })).catch(() => {});
    api.getCommands().then((cmd) => put({ commands: (cmd as { commands?: unknown[]; data?: { commands?: unknown[] } })?.commands ?? (cmd as { data?: { commands?: unknown[] } }).data?.commands ?? [] })).catch(() => {});
    fetch("https://api.zixilive.dpdns.org/api/v1/obs", { headers: authHeaders() })
      .then((r) => r.json())
      .then((obs) => put({ obs: (obs as { sources?: DashObsSource[]; data?: { sources?: DashObsSource[] } }).sources ?? (obs as { data?: { sources?: DashObsSource[] } }).data?.sources ?? [] }))
      .catch(() => {});
    api.getGiveaways().then((gw) => put({ giveaways: (gw as { giveaways?: DashGiveaway[]; data?: { giveaways?: DashGiveaway[] } })?.giveaways ?? (gw as { data?: { giveaways?: DashGiveaway[] } }).data?.giveaways ?? [] })).catch(() => {});

    return () => { alive = false; };
  }, []);

  const toggleStep = async (idx: number) => {
    if (!onboard) return;
    const key = `step${idx + 1}`;
    const next = { ...onboard, [key]: !onboard[key] };
    setOnboard(next);
    const saved = await api.saveOnboard(next).catch(() => next as Record<string, unknown>);
    setOnboard(saved as Record<string, unknown>);
  };

  if (!ready) return <Loading />;

  const doneCount = onboard
    ? [onboard.step1, onboard.step2, onboard.step3, onboard.step4].filter(Boolean).length
    : 0;
  const allDone = doneCount === STEPS.length;
  const name = data?.user?.name;
  const progressPct = Math.round((doneCount / STEPS.length) * 100);

  return (
    <>
      <header className="creator-profile-header">
        <div>
          <h1>控制中心</h1>
          <p className="subtitle">
            {name ? `${name}，歡迎回來。` : "歡迎回來。"}
            {allDone ? "所有功能都已就緒，可以開始直播了。" : "完成下面的快速開始，就可以開始直播。"}
          </p>
        </div>
        <div className="progress-track" style={{ minWidth: 220, flex: 1, marginLeft: 24, alignSelf: "center" }}>
          <div className="progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
        <span className="settings-note">{progressPct}%</span>
      </header>

      <section>
        <div className="section-heading">
          <h2>快速開始</h2>
          <span className="settings-note">{doneCount} / {STEPS.length}</span>
        </div>

        <div className="feature-grid-mini">
          {STEPS.map((step, idx) => {
            const done = onboard ? onboard[`step${idx + 1}`] : false;
            return (
              <div className={`feature-card ${done ? "is-complete" : ""}`} key={step.num}>
                <div className="section-title-row">
                  <button
                    type="button"
                    className={`member-badge member-badge-toggle ${done ? "status-ok" : ""}`}
                    onClick={() => toggleStep(idx)}
                    aria-label="toggle-step"
                    title={done ? "已完成（點擊取消）" : "點擊標記完成"}
                  >
                    {done ? <Check size={13} /> : step.num}
                  </button>
                  <span className="settings-note">{done ? "已完成" : "點擊編號標記"}</span>
                </div>
                <Link href={step.href} className="feature-card-link" prefetch={false}>
                  <strong>{step.title}</strong>
                  <span className="row-subtitle">{step.desc}</span>
                  <span className="row-meta">
                    <ArrowRight size={14} />
                  </span>
                </Link>
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <div className="section-heading">
          <h2>功能總覽</h2>
          <span className="settings-note">{FEATURES.length} 個模組</span>
        </div>

        <div className="feature-grid">
          {FEATURES.map((f) => {
            const st = f.status(data);
            const Icon = f.icon;
            return (
              <Link key={f.href} href={f.href} className="feature-card-link" prefetch={false}>
                <article className="feature-card">
                  <div className="section-title-row">
                    <span className="member-badge">
                      <Icon size={16} />
                    </span>
                    <Badge tone={st.ready ? "ok" : "neutral"}>{st.text}</Badge>
                  </div>
                  <strong className="row-title">{f.label}</strong>
                  <span className="row-subtitle">{FEATURE_DESC[f.href] ?? f.href}</span>
                </article>
              </Link>
            );
          })}
        </div>
      </section>
    </>
  );
}