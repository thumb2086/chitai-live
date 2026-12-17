"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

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
          }
          q.delete("code");
        }
        // 舊格式（?token=）仍接受，避免已分送的連結失效。
        const qt = q.get("token");
        if (qt) {
          localStorage.setItem("chitai_token", qt);
          document.cookie = `token=${qt}; path=/; max-age=604800; Secure; SameSite=Lax`;
          q.delete("token");
        }
        if (qc || qt) {
          const clean = `${window.location.pathname}${q.toString() ? "?" + q.toString() : ""}${window.location.hash}`;
          window.history.replaceState(null, "", clean);
        }
      } catch {}
      const token = localStorage.getItem("chitai_token") || (document.cookie.match(/token=([^;]+)/)?.[1] ?? "");
      if (!token) { router.replace("/"); return; }
      try {
        const r = await fetch("https://api.zixilive.dpdns.org/api/v1/user", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (r.ok) setOk(true); else router.replace("/");
      } catch { router.replace("/"); }
    })();
  }, []);

  if (!ok) return <div className="flex min-h-screen items-center justify-center bg-[var(--ic-canvas)] text-[14px] text-[var(--ic-ink-muted)]">檢查登入中…</div>;
  return <>{children}</>;
}