"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { clearUser, loadUser, readToken, rememberUser } from "./user-session";

/**
 * 登入守門員。
 *
 * 2026-12-20：token 交換（OAuth code / ?token=）留在這裡，
 * 但「這個 token 有效嗎」改走 user-session 的共用快取，
 * 不再自己打一次 /api/v1/user（TopNav、Sidebar、首頁也會用到同一份結果）。
 */
export default function RequireAuth({ children }: { children: React.ReactNode }) {
  const [ok, setOk] = useState(false);
  const router = useRouter();

  useEffect(() => {
    (async () => {
      try {
        const q = new URLSearchParams(window.location.search);
        // OAuth callback 現在帶的是一次性 code（不再把 JWT 放在網址上）。
        // code 換 token：成功後存起來，再把 code 從網址移除。
        const qc = q.get("code");
        if (qc) {
          const r = await fetch("https://api.zixilive.dpdns.org/api/auth/oauth/exchange", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: qc }),
          });
          const d = await r.json().catch(() => null);
          const tk = d?.data?.token;
          if (tk) {
            localStorage.setItem("chitai_token", tk);
            if (d.data.refresh_token) localStorage.setItem("chitai_refresh", d.data.refresh_token);
            document.cookie = `token=${tk}; path=/; max-age=604800; Secure; SameSite=Lax`;
            clearUser();
            if (d.data.user) rememberUser(d.data.user);
          }
          q.delete("code");
        }
        // 舊格式（?token=）仍接受，避免已分送的連結失效。
        const qt = q.get("token");
        if (qt) {
          localStorage.setItem("chitai_token", qt);
          document.cookie = `token=${qt}; path=/; max-age=604800; Secure; SameSite=Lax`;
          clearUser();
          q.delete("token");
        }
        if (qc || qt) {
          const clean = `${window.location.pathname}${q.toString() ? "?" + q.toString() : ""}${window.location.hash}`;
          window.history.replaceState(null, "", clean);
        }
      } catch {}
      if (!readToken()) {
        router.replace("/");
        return;
      }
      try {
        await loadUser();
        setOk(true);
      } catch {
        router.replace("/");
      }
    })();
  }, [router]);

  if (!ok)
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--ic-canvas)] text-[14px] text-[var(--ic-ink-muted)]">
        檢查登入中…
      </div>
    );
  return <>{children}</>;
}
