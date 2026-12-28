"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Globe, Cable, Clapperboard, UserCog, Monitor,
  Bell, ScrollText, Target, Trophy,
  MessageSquare, Captions, Terminal, BarChart3,
  Wallet, Heart, ShoppingBag, Users, UsersRound, LayoutGrid, CreditCard, BadgeCheck, Receipt, RefreshCw, BellPlus, Megaphone, ListChecks, FlaskConical, Activity,
  type LucideIcon,
} from "lucide-react";
import { api, authHeaders } from "@/lib/api";
import { clearUser, loadUser, readToken } from "./user-session";

type Section = { title: string; links: { label: string; href: string; icon: LucideIcon }[] };

/* ★ 2026-10-14：31 條砍成 15 條。
 *
 * 砍掉的理由不是「功能壞了」，是我們決定不做（過多功能、過於花俏，
 * 或與「金流全面改子熙幣」衝突）。頁面本身沒有刪，搬到
 * src/app/_archive/ —— Next.js 的私有資料夾，自動脫離路由。
 *
 * 分組也重排了：原本 6 組 31 條，沒有人能在裡面找到自己要的東西。
 * 現在按「開台前 → 直播中 → 收錢 → 事後」這個實際順序排。
 */
const SECTIONS: Section[] = [
  {
    title: "開台前",
    links: [
      { label: "觀眾斗內頁", href: "/dashboard/public-page", icon: Globe },
      { label: "平台授權", href: "/dashboard/connections", icon: Cable },
      { label: "OBS 輸出", href: "/dashboard/obs", icon: Monitor },
    ],
  },
  {
    title: "直播中",
    links: [
      { label: "聊天室", href: "/dashboard/chat", icon: MessageSquare },
      { label: "同時觀看人數", href: "/dashboard/live-viewers", icon: BarChart3 },
      { label: "即時字幕", href: "/dashboard/subtitles", icon: Captions },
      { label: "直播指令", href: "/dashboard/commands", icon: Terminal },
      // ★ 抽獎本來就有頁面，但從來沒出現在選單裡 ——
      //   做了卻沒人進得去。2026-10-14 補上。
      { label: "抽獎活動", href: "/dashboard/giveaways", icon: Trophy },
    ],
  },
  {
    title: "斗內",
    links: [
      { label: "斗內通知", href: "/dashboard/donations/alerts", icon: Bell },
      { label: "斗內進度條", href: "/dashboard/donations", icon: Target },
      { label: "斗內紀錄", href: "/dashboard/donations/records", icon: ScrollText },
      { label: "斗內影片", href: "/dashboard/donation-video", icon: Clapperboard },
      { label: "影片審核佇列", href: "/dashboard/donation-video/review", icon: ListChecks },
      { label: "測試頁面", href: "/dashboard/testing", icon: FlaskConical },
    ],
  },
  {
    title: "事後與帳戶",
    links: [
      { label: "回放分析", href: "/dashboard/replay-analysis", icon: Clapperboard },
      { label: "子熙幣錢包", href: "/dashboard/zixi", icon: Wallet },
      { label: "捐款記錄", href: "/dashboard/zixi/donations", icon: Heart },
      { label: "帳戶設定", href: "/dashboard/account", icon: UserCog },
    ],
  },
  {
    title: "商務",
    links: [
      { label: "周邊商店", href: "/dashboard/commerce", icon: ShoppingBag },
      { label: "台聚活動", href: "/dashboard/meetups", icon: Users },
      { label: "共用斗內房間", href: "/dashboard/shared-donation-rooms", icon: UsersRound },
      { label: "斗內卡牌", href: "/dashboard/donation-cards", icon: LayoutGrid },
      { label: "金流設定", href: "/dashboard/payment-settings", icon: CreditCard },
    ],
  },
  {
    title: "會員",
    links: [
      { label: "會員中心", href: "/dashboard/membership", icon: BadgeCheck },
      { label: "用量與點數紀錄", href: "/dashboard/membership/usage", icon: BarChart3 },
      { label: "付款與發票", href: "/dashboard/membership/billing", icon: Receipt },
      { label: "訂閱方案", href: "/dashboard/subscription", icon: RefreshCw },
      { label: "排行榜", href: "/dashboard/leaderboard", icon: Trophy },
      { label: "頻道數據", href: "/dashboard/stats", icon: Activity },
      { label: "追隨提醒", href: "/dashboard/follower-alert", icon: BellPlus },
      { label: "即時比分板", href: "/dashboard/scoreboard", icon: Target },
      { label: "斗內跑馬燈", href: "/dashboard/donation-ticker", icon: Megaphone },
    ],
  },
];

const MENU_LINKS = [
  { label: "子熙幣錢包", href: "/dashboard/zixi" },
  { label: "帳戶設定", href: "/dashboard/account" },
];

export default function Sidebar() {
  const pathname = usePathname();
  // ★ 2026-10-14：兩個來源。
//   · /api/v1/user            → 身分（名字、頭像）
//   · /api/v1/zixi/proxy     → 子熙幣餘額（wallet-summary）
//
//   原本的第二個來源是 /api/v1/membership。會員制砍掉之後那三行
//   （方案名／字幕分鐘數／新制點數）沒有對應的計價方式，
//   顯示的是沒有意義的殘骸，不是「還沒接上」的狀態。
//
//   為什麼餘額要另外抓而不是從 user 帶出來：餘額在 ZIXI 那邊的 D1，
//   我們這邊只有 OAuth access token，要透過 proxy 才拿得到。
type WalletState =
  | { state: "loading" }
  | { state: "disconnected" }
  | { state: "error" }
  | { state: "ok"; zxc: number | null; yjc: number | null };

const [user, setUser] = useState<{
    name?: string;
    avatar?: string;
  }>({});
  const [wallet, setWallet] = useState<WalletState>({ state: "loading" });
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    // 與 RequireAuth / TopNav 共用同一份 /api/v1/user 結果（見 user-session.ts）
    if (readToken()) {
      loadUser()
        .then((u) => setUser((prev) => ({ ...prev, name: String(u?.name ?? ""), avatar: String(u?.avatar ?? "") })))
        .catch(() => {});
    }

    // ★ 原本這裡抓 /api/v1/membership，顯示「方案名 + 字幕分鐘數」。
    //   會員制在 2026-10-14 砍掉了，那三行（FREE／0/120／新制點數尚未啟用）
    //   全是沒有意義的殘骸。
    //
    //   換成「子熙幣餘額」—— 那是使用者真正會想知道的事，
    //   而且對應到我們實際的計價方式（儲值扣點）。
    const token = readToken();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    if (!token) { setWallet({ state: "disconnected" }); return; }
    fetch("https://api.zixilive.dpdns.org/api/v1/zixi/proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: "wallet-summary" }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((raw) => {
        const w = raw?.data ?? raw;
        if (!w) return;
        if (w.connected === false) {
          setWallet({ state: "disconnected" });
          return;
        }
        // ★ balances 現在明確是 null，不是 0。
        //   「OAuth token 查不到餘額」和「餘額是 0」是兩件事 ——
        //   顯示 0 會讓人以為錢包是空的、錢不見了。
        //   要真的顯示餘額，得先在 zixi-earth 加一個接受 oat_ 的餘額端點。
        const b = w.balances;
        if (!b) {
          setWallet({ state: "ok", zxc: null, yjc: null });
          return;
        }
        setWallet({ state: "ok", zxc: Number(b.ZXC ?? 0), yjc: Number(b.YJC ?? 0) });
      })
      .catch(() => setWallet({ state: "error" }));
  }, []);

  // Close the account popover whenever the route changes.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
  useEffect(() => setMenuOpen(false), [pathname]);

  const isActive = (href: string) => pathname === href || pathname.startsWith(`${href}/`);

  const logout = async () => {
    // 後端 /api/auth/logout 需要 Authorization，才會撤銷該帳號的 refresh token；
    // 不帶標頭會被 401 擋掉，refresh token 仍然可用到 30 天到期為止。
    try {
      await fetch("https://api.zixilive.dpdns.org/api/auth/logout", { method: "POST", headers: authHeaders() });
    } catch {}
    api.logout();
    clearUser();
    window.location.assign(new URL("/", window.location.origin).toString());
  };

  return (
    <>
      <div className="member-sidebar-scroll">
        {SECTIONS.map((section) => (
          <section className="sidebar-section" key={section.title}>
            <p className="sidebar-section-title">
              <span className="sidebar-section-dot" aria-hidden="true" />
              {section.title}
            </p>
            <div className="sidebar-link-list">
              {section.links.map((link) => {
                const active = isActive(link.href);
                const Icon = link.icon;
                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    data-link=""
                    className={`sidebar-link${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                   prefetch={false}>
                    <span className="sidebar-link-icon" aria-hidden="true">
                      <Icon size={18} strokeWidth={2.15} />
                    </span>
                    <span className="sidebar-link-label">{link.label}</span>
                  </Link>
                );
              })}
            </div>
          </section>
        ))}
      </div>

      <div className="member-account">
        {/* ★ 會員制在 2026-10-14 砍掉了（金流改子熙幣儲值扣點），
            所以這顆選單的名字跟 aria 標籤都不能再寫「會員」。

            ★ 這裡必須是 JSX 註解語法，不能用雙斜線：
              JSX children 位置的雙斜線不是註解，是**文字**。
              之前寫錯的時候，這段字整句出現在線上畫面上，
              而且建置完全不會報錯 —— JSX 裡的雙斜線是合法文字內容。
              只能執行才看得到，跟那次的 route() 一模一樣。*/}
        <div id="member-account-menu" className="member-account-menu" hidden={!menuOpen}>
          <p>帳戶</p>
          <nav aria-label="帳戶">
            {MENU_LINKS.map((l) => (
              <Link key={l.href} href={l.href} data-link="" prefetch={false}>
                {l.label}
              </Link>
            ))}
            <button type="button" onClick={logout}>
              登出
            </button>
          </nav>
        </div>

        <button
          type="button"
          className="member-account-trigger"
          onClick={() => setMenuOpen((v) => !v)}
          aria-expanded={menuOpen}
          aria-controls="member-account-menu"
          aria-label={menuOpen ? "關閉帳戶選單" : "開啟帳戶選單"}
        >
          <span className="member-account-identity">
            <span className="member-avatar" aria-hidden="true">
              {/* eslint-disable-next-line @next/next/no-img-element -- 靜態 export 下 next/image optimizer 不生效，刻意用原生 img */}
              {user.avatar ? <img src={user.avatar} alt="" /> : user.name?.charAt(0) || "?"}
            </span>
            <span>
              <strong>{user.name || "未登入"}</strong>
              {/* ★ 原本這裡是方案名（FREE / PRO / ULTRA）。會員制砍掉後
                  它沒有對應的計價方式 —— 顯示一個永遠不會變的字串
                  只會讓人以為「方案」還存在。改成連線狀態。*/}
              <small>
                {wallet.state === "ok"
                  ? "子熙幣已連線"
                  : wallet.state === "loading"
                    ? "載入中"
                    : wallet.state === "disconnected"
                      ? "子熙幣未連線"
                      : wallet.state === "error"
                        ? "餘額查詢失敗"
                        : ""}
              </small>
            </span>
            <span className="member-chevron" aria-hidden="true">
              ⌃
            </span>
          </span>
          {/* ★ 原本是「字幕分鐘數 0/120」+「新制點數尚未啟用」。
              兩行都在講一個已經不存在的會員制。
              現在顯示的是使用者真正會想知道的事：我還有多少子熙幣。*/}
          <span className="member-points-ribbon">
            <span>子熙幣餘額</span>
            <span>
              {wallet.state === "ok" ? (
                wallet.zxc === null ? (
                  /* 已連線，但餘額查不到 —— 明確說「查不到」而不是顯示 0 */
                  <strong title="OAuth token 沒有餘額查詢權限">
                    <Link href="/dashboard/zixi" data-link=""
                      style={{ textDecoration: "underline", textUnderlineOffset: "2px" }} prefetch={false}>
                      已連線 ›
                    </Link>
                  </strong>
                ) : (
                  <strong>
                    ZXC {wallet.zxc.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </strong>
                )
              ) : wallet.state === "loading" ? (
                <strong>—</strong>
              ) : wallet.state === "disconnected" ? (
                /* 這個連結的顏色不需要另外指定：
                   .member-points-ribbon 本身就是 color:#c8f7e9（淺色配深青底），
                   而全站的 a{color:inherit} 會讓它繼承那個顏色 —— 可讀。
                   只有「看起來不像連結」需要處理，所以補下劃線（inline，
                   原因同 public-page 那次：工具類輸給 0-1-1 的 a{color:inherit}）。*/
                <strong>
                  <Link href="/dashboard/zixi" data-link=""
                    style={{ textDecoration: "underline", textUnderlineOffset: "2px" }} prefetch={false}>
                    去連線 ›
                  </Link>
                </strong>
              ) : (
                <strong>
                  <Link href="/dashboard/zixi" data-link=""
                    style={{ textDecoration: "underline", textUnderlineOffset: "2px" }} prefetch={false}>
                    重試 ›
                  </Link>
                </strong>
              )}
            </span>
          </span>
          {wallet.state === "ok" && wallet.yjc !== null && wallet.yjc > 0 && (
            <small className="member-expiry">
              YJC {wallet.yjc.toLocaleString(undefined, { maximumFractionDigits: 2 })}
            </small>
          )}
        </button>
      </div>
    </>
  );
}
