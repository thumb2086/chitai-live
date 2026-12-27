import type { Metadata } from "next";
import { Bricolage_Grotesque, Geist_Mono, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";

/*
 * 字型策略（2026-12-20）：
 * 原本從 fontshare 載 Saans、再從 Google Fonts 載 Inter + Noto Sans TC，
 * 光是 Google Fonts 的 CSS 就有 512KB（Noto Sans TC 的 unicode-range 拆檔），
 * 而且是 render-blocking 的第三方請求。實測 fontshare 回傳 1 byte（Saans 根本沒載到）。
 *
 * 現在只保留一個拉丁字型 Inter，由 next/font 在 build 時下載、自架、
 * 產生最佳化的 @font-face；中日韓文字用系統字型（Windows 微軟正黑體、
 * macOS PingFang、Android Noto Sans CJK），不再下載數百 KB 的字型清單。
 */
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });
// 方向 C 字體三層（2026-12-24）：顯示層 Bricolage Grotesque、數字層 JetBrains Mono。
// 之前 globals.css / patch-c-*.css 都引用了這兩個名稱，但從未下載，
// 實際全部退回系統字。由 next/font 在 build 時下載並自架，不再連第三方字型 CDN。
const bricolage = Bricolage_Grotesque({
  variable: "--font-bricolage",
  subsets: ["latin"],
  display: "swap",
});
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL("https://www.zixilive.dpdns.org"),
  title: "熾台 CHITAI · 創作者控制中心",
  description: "熾台直播互動工具：斗內進度、聊天室、即時字幕等疊加層設定與 OBS 連結支援。以子熙幣儲值計費。",
  applicationName: "熾台 CHITAI",
  authors: [{ name: "熾台 CHITAI" }],
  openGraph: {
    type: "website",
    locale: "zh_TW",
    url: "https://www.zixilive.dpdns.org",
    siteName: "熾台 CHITAI",
    title: "熾台 CHITAI · 創作者控制中心",
    description: "熾台直播互動工具：斗內進度、聊天室、即時字幕等疊加層設定與 OBS 連結支援。以子熙幣儲值計費。",
    images: ["/css/brand-mark.svg"],
  },
  twitter: {
    card: "summary",
    title: "熾台 CHITAI · 創作者控制中心",
    description: "熾台直播互動工具：斗內進度、聊天室、即時字幕等疊加層設定與 OBS 連結支援。",
    images: ["/css/brand-mark.svg"],
  },
  robots: { index: true, follow: true },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-TW" className={`${inter.variable} ${geistMono.variable} ${bricolage.variable} ${jetbrainsMono.variable}`}>
      <head>
        {/*
         * 只預先連線到 API（登入、dashboard 資料都打這個 origin），
         * 讓登入時少一次 DNS + TLS handshake。
         *
         * dashboard 的 800KB 樣式表不在這裡載入：那是 dashboard 專用的，
         * 由 src/components/DashboardStyles.tsx 在 /dashboard 底下才掛上。
         */}
        <link rel="preconnect" href="https://api.zixilive.dpdns.org" crossOrigin="anonymous" />
        {/* 方向 C 公開頁夜色深色版：在 globals 之後載入，只作用在 [data-pc-public] 與其彈窗，
            不覆蓋後台 [data-livecore-entry="dashboard"]（後台淺色由 patch-c-light.css 負責）。 */}
        {/* 刻意保留：Patch CSS 的路徑與 ?v= 版本號是部署契約（direction C），不經 Next bundler 改名 */}
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/css/patch-c-public.css?v=20261224" />
        <link rel="icon" type="image/svg+xml" href="/css/brand-mark.svg" />
        <link rel="apple-touch-icon" href="/css/brand-mark.svg" />
        <link rel="manifest" href="/manifest.json" />
      </head>
      <body>{children}</body>
    </html>
  );
}
