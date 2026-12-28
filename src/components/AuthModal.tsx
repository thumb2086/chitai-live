"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Gamepad2, TvMinimalPlay, Wallet, X } from "lucide-react";
import BrandMark from "./BrandMark";
import { rememberUser } from "./user-session";

/**
 * 登入彈窗。
 *
 * ★ OAuth 雙按鈕（Google / Twitch）放最前面，因為這是主路徑：
 *   後端 /api/auth/{youtube,twitch} 已接好，跳轉後 callback 會把 token
 *   帶回 /dashboard。彈窗內放連結而不是 fetch，避免 503 原始 JSON 直達使用者。
 * ★ email/password 是備路徑，密碼下限 8 字與 API 的 zod schema 一致。
 *
 * 2026-12-20 改版：原本是米色邊框 + 橘色 #ff5600 + 紫色 Twitch 按鈕，
 * 還有一顆寫著「SF」的橘色方塊（參考站的字），跟 dashboard 的翡翠綠完全兩個世界。
 * 現在改用 globals.css 的共用 --ct-* token 與 .ct-* 元件，
 * 品牌標誌是我們自己的火焰 mark。
 */
export default function AuthModal({ label = "登入" }: { label?: string }) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"login" | "register">("login");
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState("");

  // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setMsg("");
    try {
      const url = mode === "login"
        ? "https://api.zixilive.dpdns.org/api/auth/login"
        : "https://api.zixilive.dpdns.org/api/auth/register";
      const body = mode === "login"
        ? { email, password }
        : { email, password, name: name || email.split("@")[0] };
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        setMsg(data?.error || data?.message || `失敗 ${res.status}`);
        return;
      }
      const token = data?.data?.token;
      if (token) {
        localStorage.setItem("chitai_token", token);
        document.cookie = `token=${token}; path=/; max-age=604800; Secure; SameSite=Lax`;
        // 登入回應已含 user，帶進 /dashboard，省掉一次 /api/v1/user
        rememberUser(data?.data?.user);
        window.location.assign(new URL("/dashboard", window.location.origin).toString());
      } else {
        setMsg("登入成功但未取得 token");
      }
    } catch (err: unknown) {
      setMsg(err instanceof Error && err.message || "網路錯誤");
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="ct-btn ct-btn-ghost">
        {label}
      </button>

      {open && mounted && createPortal(
        <div className="ct-modal-backdrop" onClick={() => setOpen(false)}>
          <div
            className="ct-modal"
            role="dialog"
            aria-modal="true"
            aria-label={mode === "login" ? "登入" : "註冊"}
            onClick={(e) => e.stopPropagation()}
          >
            <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18 }}>
              <BrandMark size={36} wordmark />
              <button type="button" className="ct-btn ct-btn-ghost ct-btn-sm" aria-label="關閉" onClick={() => setOpen(false)}>
                <X size={15} />
              </button>
            </header>

            <h2 className="ct-title" style={{ fontSize: 20, margin: "0 0 4px" }}>
              {mode === "login" ? "登入熾台" : "建立熾台帳號"}
            </h2>
            <p className="ct-muted" style={{ fontSize: 13, margin: "0 0 18px" }}>
              {mode === "login" ? "用直播平台帳號，或 email 登入。" : "註冊後就能開始設定你的直播工具，費用用子熙幣計算。"}
            </p>

            {/* OAuth 主路徑：跳轉授權頁，callback 後自動回 /dashboard */}
            <div style={{ display: "grid", gap: 8 }}>
              <a
                href="https://api.zixilive.dpdns.org/api/auth/youtube"
                className="ct-btn ct-btn-ghost ct-btn-block"
                style={{ justifyContent: "flex-start", gap: 10 }}
              >
                <TvMinimalPlay size={18} style={{ color: "#ff0033" }} />
                使用 Google 帳號登入
                <ArrowRight size={15} style={{ marginLeft: "auto", opacity: 0.45 }} />
              </a>
              <a
                href="https://api.zixilive.dpdns.org/api/auth/twitch"
                className="ct-btn ct-btn-ghost ct-btn-block"
                style={{ justifyContent: "flex-start", gap: 10 }}
              >
                <Gamepad2 size={18} style={{ color: "#9146ff" }} />
                使用 Twitch 帳號登入
                <ArrowRight size={15} style={{ marginLeft: "auto", opacity: 0.45 }} />
              </a>
              {/* ZIXI SSO：zixi-earth 是整個生態系的 auth provider */}
              <a
                href="https://api.zixilive.dpdns.org/api/auth/zixi"
                className="ct-btn ct-btn-ghost ct-btn-block"
                style={{ justifyContent: "flex-start", gap: 10 }}
              >
                <Wallet size={18} style={{ color: "#facc15" }} />
                使用 ZIXI 帳號登入
                <ArrowRight size={15} style={{ marginLeft: "auto", opacity: 0.45 }} />
              </a>
            </div>

            <div className="ct-divider" style={{ margin: "18px 0" }}>或使用 email</div>

            <form onSubmit={submit} style={{ display: "grid", gap: 10 }}>
              {mode === "register" && (
                <input className="ct-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="顯示名稱" />
              )}
              <input className="ct-input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email" />
              <input className="ct-input" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="password（至少 8 碼）" />
              <button type="submit" className="ct-btn ct-btn-primary ct-btn-block" disabled={loading}>
                {loading ? "處理中…" : mode === "login" ? "登入" : "註冊"}
              </button>
              {msg && (
                <p style={{ margin: 0, color: "var(--ic-danger)", fontSize: 12, textAlign: "center" }}>{msg}</p>
              )}
            </form>

            <div style={{ textAlign: "center", marginTop: 12 }}>
              <button type="button" className="ct-btn ct-btn-soft ct-btn-sm" onClick={() => setMode(mode === "login" ? "register" : "login")}>
                {mode === "login" ? "沒有帳號？去註冊" : "已有帳號？回登入"}
              </button>
            </div>

            <p className="ct-muted" style={{ margin: "16px 0 0", fontSize: 12, textAlign: "center" }}>
              OAuth 登入會跳轉至 Google / Twitch / ZIXI 授權頁，授權完成自動回到控制中心。
            </p>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
