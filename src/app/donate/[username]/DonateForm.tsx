"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { ExternalLink, Wallet, LogIn, LogOut, Send } from "lucide-react";
// 靜態站（www.zixilive.dpdns.org）沒有同源 /api，相對路徑會 404；
// 一律走 API Workers（api.zixilive.dpdns.org），與其他頁面一致。
import { API_BASE } from "@/lib/api";

/**
 * 斗內表單 — custody 流程（R22）
 *
 * 流程（YJC 已不上鏈，內部帳本 p2p）：
 *   ①「用 ZIXI 帳號斗內」→ 整頁導向 API 的 /zixi/donate/authorize，
 *      經 zixi OAuth 批准後回到本頁，API 用 HttpOnly cookie 記住觀眾。
 *   ② 本頁載入時 POST {action:"summary"}（帶 cookie）判斷登入狀態與餘額。
 *   ③ 送出斗內 POST {action:"donate"}——收款人由伺服器端的 session 綁定，
 *      前端不送（也不可信）任何收款人欄位。
 *
 * 舊版（帳密登入＋鏈上地址轉帳）已移除：YJC 於 2026-12-24 起不再上鏈。
 */

interface Props {
  username: string;
  goals: { title: string; current: number; goal: number }[];
  totalReceived: number;
  recentDonations: string;
}

/**
 * 捐款級距。原版是 ZXC（100/500/2000/10000）；custody 流程扣的是 YJC
 * （裝飾幣），級距等比換成 10/50/100/500。級距是起點不是限制，
 * 下方仍可自訂金額。
 */
const TIERS = [
  { icon: "🩵", label: "應援",   value: 10,  note: "單純支持一下" },
  { icon: "💛", label: "推一把", value: 50,  note: "幫你加油打氣" },
  { icon: "🎁", label: "揪團禮", value: 100, note: "一起看更划算" },
  { icon: "🚀", label: "大力挺", value: 500, note: "這場很值" },
] as const;

/** 5% 安全費與後端同一套：fee = ceil(n/20)，實收 = n - fee。整數 YJC 時必為 0.95 倍。 */
function receivedOf(amountYjc: number): number {
  if (!Number.isFinite(amountYjc) || amountYjc <= 0) return 0;
  return amountYjc * 0.95;
}

function fmtYjc(v: number): string {
  if (Number.isInteger(v)) return v.toLocaleString("en-US");
  return String(Number(v.toFixed(2)));
}

const DONATE_ERROR_TEXT: Record<string, string> = {
  creator_not_found: "找不到這位創作者，請確認網址是否正確。",
  creator_not_linked: "此創作者尚未連結 ZIXI 帳號，暫時無法收斗內。",
  creator_missing: "缺少創作者資訊，請從斗內頁重新進入。",
  zixi_denied: "你已取消 ZIXI 授權。",
  invalid_state: "登入狀態驗證失敗（可能是逾時），請重新登入。",
  state_expired: "登入流程已逾時，請重新登入。",
  token_exchange_failed: "ZIXI 授權碼交換失敗，請重新登入。",
  userinfo_failed: "無法取得 ZIXI 帳號資訊，請重新登入。",
};

export default function DonateForm({ username, goals, totalReceived, recentDonations }: Props) {
  const [phase, setPhase] = useState<"loading" | "anon" | "logged" | "unavailable">("loading");
  const [name, setName] = useState("");
  const [yjcBalance, setYjcBalance] = useState<number | null>(null);
  const [amount, setAmount] = useState("10");
  const [msg, setMsg] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [errorText, setErrorText] = useState("");
  const [sentInfo, setSentInfo] = useState<string>("");
  const [donations] = useState<any[]>(JSON.parse(recentDonations || "[]"));

  // 斗內重試的冪等鍵：一輪送出（含網路失敗重試）共用同一顆，
  // 伺服器會綁上 session id；換一次新的送出才換新的 key。
  const idemKeyRef = useRef<string | null>(null);

  const postDonations = useCallback(async (body: Record<string, unknown>) => {
    const res = await fetch(`${API_BASE}/zixi-donations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include", // donor cookie 在 api.zixilive.dpdns.org（同站不同 origin）
      body: JSON.stringify(body),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }, []);

  const refreshSummary = useCallback(async (): Promise<"anon" | "logged" | "unavailable"> => {
    try {
      const { status: st, json } = await postDonations({ action: "summary" });
      if (st === 200 && json?.success) {
        setName(String(json.data?.name || ""));
        setYjcBalance(Number(json.data?.yjcBalance ?? 0));
        return "logged";
      }
      if (st === 503) return "unavailable";
      return "anon";
    } catch {
      return "anon";
    }
  }, [postDonations]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const next = await refreshSummary();
      if (alive) setPhase(next);
    })();
    return () => { alive = false; };
  }, [refreshSummary]);

  // authorize 導回來時帶 donate_error=…：顯示完就從網址清掉。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("donate_error");
    if (code) {
      setErrorText(DONATE_ERROR_TEXT[code] || "登入流程失敗，請重新登入。");
      params.delete("donate_error");
      const qs = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
    }
  }, []);

  const login = () => {
    // 整頁導航（不是 fetch）：OAuth 是跨站頂級導覽，cookie 用 Lax 就夠。
    const back = `/donate/${encodeURIComponent(username)}`;
    window.location.href = `${API_BASE}/zixi/donate/authorize`
      + `?creator=${encodeURIComponent(username)}`
      + `&back=${encodeURIComponent(back)}`;
  };

  const logout = async () => {
    try { await postDonations({ action: "logout" }); } catch { /* cookie 由後端清 */ }
    setPhase("anon");
    setName("");
    setYjcBalance(null);
    idemKeyRef.current = null;
  };

  const sendDonation = async () => {
    const amountYjc = Number(amount);
    if (!Number.isSafeInteger(amountYjc) || amountYjc < 1) {
      setErrorText("斗內金額必須是 1 以上的整數 YJC。");
      setStatus("error");
      return;
    }
    setStatus("sending");
    setErrorText("");
    if (!idemKeyRef.current) {
      idemKeyRef.current = crypto.randomUUID();
    }
    try {
      const { status: st, json } = await postDonations({
        action: "donate",
        amountYjc,
        message: msg.trim(),
        idempotencyKey: idemKeyRef.current,
      });
      if (st === 200 && json?.success) {
        const d = json.data || {};
        setSentInfo(`已送出 ${fmtYjc(amountYjc)} YJC，創作者實收 ${fmtYjc(Number(d.receivedYjc ?? 0))} YJC`);
        setStatus("sent");
        idemKeyRef.current = null; // 這一輪成功了，下一輪用新 key
        await refreshSummary();
        setTimeout(() => setStatus("idle"), 4000);
        return;
      }
      const code = String(json?.error || "");
      setStatus("error");
      if (code === "BALANCE_INSUFFICIENT") {
        setErrorText("YJC 餘額不足，請到 ZIXI 儲值後再試。");
      } else if (code === "CREATOR_NOT_LINKED") {
        setErrorText("此創作者暫時無法收斗內（ZIXI 帳號未連結）。");
      } else if (code === "ZIXI_TOKEN_EXPIRED" || code === "DONOR_SESSION_EXPIRED" || code === "DONOR_NOT_LOGGED_IN") {
        setErrorText("登入已過期，請重新登入。");
        setPhase("anon");
        idemKeyRef.current = null;
      } else if (code === "RECORD_WRITE_FAILED") {
        setErrorText("轉帳已完成但斗內紀錄寫入失敗——請勿重複送出，並聯絡管理員核對。");
        idemKeyRef.current = null; // 重送會造成重複入帳風險，禁止同 key 再送
      } else if (code === "IDEMPOTENCY_CONFLICT") {
        setErrorText("這筆斗內識別碼衝突，請重新送出一次。");
        idemKeyRef.current = null;
      } else if (code === "INVALID_AMOUNT") {
        setErrorText("斗內金額必須是 1 以上的整數 YJC。");
      } else {
        setErrorText(json?.message || "斗內失敗，請稍後再試。");
      }
    } catch {
      setStatus("error");
      setErrorText("網路異常——按「發送」重試不會重複扣款。");
      // idemKeyRef 保留：重試沿用同一顆冪等鍵。
    }
  };

  const pct = goals.length > 0 ? Math.min(100, Math.round((goals[0].current / goals[0].goal) * 100)) : 0;
  const amountNum = Number(amount);
  const received = receivedOf(Number.isFinite(amountNum) ? amountNum : 0);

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

      {errorText && <div className="pc-error" role="alert">{errorText}</div>}

      {phase === "loading" && (
        <div className="pc-card">
          <p className="pc-hint">正在確認 ZIXI 登入狀態…</p>
        </div>
      )}

      {phase === "unavailable" && (
        <div className="pc-card">
          <div className="pc-row pc-row-gap8 pc-mb12">
            <Wallet size={18} color="#f0c35a" />
            <span className="pc-card-title">ZIXI 斗內暫時無法使用</span>
          </div>
          <p className="pc-hint">服務尚未設定完成，請稍後再試。</p>
        </div>
      )}

      {phase === "anon" && (
        <div className="pc-card">
          <div className="pc-row pc-row-gap8 pc-mb12">
            <Wallet size={18} color="#f0c35a" />
            <span className="pc-card-title">用 ZIXI 帳號斗內</span>
          </div>
          <p className="pc-hint">
            登入後可直接從你的 ZIXI 錢包斗內 YJC（5% 安全費，創作者實收 95%），
            不需離開此頁面。
          </p>
          <div className="pc-stack">
            <button onClick={login} className="pc-btn pc-btn-primary">
              <LogIn size={14} className="pc-btn-icon" />用 ZIXI 帳號斗內
            </button>
          </div>
          <p className="pc-hint-center">
            還沒有帳號？<a href="https://zixiearth.dpdns.org" target="_blank" rel="noopener noreferrer" className="pc-link">前往 ZIXI 註冊</a>
          </p>
        </div>
      )}

      {phase === "logged" && (
        <div className="pc-card">
          <div className="pc-row-between pc-mb12">
            <div className="pc-row pc-row-gap8">
              <Wallet size={18} color="#34d399" />
              <span className="pc-user-name">{name}</span>
            </div>
            <button onClick={() => { void logout(); }} className="pc-btn-logout">
              <LogOut size={12} /> 登出
            </button>
          </div>

          {yjcBalance !== null && (
            <div className="pc-balances">
              <div className="pc-balance">
                <div className="pc-balance-label">YJC 餘額</div>
                <div className="pc-balance-value pc-num pc-info">{fmtYjc(yjcBalance)}</div>
              </div>
            </div>
          )}

          <div className="pc-stack">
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
                      {t.value.toLocaleString()} YJC
                    </div>
                  </button>
                );
              })}
            </div>
            <div className="pc-amount-row">
              <input value={amount} onChange={e => setAmount(e.target.value)} type="number" min="1" step="1"
                placeholder="或自訂金額" aria-label="斗內金額（YJC）"
                className="pc-input pc-amount-input" />
              <div className="pc-token-label">YJC</div>
            </div>
            {/* 5% 安全費揭露：送出前就讓觀眾知道創作者實收多少 */}
            <p className="pc-hint">
              安全費 5%：創作者實收 <strong className="pc-num">{fmtYjc(received)}</strong> YJC
            </p>
            <input value={msg} onChange={e => setMsg(e.target.value)} placeholder="留言（選填，顯示在斗內通知）"
              maxLength={200}
              className="pc-input" />

            <button onClick={() => { void sendDonation(); }} disabled={status === "sending"}
              className={`pc-btn pc-btn-send${status === "sent" ? " is-sent" : ""}${status === "error" ? " is-error" : ""}`}
              style={{ opacity: status === "sending" ? 0.6 : 1 }}>
              {status === "sending" ? "發送中..."
                : status === "sent" ? `✅ ${sentInfo}`
                : status === "error" ? "❌ 失敗，重試"
                : <><Send size={14} className="pc-btn-icon" />發送 {fmtYjc(amountNum) || "—"} YJC</>}
            </button>
          </div>
        </div>
      )}

      {/* 外部連結 */}
      <div className="pc-actions">
        <a href="https://zixiearth.dpdns.org" target="_blank" rel="noopener noreferrer"
          className="pc-btn pc-btn-ghost">
          <ExternalLink size={14} className="pc-btn-icon" /> ZIXI 平台
        </a>
      </div>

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
