"use client";

import { useSyncExternalStore } from "react";
import DonateForm from "./[username]/DonateForm";

// Pages 改寫後瀏覽器仍保留原網址，不能從建置時的路由參數判斷收款人。
function readUsername() {
  const match = window.location.pathname.match(/^\/donate\/([^/]+)\/?$/);
  try {
    const name = decodeURIComponent(match?.[1] ?? "").replace(/^@/, "");
    return name.includes("/") ? "" : name;
  } catch {
    return "";
  }
}

function subscribe(refresh: () => void) {
  window.addEventListener("popstate", refresh);
  return () => window.removeEventListener("popstate", refresh);
}

export default function DonateEntry() {
  const username = useSyncExternalStore(subscribe, readUsername, () => null);

  return (
    <div data-pc-public="donate" className="pc-donate">
      <div className="pc-donate-inner">
        {username === null ? <p role="status">正在載入斗內頁…</p> : username ? (
          <DonateForm key={username} username={username} />
        ) : <p>請從創作者的斗內連結進入。</p>}
        <p className="pc-donate-foot">由 熾台 提供技術支援</p>
      </div>
    </div>
  );
}
