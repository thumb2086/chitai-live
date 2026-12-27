"use client";
import Link from "next/link";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { clearUser, loadUser, readToken, rememberUser } from "./user-session";

/**
 * 登入守門員。
 *
 * 2026-12-20：token 交換（OAuth code / ?token=）留在這裡，
 * 但「這個 token 有效嗎」改走 user-session 的共用快取，
 * 不再自己打一次 /api/v1/user（TopNav、Sidebar、首頁也會用到同一份結果）。
 *
 * 2026-12-21（React #310／第一次 ZIXI 登入停在原地）：
 *   - hooks 一律在 early return 之前（本檔每次 render 都是 useState×2 → useEffect）。
 *   - code 換 token 成功後直接 `location.replace()` 到乾淨的目的地
 *     （/dashboard…），不再留在 `?code=…` 的頁面等下一輪 render。
 *   - 換 token 失敗、或 callback 帶回 error= 時，不再默默 `router.replace("/")`
 *     （使用者只會看到首頁，不知道發生什麼事），改成顯示原因與下一步。
 */
const EXCHANGE_URL = "https://api.zixilive.dpdns.org/api/auth/oauth/exchange";

const CALLBACK_ERRORS: Record<string, string> = {
  invalid_state: "授權連結已過期（或已被使用），請重新按一次登入。",
  zixi_denied: "你在 ZIXI 授權頁按了拒絕。",
  zixi_already_linked: "這個 ZIXI 帳號已經連結到另一個熾台帳號。",
  identity_lookup_failed: "子熙身分服務暫時無法查詢；為避免建立重複帳號，這次登入已中止，請稍後再試。",
  user_create_failed: "建立本機帳號失敗，請稍後再試或聯絡管理員。",
  token_exchange_failed: "ZIXI 拒絕了這次授權，請確認 ZIXI 應用程式狀態。",
  userinfo_failed: "ZIXI 沒有回傳使用者身分，請再試一次。",
  missing_client_secret: "伺服器沒有設定 ZIXI 應用程式金鑰，請聯絡管理員。",
  no_code: "ZIXI 沒有回傳授權碼，授權可能已被取消。",
  not_logged_in: "你連線 ZIXI 時沒有登入熾台，請先登入再試一次。",
};

export default function RequireAuth({ children }: { children: React.ReactNode }) {
  const [ok, setOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  useEffect(() => {
    let alive = true;
    (async () => {
      const q = new URLSearchParams(window.location.search);
      // OAuth callback 現在帶的是一次性 code（不再把 JWT 放在網址上）。
      const qc = q.get("code");
      const qt = q.get("token");
      const qe = q.get("error");

      if (qc) {
        try {
          const r = await fetch(EXCHANGE_URL, {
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
            // 用完整導覽換掉帶 code 的網址：帶著 token 重新載入目的地，
            // 不會停在「有 code 但沒 render」的空白頁。
            const dest = window.location.pathname.startsWith("/dashboard")
              ? window.location.pathname
              : "/dashboard";
            window.location.replace(dest);
            return;
          }
          if (alive) {
            setError(
              r.status === 401
                ? "登入碼已過期或已使用過，請重新登入。"
                : `登入碼兌換失敗（HTTP ${r.status}${d?.error ? `：${d.error}` : ""}）`,
            );
          }
          return;
        } catch {
          if (alive) setError("無法連線到登入服務，請檢查網路後再試一次。");
          return;
        }
      }

      // 舊格式（?token=）仍接受，避免已分送的連結失效。
      if (qt) {
        localStorage.setItem("chitai_token", qt);
        document.cookie = `token=${qt}; path=/; max-age=604800; Secure; SameSite=Lax`;
        clearUser();
      }
      if (qt) {
        const clean = `${window.location.pathname}${window.location.hash}`;
        window.history.replaceState(null, "", clean);
      }

      if (!readToken()) {
        // callback 明確帶回錯誤時把它講出來，而不是把人丟回首頁裝沒事。
        if (qe) {
          if (alive) setError(CALLBACK_ERRORS[qe] || `登入失敗（${qe}）`);
          return;
        }
        router.replace("/");
        return;
      }
      try {
        await loadUser();
        if (alive) setOk(true);
      } catch {
        if (alive) setError("讀取帳號資料失敗，請重新整理或重新登入。");
      }
    })();
    return () => {
      alive = false;
    };
  }, [router]);

  if (error)
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--ic-canvas)] px-6 text-center text-[14px] text-[var(--ic-ink)]">
        <p className="m-0 max-w-[420px] leading-[1.7]">{error}</p>
        <div className="flex items-center gap-3 text-[13px]">
          {readToken() && (
            <Link href="/dashboard" className="text-[var(--ic-primary)] no-underline">繼續使用目前帳號</Link>
          )}
          <Link href="/" className="text-[var(--ic-primary)] no-underline">回登入頁</Link>
        </div>
      </div>
    );
  if (!ok)
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--ic-canvas)] text-[14px] text-[var(--ic-ink-muted)]">
        檢查登入中…
      </div>
    );
  return <>{children}</>;
}
