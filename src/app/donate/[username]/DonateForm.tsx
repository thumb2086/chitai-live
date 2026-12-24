"use client";

import { useState, useRef, useEffect } from "react";
import { Check, Copy, ExternalLink, Wallet, LogIn, Send, User } from "lucide-react";
// 靜態站（www.zixilive.dpdns.org）沒有同源 /api，相對路徑會 404；
// 一律走 API Workers（api.zixilive.dpdns.org），與其他頁面一致。
import { API_BASE, authHeaders } from "@/lib/api";
import { copyText, COPY_FAILED_MESSAGE } from "@/lib/clipboard";

/** 讀取有無熾台登入 token；沒有就不輪詢（API 的 zixi-donations 需要登入）。 */
function hasChitaiToken(): boolean {
  try {
    return Boolean(localStorage.getItem("chitai_token") || document.cookie.match(/(?:^|;\s*)token=([^;]+)/)?.[1]);
  } catch {
    return false;
  }
}

interface Props {
  username: string;
  zixiWallet: string;
  goals: { title: string; current: number; goal: number }[];
  totalReceived: number;
  recentDonations: string;
}


/**
 * 捐款級距（2026-10-14）。
 *
 * 為什麼要帶名字：原本只有一個空白數字輸入框，使用者不知道多少算合理，
 * 於是隨便填或乾脆不填。
 *
 * ★ 名稱與金額是我們自己定的，不是照抄任何競品 ——
 *   參考的只是「有名字的級距」這個概念（好過空白輸入框）。
 *   「應援」用語在台灣實況圈通用，且直接說明用途、不承諾回報。
 */
const TIERS = [
  { icon: "🩵", label: "應援",     value: 100,  note: "單純支持一下" },
  { icon: "💛", label: "推一把",   value: 500,  note: "幫你加油打氣" },
  { icon: "🎁", label: "揪團禮",   value: 2000, note: "一起看更划算" },
  { icon: "🚀", label: "大力挺",   value: 10000, note: "這場很值" },
] as const;

export default function DonateForm({ username, zixiWallet, goals, totalReceived, recentDonations }: Props) {
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("100");
  const [token, setToken] = useState<"ZXC" | "YJC">("ZXC");
  const [msg, setMsg] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [donations, setDonations] = useState<any[]>(JSON.parse(recentDonations || "[]"));
  const [lastTime, setLastTime] = useState("");

  // ZIXI login state
  const [zixiSession, setZixiSession] = useState<string | null>(null);
  const [zixiUser, setZixiUser] = useState<string>("");
  const [zixiPass, setZixiPass] = useState("");
  const [zixiBalance, setZixiBalance] = useState<{ zxc: number; yjc: number } | null>(null);
  const [loginError, setLoginError] = useState("");
  const [sendingDonation, setSendingDonation] = useState(false);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Restore session from localStorage
  useEffect(() => {
    const saved = localStorage.getItem("sf_zixi_session");
    const savedUser = localStorage.getItem("sf_zixi_user");
    if (saved && savedUser) {
      setZixiSession(saved);
      setZixiUser(savedUser);
      fetchBalance(saved);
    }
  }, []);

  useEffect(() => {
    // 沒有熾台登入時不輪詢：API 的 zixi-donations 需要登入，
    // 匿名輪詢只會每 15 秒在 console 噴一次 401/404，畫面卻什麼都不會變。
    if (!hasChitaiToken()) return;
    const poll = async () => {
      try {
        const r = await fetch(`${API_BASE}/zixi-donations?status=confirmed&after=${encodeURIComponent(lastTime || "2000-01-01")}`, {
          headers: authHeaders(),
        });
        if (!r.ok) return;
        const d = await r.json();
        const list = d?.donations ?? d?.data?.donations ?? [];
        if (list.length) {
          setDonations(prev => {
            const existing = new Set(prev.map((x: any) => x.id));
            const newOnes = list.filter((x: any) => !existing.has(x.id));
            return [...newOnes, ...prev].slice(0, 20);
          });
          setLastTime(list[0].createdAt || "");
        }
      } catch {}
    };
    pollRef.current = setInterval(poll, 15000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [lastTime]);

  const fetchBalance = async (sessionId: string) => {
    try {
      const r = await fetch(`${API_BASE}/zixi/proxy`, {
        method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ action: "wallet-summary", sessionId }),
      });
      const d = await r.json();
      if (d.success && d.data?.summary?.balances) {
        setZixiBalance({
          zxc: parseFloat(d.data.summary.balances.ZXC || "0"),
          yjc: parseFloat(d.data.summary.balances.YJC || "0"),
        });
      }
    } catch {}
  };

  const zixiLogin = async () => {
    setLoginError("");
    try {
      const r = await fetch(`${API_BASE}/zixi/proxy`, {
        method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ action: "login", username: zixiUser, password: zixiPass }),
      });
      const d = await r.json();
      if (d.success && d.data?.sessionId) {
        setZixiSession(d.data.sessionId);
        localStorage.setItem("sf_zixi_session", d.data.sessionId);
        localStorage.setItem("sf_zixi_user", zixiUser);
        setZixiPass("");
        fetchBalance(d.data.sessionId);
      } else {
        setLoginError(d.error || d.data?.error?.message || "登入失敗");
      }
    } catch {
      setLoginError("無法連接到 ZIXI 伺服器");
    }
  };

  const zixiLogout = () => {
    setZixiSession(null);
    setZixiUser("");
    setZixiBalance(null);
    localStorage.removeItem("sf_zixi_session");
    localStorage.removeItem("sf_zixi_user");
  };

  const sendDonation = async () => {
    if (!zixiSession || !name.trim()) return;
    setSendingDonation(true);
    try {
      // Get donor's wallet address from session
      const summaryR = await fetch(`${API_BASE}/zixi/proxy`, {
        method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ action: "wallet-summary", sessionId: zixiSession }),
      });
      const summaryD = await summaryR.json();
      const donorAddress = summaryD.data?.summary?.balances ? (zixiUser.startsWith("0x") ? zixiUser : summaryD.data?.onchain?.zxc?.contractAddress ? zixiUser : "") : "";
      const r = await fetch(`${API_BASE}/zixi/proxy`, {
        method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ action: "admin-transfer", donorAddress: donorAddress || zixiUser, creatorAddress: zixiWallet, amount: parseFloat(amount) || 0, token, donorName: name.trim() }),
      });
      const d = await r.json();
      if (d.success || d.data?.success) {
        setStatus("sent");
        // Record in our DB
        await fetch(`${API_BASE}/zixi-donations`, {
          method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ username, donorAddress: zixiUser, donorName: name.trim(), amount: parseFloat(amount) || 0, token, message: msg.trim(), isTest: true }),
        }).catch(() => {});
        fetchBalance(zixiSession);
        setTimeout(() => setStatus("idle"), 4000);
      } else {
        setStatus("error");
        setLoginError(d.data?.error?.message || "發送失敗");
      }
    } catch {
      setStatus("error");
    }
    setSendingDonation(false);
  };

  // 真正 await 複製結果：成功才顯示「已複製」，失敗顯示錯誤且不假裝成功。
  const copyAddress = async () => {
    setCopyError("");
    setCopying(true);
    try {
      const ok = await copyText(zixiWallet);
      if (!ok) {
        setCopied(false);
        setCopyError(COPY_FAILED_MESSAGE);
        return;
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } finally {
      setCopying(false);
    }
  };

  const pct = goals.length > 0 ? Math.min(100, Math.round((goals[0].current / goals[0].goal) * 100)) : 0;

  return (
    <div className="pc-form">
      {goals.length > 0 && (
        <div className="pc-card">
          <div className="pc-goal-head">
            <span>贊助進度</span>
            <span className="pc-num pc-gold">ZXC {totalReceived.toLocaleString()}</span>
          </div>
          <div className="pc-bar">
            <div className="pc-bar-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}

      {/* ZIXI Login */}
      {!zixiSession ? (
        <div className="pc-card">
          <div className="pc-row pc-row-gap8 pc-mb12">
            <Wallet size={18} color="#f0c35a" />
            <span className="pc-card-title">登入 ZIXI 帳號</span>
          </div>
          <p className="pc-hint">
            登入後可直接從錢包發送代幣贊助，不需離開此頁面
          </p>
          <div className="pc-stack">
            <input value={zixiUser} onChange={e => setZixiUser(e.target.value)} placeholder="ZIXI 使用者名稱"
              className="pc-input" />
            <input value={zixiPass} onChange={e => setZixiPass(e.target.value)} type="password" placeholder="密碼"
              className="pc-input" />
            {loginError && <div className="pc-error">{loginError}</div>}
            <button onClick={zixiLogin} className="pc-btn pc-btn-primary">
              <LogIn size={14} className="pc-btn-icon" />登入 ZIXI
            </button>
          </div>
          <p className="pc-hint-center">
            還沒有帳號？<a href="https://zixi-casino.vercel.app" target="_blank" rel="noopener noreferrer" className="pc-link">前往 ZIXI Casino 註冊</a>
          </p>
        </div>
      ) : (
        <div className="pc-card">
          <div className="pc-row-between pc-mb12">
            <div className="pc-row pc-row-gap8">
              <Wallet size={18} color="#34d399" />
              <span className="pc-user-name">{zixiUser}</span>
            </div>
            <button onClick={zixiLogout} className="pc-btn-logout">登出</button>
          </div>

          {zixiBalance && (
            <div className="pc-balances">
              <div className="pc-balance">
                <div className="pc-balance-label">ZXC</div>
                <div className="pc-balance-value pc-num pc-emerald">{zixiBalance.zxc.toLocaleString()}</div>
              </div>
              <div className="pc-balance">
                <div className="pc-balance-label">YJC</div>
                <div className="pc-balance-value pc-num pc-info">{zixiBalance.yjc.toLocaleString()}</div>
              </div>
            </div>
          )}

          <div className="pc-stack">
            <input value={name} onChange={e => setName(e.target.value)} placeholder="你的名稱（顯示在斗內通知）"
              className="pc-input" />
            {/* ★ 捐款級距：給一個起點，而不是空白輸入框。
                選了級距之後，下面仍可自訂 —— 級距是起點不是限制。*/}
            <div className="pc-tiers">
              {TIERS.map(t => {
                const active = amount === String(t.value);
                return (
                  <button key={t.label} type="button" onClick={() => setAmount(String(t.value))}
                    aria-pressed={active}
                    title={t.note}
                    className={`pc-tier${active ? " is-active" : ""}`}>
                    <div className="pc-tier-label">{t.icon} {t.label}</div>
                    <div className="pc-tier-note">
                      {t.value.toLocaleString()} {token}
                    </div>
                  </button>
                );
              })}
            </div>
            <div className="pc-amount-row">
              <input value={amount} onChange={e => setAmount(e.target.value)} type="number" placeholder="或自訂金額" aria-label="捐款金額"
                className="pc-input pc-amount-input" />
              <div className="pc-token-label">{token}</div>
            </div>
            <div className="pc-tokens">
              <div onClick={() => setToken("ZXC")} className={`pc-token${token === "ZXC" ? " is-active" : ""}`}>
                <div className="pc-token-name">子熙幣</div>
                <div className="pc-token-code">ZXC</div>
              </div>
              <div onClick={() => setToken("YJC")} className={`pc-token is-yjc${token === "YJC" ? " is-active" : ""}`}>
                <div className="pc-token-name">佑戩幣</div>
                <div className="pc-token-code">YJC</div>
              </div>
            </div>
            <input value={msg} onChange={e => setMsg(e.target.value)} placeholder="留言（選填）"
              className="pc-input" />
            {loginError && <div className="pc-error">{loginError}</div>}

            <button onClick={sendDonation} disabled={sendingDonation || !name.trim()}
              className={`pc-btn pc-btn-send${status === "sent" ? " is-sent" : ""}${status === "error" ? " is-error" : ""}`}
              style={{ opacity: sendingDonation ? 0.6 : 1 }}>
              {sendingDonation ? "發送中..." : status === "sent" ? "✅ 贊助成功！" : status === "error" ? "❌ 失敗，重試" : <><Send size={14} className="pc-btn-icon" />發送 {amount} {token}</>}
            </button>
          </div>
        </div>
      )}

      {/* Quick copy address + link */}
      <div className="pc-actions">
        <button
          type="button"
          onClick={() => { void copyAddress(); }}
          disabled={copying}
          className="pc-btn pc-btn-ghost"
          style={copying ? { opacity: 0.6 } : undefined}
        >
          {copied ? <><Check size={14} className="pc-btn-icon" /> 已複製</> : <><Copy size={14} className="pc-btn-icon" /> 複製地址</>}
        </button>
        <a href="https://zixi-casino.vercel.app" target="_blank" rel="noopener noreferrer"
          className="pc-btn pc-btn-ghost">
          <ExternalLink size={14} className="pc-btn-icon" /> ZIXI Casino
        </a>
      </div>
      {copyError && <div className="pc-error" role="alert">{copyError}</div>}

      {/* Recent Donations */}
      {donations.length > 0 && (
        <div className="pc-card">
          <div className="pc-section-title">近期贊助</div>
          <div className="pc-donation-list">
            {donations.map((d: any, i: number) => (
              <div key={i} className="pc-donation-row">
                <div>
                  <div className="pc-donor-name">{d.name}</div>
                  {d.msg && <div className="pc-donor-msg">{d.msg}</div>}
                </div>
                <div className={`pc-donation-amount pc-num${d.token === "YJC" ? " is-yjc" : ""}`}>{d.amount} {d.token}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
