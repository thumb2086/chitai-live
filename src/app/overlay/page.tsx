"use client";

// OBS 疊加層（靜態導出版）
//
// 為什麼不是 /overlay/<類型>/[token]/page.tsx：
// 靜態導出必須在 build 時決定所有路徑，而 token 是每個帳號各自產生的，
// 不可能預先知道。所以改成單一靜態入口 /overlay，由 Cloudflare Pages 的
// rewrite（/overlay/* → /overlay.html 200）送進來，再由 client 端解析網址。
// 這與 /u 的修法相同（見 src/app/u/page.tsx 的說明）。
//
// 網址格式：
//   /overlay/<類型>/<token>        ← OBS 用（類型可用 overlays.ts 的 path 或 key）
//   /overlay?type=chat&token=...   ← 手動測試用
//
// 資料來源：https://api.zixilive.dpdns.org/api/v1/overlay-data/<key>?token=
// （字幕走 /overlay-data/subtitles，回最近 30 段 final 字幕）。
// 這支 API 由 overlay token 授權，不需要 cookie —— OBS 的瀏覽器沒有登入狀態。

import { useEffect, useRef, useState, type ReactNode } from "react";
import { OVERLAYS, type OverlayDef } from "@/lib/overlays";
import {
  formatAlertAmount,
  formatAlertMessage,
  normalizeDonationAlertSettings,
  passesAlertThreshold,
} from "@/lib/donation-alert";
import {
  chatBadgeClass,
  chatNameColor,
  normalizeChatBadges,
  normalizeChatEmotes,
  normalizeChatRole,
  splitChatMessage,
  twitchEmoteUrl,
} from "@/lib/chat-render";

const API_ORIGIN = "https://api.zixilive.dpdns.org";
const API_BASE = `${API_ORIGIN}/api/v1`;

type Target = { def: OverlayDef | null; type: string; token: string };
type ViewProps = { payload: Record<string, unknown> };

/* ───────────────────────── 網址解析 ───────────────────────── */

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseTarget(): Target {
  if (typeof window === "undefined") return { def: null, type: "", token: "" };
  const query = new URLSearchParams(window.location.search);
  // ['overlay', 'chat', '<token>']
  const segments = window.location.pathname.split("/").filter(Boolean).map(decodeSafe);
  const type = (segments[1] || query.get("type") || query.get("source") || "").trim();
  const token = (segments[2] || query.get("token") || "").trim();
  // 同時接受 path（chat、stats…）與 key（channel-stats…）。
  const def = OVERLAYS.find((o) => o.path === type || o.key === type) ?? null;
  return { def, type, token };
}

function endpointFor(def: OverlayDef, token: string): string {
  const t = encodeURIComponent(token);
  // 字幕用目錄裡的 path（subtitles）；API 端會把它對回 captions 這筆來源。
  if (def.key === "captions") return `${API_BASE}/overlay-data/subtitles?token=${t}`;
  return `${API_BASE}/overlay-data/${encodeURIComponent(def.key)}?token=${t}`;
}

function pollIntervalFor(def: OverlayDef): number {
  switch (def.key) {
    case "scoreboard": return 3000;
    case "captions": return 5000;
    case "follower-alert": return 5000;
    case "chat": return 10000;
    case "donation-video": return 10000;
    // 斗內通知要即時（測試通知、新贊助），5 秒一次；單次查詢很輕
    case "donation-alert": return 5000;
    default: return 15000;
  }
}

/* ───────────────────────── 資料處理 ───────────────────────── */

/** 拆掉 { success, data } 外層；有些端點會再包一層 data。 */
function unwrapPayload(json: unknown): Record<string, unknown> {
  if (!json || typeof json !== "object") return {};
  let p: Record<string, unknown> = json as Record<string, unknown>;
  if ("success" in p && "data" in p) p = (p.data as Record<string, unknown>) ?? {};
  if (!p || typeof p !== "object") return {};
  if (p.data && typeof p.data === "object" && !Array.isArray(p.data)) {
    p = { ...p, ...p.data };
  }
  return p;
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value : [];
}

/** 依序取第一個有值的欄位（空字串視為沒有）。 */
function pick(source: Record<string, unknown> | null | undefined, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = source?.[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function num(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function fmt(value: number | null): string {
  return value === null ? "--" : value.toLocaleString("zh-TW");
}

function absUrl(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw;
  return API_ORIGIN + (raw.startsWith("/") ? raw : `/${raw}`);
}

/* ───────────────────────── 輪詢 ───────────────────────── */

function useOverlayData(url: string | null, pollMs: number) {
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!url) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
      setPayload(null);
      setError(null);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const pull = async () => {
      try {
        const res = await fetch(url, {
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) throw new Error(String(res.status));
        const json = await res.json();
        if (!stopped) {
          setPayload(unwrapPayload(json));
          setError(null);
        }
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
      if (!stopped) timer = setTimeout(pull, pollMs);
    };

    pull();
    const onVisible = () => {
      if (document.hidden) return;
      if (timer) clearTimeout(timer);
      pull();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url, pollMs]);

  return { payload, error };
}

/* ───────────────────────── 共用畫面元件 ───────────────────────── */

function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div className="ovl-placeholder">
      <span className="dot" />
      {children}
    </div>
  );
}

function UnknownView({ type, token }: { type: string; token: string }) {
  return (
    <div className="ovl-help">
      <div className="ovl-help-card">
        <div className="ovl-help-title">{type ? "未知的疊加層類型" : "OBS 疊加層"}</div>
        {type ? (
          <p>網址裡的類型「{type}」不在清單中。</p>
        ) : (
          <p>
            請在網址指定類型與 token，例如 <code>/overlay/chat/&lt;token&gt;</code>。
          </p>
        )}
        {token ? <p className="ovl-dim">已收到 token（基於安全不顯示內容）。</p> : null}
        <p className="ovl-dim">可用類型：</p>
        <ul>
          {OVERLAYS.map((o) => (
            <li key={o.key}>
              <code>/overlay/{o.path}/&lt;token&gt;</code> — {o.name}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function MissingTokenView({ def }: { def: OverlayDef }) {
  return (
    <div className="ovl-help">
      <div className="ovl-help-card">
        <div className="ovl-help-title">{def.name}</div>
        <p>
          網址缺少 token。格式：<code>/overlay/{def.path}/&lt;token&gt;</code>
        </p>
      </div>
    </div>
  );
}

function ErrorView({ def, error }: { def: OverlayDef; error: string }) {
  return (
    <div className="ovl-placeholder" style={{ borderColor: "rgba(240,195,90,.45)" }}>
      <span className="dot" />
      {def.name}：連線失敗（{error}）· 請確認 token 或來源是否已啟用
    </div>
  );
}

/* ───────────────────────── 各類型畫面 ───────────────────────── */

/** 聊天室：畫面下方半透明訊息框，新的在最下面。 */
function ChatView({ payload }: ViewProps) {
  const incoming = asArray(pick(payload, "items", "messages"));
  const seen = useRef<Set<string>>(new Set());
  const [lines, setLines] = useState<Record<string, unknown>[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!incoming.length) return;
    const fresh: Record<string, unknown>[] = [];
    for (const m of incoming) {
      const id = String(
        m.id ?? m.createdAt ?? `${m.userName ?? m.name ?? ""}|${m.message ?? m.text ?? ""}`
      );
      if (seen.current.has(id)) continue;
      seen.current.add(id);
      fresh.push(m);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    if (fresh.length) setLines((prev) => [...prev, ...fresh].slice(-50));
    // incoming 由 payload 推導，這裡刻意只在 payload 更新時執行。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload]);

  const max = Math.min(50, Math.max(1, num(pick(payload, "maxMessages")) ?? 50));
  const shown = lines.slice(-max);
  // 這些開關由 dashboard 的聊天室設定決定；舊設定沒有欄位時預設全開。
  const showBadges = payload?.showBadges !== false;
  const showEmotes = payload?.showEmotes !== false;
  const showRoleColors = payload?.showRoleColors !== false;
  const slowMode = Math.max(0, num(pick(payload, "slowModeSeconds")) ?? 0);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const slowHint = slowMode > 0 ? <div className="ovl-slow">慢速模式 {slowMode}s</div> : null;

  if (!shown.length) {
    return (
      <>
        <Placeholder>等待聊天訊息…</Placeholder>
        {slowHint}
      </>
    );
  }

  return (
    <div className="ovl-chat">
      {slowHint}
      <div className="ovl-chat-list" ref={listRef}>
        {shown.map((m, i) => {
          const name = String(pick(m, "userName", "name") ?? "觀眾");
          const text = String(pick(m, "message", "text") ?? "");
          const avatar = absUrl(pick(m, "avatarUrl", "avatar"));
          const badges = showBadges ? normalizeChatBadges(m.badges) : [];
          const role = normalizeChatRole(m.role, !!m.isOwner);
          const color = chatNameColor(
            { userName: name, color: m.color as string | undefined, role, isOwner: Boolean(m.isOwner) },
            showRoleColors,
          );
          const segments = showEmotes ? splitChatMessage(text, normalizeChatEmotes(m.emotes)) : [{ type: "text" as const, text }];
          const canRenderEmoteImages = String(m.platform ?? "") === "twitch";
          return (
            <div className="ovl-chat-line" key={`${i}-${name}-${text.slice(0, 16)}`}>
              {/* eslint-disable-next-line @next/next/no-img-element -- 靜態 export 下 next/image optimizer 不生效，刻意用原生 img */}
              {avatar ? <img src={avatar} alt="" /> : null}
              {badges.length ? (
                <span className="ovl-chat-badges">
                  {badges.map((b, bi) => (
                    <span key={`${b.id}-${bi}`} className={chatBadgeClass(b.id)}>
                      {b.label}
                    </span>
                  ))}
                </span>
              ) : null}
              <strong style={{ color }}>{name}：</strong>
              <span>
                {segments.map((seg, si) =>
                  seg.type === "emote" && canRenderEmoteImages ? (
                    /* eslint-disable-next-line @next/next/no-img-element -- 靜態 export 下 next/image optimizer 不生效，刻意用原生 img */
                    <img
                      key={si}
                      className="ovl-emote"
                      src={twitchEmoteUrl(seg.id)}
                      alt={seg.text}
                      loading="lazy"
                    />
                  ) : (
                    <span key={si}>{seg.text}</span>
                  ),
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 即時字幕：畫面下方大字，最新的在最下面。 */
function CaptionsView({ payload }: ViewProps) {
  const segments = asArray(pick(payload, "segments", "items")).slice(0, 4);
  if (!segments.length) return <Placeholder>等待字幕…</Placeholder>;
  return (
    <div className="ovl-captions">
      {[...segments].reverse().map((s, i) => (
        <div className={`ovl-cap${s.status === "partial" ? " is-partial" : ""}`} key={String(s.seq ?? i) + "-" + i}>
          {s.speaker ? <span className="who">{String(s.speaker)}</span> : null}
          {String(pick(s, "text", "message") ?? "")}
        </div>
      ))}
    </div>
  );
}

/** 斗內進度條。 */
function GoalsView({ payload }: ViewProps) {
  const goals = asArray(pick(payload, "goals", "items"));
  if (!goals.length) return <Placeholder>等待斗內進度…</Placeholder>;
  return (
    <div className="ovl-goals">
      {goals.slice(0, 6).map((g, i) => {
        const current = num(g.current) ?? 0;
        const goal = num(g.goal) ?? 0;
        const pct = goal > 0 ? Math.min(100, Math.round((current / goal) * 100)) : 0;
        return (
          <div className="ovl-goal" key={String(g.id ?? i)}>
            <div className="ovl-goal-head">
              <span>
                {String(g.emoji ?? "")} {String(g.title ?? "斗內目標")}
              </span>
              <span style={{ color: "#ff9d00" }}>{pct}%</span>
            </div>
            <div className="ovl-goal-bar">
              <div className="ovl-goal-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="ovl-goal-foot">
              <span>ZXC {current.toLocaleString("zh-TW")}</span>
              <span style={{ opacity: 0.6 }}>目標 ZXC {goal.toLocaleString("zh-TW")}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ───────── 斗內通知設定 ─────────
 * normalize／樣板展開在 @/lib/donation-alert（與 dashboard 編輯器共用同一份實作），
 * 這裡只留 overlay 專屬的呈現。
 */

const ALERT_FONT_FAMILY: Record<string, string> = {
  system: 'var(--font-sans, "Noto Sans TC", "Microsoft JhengHei", system-ui, -apple-system, sans-serif)',
  rounded: '"Noto Sans TC", "Microsoft JhengHei", ui-rounded, system-ui, sans-serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
};
const ALERT_FONT_SIZE_PX: Record<string, number> = { small: 14, medium: 16, large: 20 };

function alertKey(d: Record<string, unknown>): string {
  return String(d.id ?? `${d.donorName ?? d.name ?? ""}|${d.amount ?? ""}|${d.createdAt ?? ""}`);
}

function playAlertSound(url: string) {
  if (!url || typeof Audio === "undefined") return;
  try {
    const a = new Audio(url);
    a.volume = 0.8;
    void a.play().catch(() => {});
  } catch {
    /* OBS 或瀏覽器擋自動播放時靜默失敗，不影響通知顯示 */
  }
}

/** 斗內通知：每筆依後台「斗內通知編輯器」的設定彈出，顯示數秒後消失。 */
function AlertsView({ payload }: ViewProps) {
  const settings = normalizeDonationAlertSettings(payload?.settings);
  const settingsRef = useRef(settings);
  // R34（lint 修復）：latest-ref 同步移進 effect——render 中直接寫 ref
  // 違反 react-hooks/refs；消費端（輪詢）讀的是 commit 後的值，時序無影響。
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  // 百分比金額的分母：第一個斗內目標（與斗內頁「第一個目標的目前進度」一致）。
  const goalAmount = num(pick(payload, "goalAmount", "goal"));

  const [alerts, setAlerts] = useState<Record<string, unknown>[]>([]);
  const seen = useRef<Set<string>>(new Set());
  const seeded = useRef(false);
  const lastTest = useRef<number | null>(null);

  const showAlert = (item: Record<string, unknown>, uid: string) => {
    const s = settingsRef.current;
    if (s.soundEnabled && s.soundUrl) playAlertSound(s.soundUrl);
    setAlerts((prev) => [...prev, { ...item, _uid: uid, _expire: Date.now() + s.duration * 1000 }].slice(-3));
  };

  /* 新的斗內：第一次載入只把既有紀錄標成已看過，不要把歷史紀錄全部重播一次 */
  useEffect(() => {
    const list = asArray(pick(payload, "items", "donations"));
    if (!seeded.current) {
      list.forEach((d) => seen.current.add(alertKey(d)));
      seeded.current = true;
      return;
    }
    const fresh = list.filter((d) => {
      const id = alertKey(d);
      if (seen.current.has(id)) return false;
      seen.current.add(id);
      return true;
    });
    // 最低金額：一樣標成已看過，但不彈。之後即使調低門檻也不會補播舊紀錄。
    fresh
      .filter((d) => passesAlertThreshold(settingsRef.current, d))
      .forEach((d, i) => showAlert(d, `${alertKey(d)}-${Date.now()}-${i}`));
     
  }, [payload]);

  /* 「測試通知」按鈕：後端把時間戳寫進 feature_settings，這裡看到新的 testAt 就彈一則 */
  const testAt = Number(payload?.testAt) || 0;
  useEffect(() => {
    if (!testAt) return;
    if (lastTest.current === null || testAt === lastTest.current) {
      lastTest.current = testAt;
      return;
    }
    lastTest.current = testAt;
    // 測試通知不受最低金額限制（它就是拿來確認設定的）。
    showAlert(
      {
        donorName: "測試贊助者",
        amount: 300,
        token: "ZXC",
        message: settingsRef.current.testMessage,
      },
      `test-${testAt}`,
    );
     
  }, [testAt]);

  /* 到期移除 */
  useEffect(() => {
    if (!alerts.length) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setAlerts((prev) => (prev.some((a) => Number(a._expire) <= now) ? prev.filter((a) => Number(a._expire) > now) : prev));
    }, 250);
    return () => clearInterval(timer);
  }, [alerts.length]);

  if (!alerts.length) return <Placeholder>等待斗內通知…</Placeholder>;

  const fs = ALERT_FONT_SIZE_PX[settings.fontSize] ?? 16;
  return (
    <div className={`ovl-alerts ovl-pos-${settings.position}`}>
      {alerts.map((a) => {
        const name = String(pick(a, "donorName", "name") ?? "匿名");
        const message = formatAlertMessage(settings, a, goalAmount);
        const amountText = formatAlertAmount(settings, a, goalAmount);
        return (
          <div
            className="ovl-alert"
            key={String(a._uid ?? "")}
            style={{
              background: settings.backgroundColor,
              color: settings.textColor,
              borderRadius: `${settings.borderRadius}px`,
              boxShadow: settings.shadowEnabled ? "0 10px 32px rgba(0,0,0,.45)" : "none",
              fontFamily: ALERT_FONT_FAMILY[settings.fontFamily],
              fontSize: `${fs}px`,
              borderColor: `${settings.accentColor}55`,
              animation: `ovl-alert-${settings.animation} 450ms cubic-bezier(.2,.8,.2,1)`,
            }}
          >
            {settings.showAvatar && (
              <div className="av" style={{ background: settings.accentColor, color: settings.backgroundColor }}>
                {name.charAt(0)}
              </div>
            )}
            <div className="copy">
              <div className="who">{name}</div>
              {settings.showMessage && <div className="msg">{message}</div>}
            </div>
            {settings.showAmount && (
              <div className="amt" style={{ color: settings.accentColor }}>
                {amountText}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 頻道數據：追隨數等。 */
function StatsView({ payload }: ViewProps) {
  const platforms = asArray(pick(payload, "platforms"));
  const followers = num(pick(payload, "followers"));

  let entries: { label: string; value: string; color: string }[];
  if (platforms.length) {
    entries = platforms.map((p) => ({
      label: String(pick(p, "name", "platform") ?? "平台"),
      value: fmt(num(pick(p, "followers", "count", "value"))),
      color: String(pick(p, "color") ?? "#ff5600"),
    }));
  } else {
    entries = [
      { label: "Twitch", value: fmt(num(pick(payload, "twitch", "twitchFollowers")) ?? followers), color: "#9146ff" },
      { label: "YouTube", value: fmt(num(pick(payload, "youtube", "youtubeFollowers")) ?? followers), color: "#ff0033" },
    ];
  }

  if (!entries.some((e) => e.value !== "--")) return <Placeholder>等待頻道數據…</Placeholder>;

  return (
    <div className="ovl-stats">
      {entries.map((e, i) => (
        <div className="ovl-stat" key={e.label + i}>
          <small>{e.label}</small>
          <strong style={{ color: e.color }}>{e.value}</strong>
        </div>
      ))}
    </div>
  );
}

/** 同時觀看人數：大字。 */
function ViewersView({ payload }: ViewProps) {
  const count = num(pick(payload, "viewers"));
  const known = payload?.known !== false && count !== null;
  const label = String(pick(payload, "label") ?? "觀看人數");
  const title = String(pick(payload, "title") ?? "");
  const display = known
    ? payload?.thousands
      ? (count as number).toLocaleString("zh-TW")
      : String(count)
    : String(pick(payload, "knownLabel") ?? "--");

  return (
    <div className="ovl-viewers">
      {title ? <div className="t">{title}</div> : null}
      <div className="row">
        <span className="lbl">{label}</span>
        <span className="n">{display}</span>
      </div>
      {!known ? <div className="hint">等待觀看人數…</div> : null}
    </div>
  );
}

/** 即時比分板。 */
function ScoreboardView({ payload }: ViewProps) {
  const rows = asArray(pick(payload, "participants", "items"));
  if (!rows.length) return <Placeholder>等待比分資料…</Placeholder>;
  return (
    <div className="ovl-board">
      {rows.slice(0, 4).map((p, i) => {
        const rank = num(p.rank) ?? i + 1;
        const opacity = num(p.opacity) ?? 80;
        return (
          <div
            className="ovl-board-card"
            key={String(p.id ?? rank)}
            style={{
              borderColor: String(pick(p, "border", "accent") ?? "#ff5600"),
              color: String(pick(p, "text") ?? "#ffffff"),
              background: `rgba(16,19,26,${Math.min(1, Math.max(0, opacity / 100))})`,
            }}
          >
            <div className="rank">
              <small>RANK</small>
              <strong>{String(rank).padStart(2, "0")}</strong>
            </div>
            <div className="player">
              <span>{rank === 1 ? "目前領先" : "參與者"}</span>
              <strong>{String(p.name ?? "")}</strong>
            </div>
            <div className="value">
              <span>PTS</span>
              <strong>{String(p.score ?? 0)}</strong>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 追隨／訂閱提醒：只播最新的那一筆。 */
function FollowerAlertView({ payload }: ViewProps) {
  const [shown, setShown] = useState<Record<string, unknown> | null>(null);
  const seen = useRef<Set<string>>(new Set());

  useEffect(() => {
    const latest = asArray(pick(payload, "events", "items"))[0];
    if (!latest) return;
    const id = String(latest.id ?? `${latest.kind ?? ""}|${latest.name ?? ""}|${latest.createdAt ?? ""}`);
    if (seen.current.has(id)) return;
    seen.current.add(id);
    setShown(latest);
    const duration = Math.max(2, num(pick(payload, "duration")) ?? 6);
    const timer = setTimeout(() => setShown(null), duration * 1000);
    return () => clearTimeout(timer);
     
  }, [payload]);

  if (!shown) return <Placeholder>等待追隨或訂閱…</Placeholder>;

  const name = String(shown.name ?? "");
  const kind = shown.kind === "sub" ? "sub" : "follow";
  const template = String(
    kind === "sub" ? pick(payload, "subText") ?? "感謝 {name} 訂閱！" : pick(payload, "followText") ?? "感謝 {name} 追隨！"
  );
  const what = template
    .replace("{name}", name)
    .replace("{tier}", String(shown.tier ?? ""))
    .replace("{months}", String(shown.months ?? ""));

  return (
    <div className="ovl-follow">
      <div className="av">{name.charAt(0) || "?"}</div>
      <div style={{ minWidth: 0 }}>
        <div className="name">{name}</div>
        <div className="what">{what}</div>
        {shown.message ? <div className="msg">「{String(shown.message)}」</div> : null}
      </div>
    </div>
  );
}

/** 斗內跑馬燈。 */
function TickerView({ payload }: ViewProps) {
  const items = asArray(pick(payload, "items", "donations"));
  if (!items.length) return <Placeholder>等待斗內跑馬燈…</Placeholder>;

  const segment = (prefix: string) =>
    items.map((d, i) => (
      <span className="ovl-ticker-item" key={`${prefix}-${i}`}>
        <strong>{String(pick(d, "name", "donorName") ?? "匿名")}</strong>
        <span style={{ color: "#ff9d00", fontWeight: 700 }}>
          {String(d.amount ?? "")} {String(pick(d, "currency", "token") ?? "ZXC")}
        </span>
        {d.message ? <span style={{ opacity: 0.75 }}>{String(d.message)}</span> : null}
        <span className="sep">💛</span>
      </span>
    ));

  return (
    <div className="ovl-ticker">
      <div className="ovl-ticker-track">
        {segment("a")}
        {segment("b")}
      </div>
    </div>
  );
}

const RARITY: Record<string, { bg: string; fg: string }> = {
  R: { bg: "#e6ebf2", fg: "#475569" },
  SR: { bg: "#dbeafe", fg: "#1d4ed8" },
  SSR: { bg: "#fef3c7", fg: "#b45309" },
  UR: { bg: "#fde68a", fg: "#92400e" },
};

/** 斗內卡牌（抽卡式）。 */
function CardsView({ payload }: ViewProps) {
  const cards = asArray(pick(payload, "cards", "items"));
  if (!cards.length) return <Placeholder>等待斗內卡牌…</Placeholder>;
  return (
    <div className="ovl-cards">
      {cards.slice(0, 8).map((c, i) => {
        const rarity = String(c.rarity ?? "R");
        const tone = RARITY[rarity] ?? RARITY.R;
        return (
          <div
            className="ovl-card"
            key={String(c.id ?? i)}
            style={{ background: `linear-gradient(160deg, ${tone.bg}, #ffffff)` }}
          >
            <span className="tier" style={{ color: tone.fg }}>
              {rarity}
            </span>
            <span className="icon">{String(c.emoji ?? "🎴")}</span>
            <span className="name">{String(c.name ?? "")}</span>
            <span className="mult">x{String(c.multiplier ?? "1")}</span>
          </div>
        );
      })}
    </div>
  );
}

/** 斗內影片：播放佇列第一支。 */
function VideoView({ payload }: ViewProps) {
  const queue = asArray(pick(payload, "queue", "items"));
  const current = queue[0];
  const src = absUrl(pick(current ?? {}, "videoUrl", "url"));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    setFailed(false);
  }, [src]);

  if (!current) return <Placeholder>等待斗內影片…</Placeholder>;

  return (
    <div className="ovl-video">
      <div className="ovl-video-head">
        <span>{String(pick(current, "donorName", "name") ?? "匿名")}</span>
        <span className="badge">已排播</span>
      </div>
      <div className="player">
        {src && !failed ? (
          <video src={src} autoPlay playsInline onError={() => setFailed(true)} />
        ) : (
          <div className="ovl-video-fail">{failed ? "影片無法載入" : "沒有影片網址"}</div>
        )}
      </div>
      {current.message ? <div className="ovl-video-msg">「{String(current.message)}」</div> : null}
      {queue.length > 1 ? (
        <div className="ovl-video-queue">
          {queue.slice(1, 6).map((d, i) => (
            <span key={i}>
              {i + 2}. {String(pick(d, "donorName", "name") ?? "匿名")}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function OverlayView({ def, payload }: { def: OverlayDef; payload: Record<string, unknown> }) {
  switch (def.key) {
    case "chat": return <ChatView payload={payload} />;
    case "captions": return <CaptionsView payload={payload} />;
    case "donation-goal": return <GoalsView payload={payload} />;
    case "donation-alert": return <AlertsView payload={payload} />;
    case "channel-stats": return <StatsView payload={payload} />;
    case "live-viewers": return <ViewersView payload={payload} />;
    case "scoreboard": return <ScoreboardView payload={payload} />;
    case "follower-alert": return <FollowerAlertView payload={payload} />;
    case "donation-ticker": return <TickerView payload={payload} />;
    case "donation-cards": return <CardsView payload={payload} />;
    case "donation-video": return <VideoView payload={payload} />;
    default: return <Placeholder>這個疊加層還沒有畫面。</Placeholder>;
  }
}

/* ───────────────────────── 頁面 ───────────────────────── */

export default function OverlayPage() {
  const [target, setTarget] = useState<Target | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    setTarget(parseTarget());
  }, []);

  useEffect(() => {
    if (target?.def) document.title = `${target.def.name} · OBS 疊加層`;
    else if (target) document.title = "OBS 疊加層";
  }, [target]);

  const url = target?.def && target.token ? endpointFor(target.def, target.token) : null;
  const pollMs = target?.def ? pollIntervalFor(target.def) : 15000;
  const { payload, error } = useOverlayData(url, pollMs);

  let content: ReactNode = null;
  if (target) {
    if (!target.def) content = <UnknownView type={target.type} token={target.token} />;
    else if (!target.token) content = <MissingTokenView def={target.def} />;
    else if (payload?.enabled === false) content = null; // 來源已停用：整片透明
    else if (error && payload === null) content = <ErrorView def={target.def} error={error} />;
    else content = <OverlayView def={target.def} payload={payload ?? {}} />;
  }

  return (
    <>
      <OverlayStyle />
      {content}
    </>
  );
}

/* ───────────────────────── 樣式 ───────────────────────── */

function OverlayStyle() {
  // OBS Browser Source 要的是透明背景；根 layout 的 globals.css 會上底色，
  // 所以在這裡覆寫。這段 <style> 會進靜態 HTML，不等 hydration 就生效。
  return <style>{`
    html,body{background:transparent!important;margin:0!important;padding:0!important;overflow:hidden!important}
    body{width:100vw;height:100vh;color:#fff;
      font-family:"Inter","PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,-apple-system,sans-serif;
      font-variant-numeric:tabular-nums;
      -webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}

    .ovl-placeholder{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);
      display:inline-flex;align-items:center;gap:10px;padding:10px 18px;border-radius:999px;
      background:rgba(13,17,26,.72);border:1px solid rgba(255,255,255,.14);
      font-size:16px;font-weight:600;color:rgba(255,255,255,.85);white-space:nowrap;
      backdrop-filter:blur(8px)}
    .ovl-placeholder .dot{width:10px;height:10px;border-radius:50%;background:#f0c35a;
      animation:ovl-pulse 1.6s ease-in-out infinite}
    @keyframes ovl-pulse{0%,100%{opacity:.35}50%{opacity:1}}

    .ovl-chat{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);
      width:min(80vw,800px);max-height:46vh;padding:12px 16px;border-radius:14px;
      background:rgba(0,0,0,.6);overflow:hidden}
    .ovl-chat-list{display:flex;flex-direction:column;gap:6px;max-height:calc(46vh - 24px);
      overflow:auto;scrollbar-width:none;min-height:0}
    .ovl-chat-list::-webkit-scrollbar{display:none}
    .ovl-chat-line{display:flex;gap:8px;align-items:flex-start;font-size:20px;
      line-height:1.35;text-shadow:0 2px 8px rgba(0,0,0,.55)}
    .ovl-chat-line img{width:24px;height:24px;border-radius:50%;margin-top:2px;flex-shrink:0}
    .ovl-chat-line strong{flex-shrink:0;font-weight:800}
    .ovl-chat-line span{min-width:0;overflow-wrap:anywhere}
    /* T-27：徽章、表情、慢速模式提示 */
    .ovl-chat-badges{display:inline-flex;align-items:center;gap:3px;flex-wrap:wrap;
      flex-shrink:0;max-width:60%;margin-top:3px}
    .ovl-badge{font-size:11px;line-height:1;font-weight:800;padding:3px 6px;
      border-radius:5px;background:rgba(255,255,255,.18);color:#fff;white-space:nowrap}
    .ovl-badge-owner,.ovl-badge-broadcaster{background:#f0c35a;color:#0a0b0e}
    .ovl-badge-moderator{background:#059669}
    .ovl-badge-vip{background:#db2777}
    .ovl-badge-subscriber,.ovl-badge-founder{background:#7c3aed}
    .ovl-badge-member{background:#2563eb}
    .ovl-badge-verified{background:#0891b2}
    .ovl-emote{width:auto!important;height:1.7em!important;border-radius:0!important;
      vertical-align:middle;margin:0 1px}
    .ovl-slow{position:fixed;right:14px;top:14px;z-index:30;padding:4px 10px;
      border-radius:999px;background:rgba(13,17,26,.7);
      border:1px solid rgba(255,255,255,.14);font-size:12px;font-weight:700;
      color:rgba(255,255,255,.75)}

    .ovl-captions{position:fixed;left:50%;bottom:48px;transform:translateX(-50%);
      width:min(92vw,960px);display:flex;flex-direction:column;gap:8px;
      align-items:center;text-align:center}
    .ovl-cap{max-width:100%;background:rgba(13,17,26,.82);
      border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:14px 22px;
      font-size:30px;font-weight:800;line-height:1.4;
      text-shadow:0 2px 10px rgba(0,0,0,.4);overflow-wrap:anywhere}
    .ovl-cap.is-partial{opacity:.6;font-style:italic}
    .ovl-cap .who{display:inline-block;margin-right:10px;padding:2px 10px;
      border-radius:999px;background:rgba(255,255,255,.12);font-size:14px;
      font-weight:700;vertical-align:middle}

    .ovl-goals{position:fixed;left:50%;bottom:30px;transform:translateX(-50%);
      width:min(90vw,600px);display:flex;flex-direction:column;gap:10px}
    .ovl-goal{background:rgba(0,0,0,.72);border:1px solid rgba(255,255,255,.1);
      border-radius:14px;padding:12px 16px}
    .ovl-goal-head{display:flex;justify-content:space-between;gap:12px;
      font-size:18px;font-weight:700;margin-bottom:8px}
    .ovl-goal-bar{height:12px;border-radius:999px;background:rgba(255,255,255,.15);
      overflow:hidden}
    .ovl-goal-fill{height:100%;border-radius:999px;
      background:#f0c35a;transition:width .6s ease}
    .ovl-goal-foot{display:flex;justify-content:space-between;gap:12px;
      margin-top:6px;font-size:14px;opacity:.9}

    /* 斗內通知：位置／顏色／字級由後台設定以 inline style 套用，這裡只給版型，尺寸用 em 跟著設定縮放 */
    .ovl-alerts{position:fixed;width:min(90vw,520px);display:flex;flex-direction:column;gap:12px;z-index:20}
    .ovl-pos-top-center{top:80px;left:50%;transform:translateX(-50%);align-items:center}
    .ovl-pos-bottom-center{bottom:80px;left:50%;transform:translateX(-50%);align-items:center}
    .ovl-pos-top-left{top:80px;left:24px;align-items:flex-start}
    .ovl-pos-top-right{top:80px;right:24px;align-items:flex-end}
    .ovl-alert{display:flex;align-items:center;gap:.85em;border:1px solid rgba(255,255,255,.25);
      padding:1em 1.35em;min-width:min(320px,86vw);max-width:100%;flex-wrap:wrap}
    .ovl-alert .av{width:2.7em;height:2.7em;border-radius:50%;
      display:flex;align-items:center;justify-content:center;font-size:.95em;
      font-weight:800;flex-shrink:0}
    /* 360px 時金額欄很長，會把名字擠成一行一個字；copy 給最小寬度，放不下就讓金額換行。 */
    .ovl-alert .copy{flex:1 1 160px;min-width:0}
    .ovl-alert .who{font-size:1.05em;font-weight:700;line-height:1.3;overflow-wrap:anywhere}
    .ovl-alert .msg{font-size:.9em;opacity:.72;line-height:1.4;overflow-wrap:anywhere;
      display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .ovl-alert .amt{font-size:1.3em;font-weight:800;flex-shrink:0;margin-left:auto;
      font-family:"JetBrains Mono",ui-monospace,Consolas,monospace;
      font-variant-numeric:tabular-nums;white-space:nowrap}
    @keyframes ovl-alert-slide{from{opacity:0;transform:translateX(-40px)}to{opacity:1;transform:none}}
    @keyframes ovl-alert-fade{from{opacity:0}to{opacity:1}}
    @keyframes ovl-alert-pop{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:scale(1)}}
    @keyframes ovl-alert-bounce{0%{opacity:0;transform:scale(.3)}50%{opacity:1;transform:scale(1.06)}70%{transform:scale(.94)}100%{transform:scale(1)}}

    .ovl-stats{position:fixed;right:30px;bottom:30px;display:flex;
      background:rgba(0,0,0,.8);border:1px solid rgba(255,255,255,.1);
      border-radius:14px;padding:12px 18px}
    .ovl-stat{min-width:96px;text-align:center;padding:0 14px}
    .ovl-stat+.ovl-stat{border-left:1px solid rgba(255,255,255,.12)}
    .ovl-stat small{display:block;font-size:12px;letter-spacing:.05em;
      text-transform:uppercase;opacity:.5;margin-bottom:4px;font-weight:700}
    .ovl-stat strong{font-size:26px;font-weight:800;
      font-family:"JetBrains Mono",ui-monospace,Consolas,monospace;
      font-variant-numeric:tabular-nums}

    .ovl-viewers{position:fixed;top:24px;right:24px;display:flex;flex-direction:column;
      gap:2px;padding:10px 18px;border-radius:14px;background:rgba(13,17,26,.82);
      border:1px solid rgba(255,255,255,.1)}
    .ovl-viewers .t{font-size:14px;font-weight:700;color:#f0c35a}
    .ovl-viewers .row{display:flex;align-items:baseline;gap:8px}
    .ovl-viewers .lbl{font-size:15px;opacity:.8}
    .ovl-viewers .n{font-size:52px;font-weight:800;line-height:1.05;
      font-family:"JetBrains Mono",ui-monospace,Consolas,monospace;
      font-variant-numeric:tabular-nums;color:#f0c35a}
    .ovl-viewers .hint{font-size:13px;opacity:.6}

    .ovl-board{position:fixed;top:28px;left:50%;transform:translateX(-50%);
      display:flex;flex-direction:row;gap:10px;flex-wrap:wrap;justify-content:center;
      max-width:96vw}
    .ovl-board-card{display:grid;grid-template-columns:auto 1fr auto;align-items:center;
      gap:16px;min-width:300px;padding:12px 18px;border-radius:16px;border:2px solid;
      background:rgba(16,19,26,.8)}
    .ovl-board-card .rank{display:flex;flex-direction:column;align-items:center;min-width:52px}
    .ovl-board-card .rank small{font-size:10px;letter-spacing:.12em;opacity:.7}
    .ovl-board-card .rank strong{font-size:30px;line-height:1;font-weight:800}
    .ovl-board-card .player{display:flex;flex-direction:column;min-width:0}
    .ovl-board-card .player span{font-size:11px;opacity:.65}
    .ovl-board-card .player strong{font-size:20px;font-weight:700;white-space:nowrap;
      overflow:hidden;text-overflow:ellipsis;max-width:240px}
    .ovl-board-card .value{display:flex;flex-direction:column;align-items:flex-end;min-width:64px}
    .ovl-board-card .value span{font-size:10px;letter-spacing:.12em;opacity:.7}
    .ovl-board-card .value strong{font-size:30px;line-height:1;font-weight:800;
      font-family:"JetBrains Mono",ui-monospace,Consolas,monospace;
      font-variant-numeric:tabular-nums}

    .ovl-follow{position:fixed;top:24px;right:24px;display:flex;align-items:center;gap:12px;
      padding:14px 20px;border-radius:14px;background:rgba(13,17,26,.86);
      border:1px solid rgba(240,195,90,.4);max-width:420px;
      animation:ovl-in .4s cubic-bezier(.2,.8,.2,1)}
    .ovl-follow .av{width:44px;height:44px;border-radius:50%;background:#f0c35a;
      color:#0a0b0e;
      display:flex;align-items:center;justify-content:center;font-size:18px;
      font-weight:800;flex-shrink:0}
    .ovl-follow .name{font-size:18px;font-weight:800;color:#f0c35a}
    .ovl-follow .what{font-size:15px;opacity:.85}
    .ovl-follow .msg{font-size:13px;opacity:.6;margin-top:2px;overflow:hidden;
      text-overflow:ellipsis;white-space:nowrap;max-width:280px}

    .ovl-ticker{position:fixed;left:0;right:0;bottom:0;overflow:hidden;
      background:rgba(13,17,26,.85);padding:10px 0;white-space:nowrap}
    .ovl-ticker-track{display:inline-flex;align-items:center;
      animation:ovl-marquee 26s linear infinite;will-change:transform}
    @keyframes ovl-marquee{from{transform:translateX(0)}to{transform:translateX(-50%)}}
    .ovl-ticker-item{display:inline-flex;align-items:center;gap:8px;font-size:18px;
      padding:0 8px;flex-shrink:0}
    .ovl-ticker-item .sep{opacity:.45;padding:0 8px}

    .ovl-cards{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
      gap:14px;flex-wrap:wrap;padding:40px}
    .ovl-card{width:190px;aspect-ratio:3/4;display:flex;flex-direction:column;
      align-items:center;justify-content:center;gap:6px;border-radius:12px;padding:10px;
      text-align:center;box-shadow:0 6px 18px rgba(15,23,42,.28)}
    .ovl-card .tier{font-size:12px;font-weight:800;letter-spacing:.08em}
    .ovl-card .icon{font-size:34px;line-height:1}
    .ovl-card .name{font-size:14px;font-weight:700;color:#0d111a;
      display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .ovl-card .mult{font-size:12px;color:#64748b}

    .ovl-video{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      width:min(720px,calc(100vw - 40px));border-radius:14px;overflow:hidden;
      background:rgba(13,17,26,.9);color:#fff}
    .ovl-video-head{display:flex;align-items:center;gap:10px;padding:10px 16px;
      font-size:16px;font-weight:700}
    .ovl-video-head .badge{padding:2px 8px;border-radius:999px;background:#f0c35a;
      color:#0a0b0e;font-size:12px;font-weight:700}
    .ovl-video .player{aspect-ratio:16/9;background:rgba(0,0,0,.45);
      display:flex;align-items:center;justify-content:center}
    .ovl-video video{width:100%;height:100%;object-fit:contain}
    .ovl-video-msg{padding:10px 16px;font-size:14px;opacity:.8}
    .ovl-video-queue{padding:10px 16px;border-top:1px solid rgba(255,255,255,.1);
      display:flex;flex-direction:column;gap:4px;font-size:13px;opacity:.7}
    .ovl-video-fail{padding:20px;font-size:14px;opacity:.7;text-align:center}

    .ovl-help{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
      padding:24px}
    .ovl-help-card{background:rgba(13,17,26,.92);border:1px solid rgba(255,255,255,.14);
      border-radius:16px;padding:20px 24px;max-width:min(560px,92vw);max-height:80vh;
      overflow:auto;font-size:16px;line-height:1.6}
    .ovl-help-title{font-size:20px;font-weight:800;margin-bottom:8px}
    .ovl-help-card p{margin:6px 0}
    .ovl-help-card ul{margin:8px 0 0;padding-left:20px}
    .ovl-help-card li{margin:3px 0}
    .ovl-help-card code{background:rgba(255,255,255,.1);padding:1px 6px;
      border-radius:6px;font-size:14px}
    .ovl-dim{opacity:.6}
  `}</style>;
}
