"use client";

// 公開個人頁（靜態導出版）
//
// 為什麼不是 /[username]：靜態導出必須在 build 時就決定所有路徑，
// [username] 只能預生成寫死的那幾個帳號，其他使用者永遠 404。
// 改成單一 /u 頁面 + client 端解析網址：
//   /u/thumb        → 由 Cloudflare Pages 的 rewrite（/u/* → /u.html 200）送進來，
//                     頁面再從 pathname 取帳號
//   /u?name=thumb   → 直接帶 query
// /@thumb 則由 _redirects 301 到 /u/thumb。

import { useEffect, useState } from "react";
import PublicProfileClient from "../[username]/profile";

function nameFromLocation(): string {
  if (typeof window === "undefined") return "";
  const q = new URLSearchParams(window.location.search).get("name");
  if (q) return q.trim();
  const seg = window.location.pathname.split("/").filter(Boolean); // ['u','thumb']
  return (seg[1] || "").trim();
}

export default function PublicProfileByQuery() {
  const [username, setUsername] = useState<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    setUsername(nameFromLocation());
  }, []);

  if (username === null) return null;
  if (!username) {
    return (
      <main className="min-h-screen bg-[var(--ic-canvas)] px-5 py-24 text-center text-[14px] text-[var(--ic-ink-muted)]">
        找不到這個使用者。
      </main>
    );
  }
  return <PublicProfileClient username={username} />;
}
