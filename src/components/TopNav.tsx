"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import AuthModal from "./AuthModal";
import BrandMark from "./BrandMark";
import { api, authHeaders } from "@/lib/api";
import { clearUser, loadUser, readToken } from "./user-session";

export default function TopNav() {
  const pathname = usePathname();
  const [userName, setUserName] = useState("");
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    if (!readToken()) { setReady(true); return; }
    // 與 RequireAuth / Sidebar 共用同一份 /api/v1/user 結果（見 user-session.ts）
    loadUser()
      .then((u) => setUserName(String(u?.name ?? "")))
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);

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
    <header className="top-nav">
      <Link href="/dashboard" data-link="" className="logo-link" aria-label="熾台 CHITAI 控制中心" prefetch={false}>
        <BrandMark size={32} />
        <span className="logo-text">熾台 控制中心</span>
      </Link>

      <nav className="top-nav-links" aria-label="控制台快捷入口">
        <Link
          href="/dashboard"
          data-link=""
          className={`top-nav-entry${pathname === "/dashboard" ? " is-active" : ""}`}
          aria-current={pathname === "/dashboard" ? "page" : undefined}
         prefetch={false}>
          <span>控制中心</span>
        </Link>
      </nav>

      <div className="user-menu">
        {ready && userName && <span className="user-name">{userName}</span>}
        {ready && userName ? (
          <button type="button" className="ghost-button top-nav-button" onClick={logout}>
            登出
          </button>
        ) : (
          !ready && <span />
        )}
        {!userName && ready && <AuthModal />}
      </div>
    </header>
  );
}
