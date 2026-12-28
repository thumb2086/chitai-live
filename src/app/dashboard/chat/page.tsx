"use client";
import Link from "next/link";

import { useCallback, useEffect, useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { api, type PlatformConnections } from "@/lib/api";
import { Loading, ErrorBox } from "@/components/ui";
import { chatNameColor, normalizeChatBadges, normalizeChatRole } from "@/lib/chat-render";
import {
  OverlaySettingsPage, OverlayPreview, OverlayOutput, OverlayEditor,
  SettingsTabs, SettingsTabPanel, SettingsCard, OverlayTokenProvider,
} from "@/components/overlay-settings";

/**
 * Chat overlay settings.
 *
 * The markup deliberately mirrors the `.chat-settings-*` class family that
 * livio's stylesheet defines (see public/css/dashboard.*.css) rather than
 * inventing Tailwind: header -> summary -> workspace(preview | output) -> tabs
 * -> tab panels -> cards.
 */
const FAMILY = "chat-settings";

const TABS = [
  { key: "basic", label: "基本" },
  { key: "style", label: "樣式" },
  { key: "filter", label: "過濾" },
  { key: "account", label: "平台" },
];

const FONT_SIZE: Record<string, string> = { "小": "12px", "中": "15px", "大": "18px" };

const CONNECTIONS = [
  { key: "twitch", label: "Twitch 聊天室", note: "需要 Channel:Read:subscriptions 權限" },
  { key: "youtube", label: "YouTube 聊天室", note: "需要 live chat 讀取權限" },
];

export default function ChatPage() {
  return (
    <OverlayTokenProvider overlayKey="chat">
      <ChatInner />
    </OverlayTokenProvider>
  );
}

function ChatInner() {
  type ChatSettings = {
    enabled?: boolean;
    maxMessages?: string;
    theme?: string;
    fontSize?: string;
    slowModeSeconds?: number;
    showRoleColors?: boolean;
    showBadges?: boolean;
    [k: string]: unknown;
  };
  const [settings, setSettings] = useState<ChatSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState("basic");
  const [connections, setConnections] = useState<PlatformConnections>({});
  const [messages, setMessages] = useState<{ user: string; text: string; role: string; badges: { id: string; label: string }[] }[]>([]);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    Promise.all([api.getChat(), api.getConnections()])
      .then(([s, c]) => {
        setSettings(s as ChatSettings);
        setConnections(c ?? {});
      })
      .catch((e) => setError(e?.message || "載入失敗"))
      .finally(() => setLoading(false));

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, []);

  // The overlay iframe carries the live chat; this list only previews the
  // styling between real messages.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    setMessages([
      { user: "User1", text: "哈囉！大家好", role: "viewer", badges: [] },
      { user: "SuperChat", text: "太精采了！繼續加油 🎉", role: "subscriber", badges: [{ id: "subscriber", label: "訂閱" }] },
      { user: "管理員", text: "請勿洗頻，謝謝", role: "moderator", badges: [{ id: "moderator", label: "管理" }] },
    ]);
    intervalRef.current = setInterval(() => {
      setMessages((prev) => {
        const samples = [
          { user: "小明", text: "Nice!", role: "viewer", badges: [] },
          { user: "阿花", text: "加油！", role: "viewer", badges: [] },
          { user: "新觀眾", text: "哈哈哈", role: "viewer", badges: [] },
          { user: "老粉絲", text: "77777", role: "subscriber", badges: [{ id: "subscriber", label: "訂閱" }] },
          { user: "主播", text: "感謝大家", role: "owner", badges: [{ id: "owner", label: "主播" }] },
        ];
        return [...prev.slice(-19), samples[Math.floor(Math.random() * samples.length)]];
      });
    }, 5000);
  }, []);

  const update = useCallback(
    async (partial: Record<string, unknown>) => {
      const merged = { ...settings, ...partial };
      setSettings(merged);
      try {
        await api.saveChat(merged);
      } catch {
        setError("儲存失敗");
      }
    },
    [settings]
  );

  if (loading) return <Loading />;
  if (error && !settings) return <ErrorBox message={error} />;

  const maxCount = parseInt(String(settings?.maxMessages ?? "50").replace(/\D/g, "")) || 50;
  const theme = settings?.theme ?? "dark";
  const fontSize = FONT_SIZE[settings?.fontSize ?? "中"] ?? "15px";
  const slowMode = Math.max(0, Number(settings?.slowModeSeconds) || 0);
  const connectedCount = CONNECTIONS.filter((c) => connections[c.key]?.connected).length;

  return (
    <OverlaySettingsPage
      family={FAMILY}
      icon={<MessagesSquare size={26} />}
      title="聊天室"
      description="自訂直播聊天室的顯示樣式、字型與過濾規則。"
      summary={[
        {
          label: "模組狀態",
          value: (
            <span className={settings?.enabled ? "is-enabled" : ""}>
              {settings?.enabled ? "已啟用" : "已停用"}
            </span>
          ),
        },
        { label: "主題", value: theme === "light" ? "淺色" : theme === "transparent" ? "透明" : "深色" },
        { label: "慢速模式", value: slowMode > 0 ? `${slowMode} 秒` : "關閉" },
        { label: "已串接平台", value: `${connectedCount} / ${CONNECTIONS.length}` },
      ]}
    >
      <OverlayPreview family={FAMILY} title="整體顯示效果預覽">
        <div className="preview-frame-shell">
          {settings?.enabled ? (
            <div
              className={`preview-frame ${theme === "light" ? "bg-white" : theme === "transparent" ? "bg-transparent" : "bg-black/80"}`}
              style={{ padding: 12, display: "grid", gap: 8, alignContent: "start" }}
            >
              {messages.slice(-maxCount).map((m, i) => {
                const role = normalizeChatRole(m.role);
                const color = chatNameColor(
                  { userName: m.user, role },
                  settings?.showRoleColors !== false,
                );
                const badges = settings?.showBadges !== false ? normalizeChatBadges(m.badges) : [];
                return (
                  <div key={i} style={{ display: "flex", gap: 6, fontSize, lineHeight: 1.4, flexWrap: "wrap", alignItems: "center" }}>
                    {badges.map((b, bi) => (
                      <span
                        key={bi}
                        style={{
                          fontSize: 10, fontWeight: 800, lineHeight: 1, padding: "2px 5px",
                          borderRadius: 4, background: "rgba(255,255,255,.16)", color: "#fff",
                        }}
                      >
                        {b.label}
                      </span>
                    ))}
                    <strong style={{ flexShrink: 0, color }}>
                      {m.user}:
                    </strong>
                    <span style={{ color: theme === "light" ? "#1f2937" : "#ffffff" }}>{m.text}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="preview-frame preview-frame-chat-empty">
              <p>聊天室已停用，開啟後這裡會顯示即時訊息。</p>
            </div>
          )}
        </div>
      </OverlayPreview>

      <OverlayOutput title="聊天室輸出" />

      <OverlayEditor family={FAMILY} title="聊天室設定" hint="儲存後即時生效">
        <form className="stack" onSubmit={(e) => e.preventDefault()}>
          <SettingsTabs family={FAMILY} tabs={TABS} active={tab} onChange={setTab} label="聊天室設定分類" />

          <SettingsTabPanel family={FAMILY} tabKey="basic" active={tab}>
            <SettingsCard family={FAMILY} title="基本">
              <div className="chat-settings-switch">
                <span className="setting-switch-copy">
                  <strong>啟用聊天室</strong>
                  <span className="setting-switch-state">{settings?.enabled ? "開啟中" : "已關閉"}</span>
                  <span className="settings-note">在直播畫面中顯示聊天室疊加層。</span>
                </span>
                <span className="setting-switch-control">
                  <CreatorSwitch
                    checked={!!settings?.enabled}
                    onChange={(v) => update({ enabled: v })}
                    label="啟用聊天室"
                  />
                </span>
              </div>

              <div className="chat-settings-grid">
                <label className="field">
                  <span>顯示主題</span>
                  <select value={theme} onChange={(e) => update({ theme: e.target.value })}>
                    <option value="dark">深色主題</option>
                    <option value="light">淺色主題</option>
                    <option value="transparent">透明主題</option>
                  </select>
                </label>
                <label className="field">
                  <span>顯示訊息數量</span>
                  <select value={settings?.maxMessages ?? "最近 50 則"} onChange={(e) => update({ maxMessages: e.target.value })}>
                    <option>最近 30 則</option>
                    <option>最近 50 則</option>
                    <option>最近 100 則</option>
                  </select>
                </label>
                <label className="field">
                  <span>慢速模式</span>
                  <select
                    value={slowMode}
                    onChange={(e) => update({ slowModeSeconds: Number(e.target.value) })}
                  >
                    <option value={0}>關閉</option>
                    <option value={3}>3 秒</option>
                    <option value={5}>5 秒</option>
                    <option value={10}>10 秒</option>
                    <option value={30}>30 秒</option>
                    <option value={60}>60 秒</option>
                    <option value={120}>120 秒</option>
                    <option value={300}>300 秒</option>
                  </select>
                  <span className="settings-note">由後端真的限流；超過額度會回「請再等 N 秒」。</span>
                </label>
              </div>

              <div className="chat-settings-choices">
                {([
                  ["showBadges", "顯示徽章", "主播／管理／訂閱等平台身分"],
                  ["showEmotes", "顯示表情", "Twitch 表情以圖片顯示"],
                  ["showRoleColors", "身分組顏色", "名字依身分組上色（平台自訂色優先）"],
                ] as const).map(([key, label, note]) => (
                  <label key={key} className="chat-settings-choice">
                    <input
                      type="checkbox"
                      checked={settings?.[key] !== false}
                      onChange={(e) => update({ [key]: e.target.checked })}
                    />
                    <span>
                      <strong>{label}</strong>
                      <span className="settings-note">{note}</span>
                    </span>
                  </label>
                ))}
              </div>
            </SettingsCard>
          </SettingsTabPanel>

          <SettingsTabPanel family={FAMILY} tabKey="style" active={tab}>
            <SettingsCard family={FAMILY} title="字體與動畫">
              <div className="chat-settings-grid">
                <label className="field">
                  <span>字型大小</span>
                  <select value={settings?.fontSize ?? "中"} onChange={(e) => update({ fontSize: e.target.value })}>
                    <option>小</option>
                    <option>中</option>
                    <option>大</option>
                  </select>
                </label>
                <label className="field">
                  <span>訊息淡入時間</span>
                  <select defaultValue="中">
                    <option>關閉</option>
                    <option>短</option>
                    <option>中</option>
                    <option>長</option>
                  </select>
                </label>
              </div>
            </SettingsCard>
          </SettingsTabPanel>

          <SettingsTabPanel family={FAMILY} tabKey="filter" active={tab}>
            <SettingsCard family={FAMILY} title="訊息過濾">
              <div className="chat-settings-choices">
                {["隱藏只有表情符號", "隱藏重複訊息", "隱藏包含連結的訊息", "隱藏第一字為「/` 的指令"].map(
                  (rule, i) => (
                    <label key={rule} className="chat-settings-choice">
                      <input type="checkbox" defaultChecked={i < 2} />
                      <span>
                        <strong>{rule}</strong>
                      </span>
                    </label>
                  )
                )}
              </div>
              <p className="chat-settings-info">
                過濾只影響顯示，不會影響聊天室互動。不過濾的設定尚未串接各平台 API，目前為介面選項。
              </p>
            </SettingsCard>
          </SettingsTabPanel>

          <SettingsTabPanel family={FAMILY} tabKey="account" active={tab}>
            <SettingsCard family={FAMILY} title="平台串接">
              <div className="chat-settings-connections">
                {CONNECTIONS.map((c) => (
                  <div key={c.key} className="chat-settings-connection">
                    <span>
                      <strong>{c.label}</strong>
                      <span className="settings-note">{connections[c.key]?.channelName ?? c.note}</span>
                    </span>
                    <span className={`status-pill${connections[c.key]?.connected ? " status-ok" : ""}`}>
                      {connections[c.key]?.connected ? "已串接" : "未串接"}
                    </span>
                  </div>
                ))}
              </div>
              <Link href="/dashboard/connections">前往平台授權</Link>
            </SettingsCard>
          </SettingsTabPanel>

          <footer className="chat-settings-actions">
            <span className="settings-note">所有設定會即時套用到疊加層</span>
          </footer>
        </form>
      </OverlayEditor>
    </OverlaySettingsPage>
  );
}

/** Matches livio's `.setting-switch-*` markup rather than the shared Toggle. */
function CreatorSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center" }}>
      <input
        className="setting-switch-input"
        type="checkbox"
        role="switch"
        checked={checked}
        aria-label={label}
        onChange={(e) => onChange(e.target.checked)}
        style={{ position: "absolute", opacity: 0, width: 0, height: 0 }}
      />
      <span className="setting-switch-track" aria-hidden="true">
        <span className="setting-switch-thumb" />
      </span>
    </span>
  );
}
