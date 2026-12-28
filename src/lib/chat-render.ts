/**
 * 聊天室疊加層的共用顯示邏輯（T-27）。
 *
 * overlay 與 dashboard 預覽都 import 這裡，避免「預覽看得到、OBS 看不到」的漂移。
 * 身分組沿用平台自己的角色（broadcaster/moderator/vip/subscriber），
 * 不另外發明一套站內階級。
 */

export type ChatBadge = { id: string; label: string };
export type ChatEmote = { id: string; name: string; start: number; end: number };
export type ChatRole = "owner" | "moderator" | "vip" | "subscriber" | "member" | "viewer";

/** 身分組的顯示文字與預設顏色（平台沒給名字顏色時使用）。 */
export const CHAT_ROLE_META: Record<string, { label: string; color: string }> = {
  owner: { label: "主播", color: "#ff5600" },
  moderator: { label: "管理", color: "#34d399" },
  vip: { label: "VIP", color: "#f472b6" },
  subscriber: { label: "訂閱", color: "#a78bfa" },
  member: { label: "會員", color: "#60a5fa" },
  viewer: { label: "", color: "" },
};

const NAME_COLORS = ["#a78bfa", "#60a5fa", "#34d399", "#f472b6", "#fbbf24", "#fb7185"];

/** 清單項一律是「物件或可丟給 String() 的雜值」——回 Record 陣列，
 *  讓下游 map 的 item 可以安全存取欄位（clip 吃 unknown，不會炸）。 */
function list(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null);
  if (typeof raw === "string" && raw.trim()) {
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v)
        ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

function clip(value: unknown, max: number): string {
  return String(value ?? "").slice(0, max);
}

export function normalizeChatBadges(raw: unknown): ChatBadge[] {
  return list(raw)
    .map((b: Record<string, unknown>) => ({ id: clip(b?.id, 30), label: clip(b?.label, 20) || clip(b?.id, 30) }))
    .filter((b) => b.id)
    .slice(0, 6);
}

export function normalizeChatEmotes(raw: unknown): ChatEmote[] {
  return list(raw)
    .map((e: Record<string, unknown>) => ({
      id: clip(e?.id, 40),
      name: clip(e?.name, 60),
      start: Number(e?.start),
      end: Number(e?.end),
    }))
    .filter((e) => e.id && Number.isInteger(e.start) && Number.isInteger(e.end) && e.start >= 0 && e.end >= e.start)
    .sort((a, b) => a.start - b.start)
    .slice(0, 30);
}

export function normalizeChatRole(raw: unknown, isOwner = false): ChatRole {
  if (isOwner) return "owner";
  const role = String(raw ?? "");
  return role in CHAT_ROLE_META && role !== "" ? (role as ChatRole) : "viewer";
}

export function chatRoleLabel(role: ChatRole | string): string {
  return CHAT_ROLE_META[String(role)]?.label ?? "";
}

/**
 * 名字顏色：平台顏色 > 身分組顏色 > 依名字雜湊。
 * showRoleColors 關閉時跳過身分組顏色，但平台顏色仍保留（那是使用者自己選的）。
 */
export function chatNameColor(
  item: { userName?: unknown; color?: unknown; role?: unknown; isOwner?: boolean },
  showRoleColors = true,
): string {
  const platformColor = String(item?.color ?? "");
  if (/^#[0-9a-fA-F]{6}$/.test(platformColor)) return platformColor;
  if (showRoleColors) {
    const roleColor = CHAT_ROLE_META[normalizeChatRole(item?.role, item?.isOwner)]?.color;
    if (roleColor) return roleColor;
  }
  const name = String(item?.userName ?? "");
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return NAME_COLORS[hash % NAME_COLORS.length];
}

/** Twitch 表情圖（官方 CDN，不需要付費服務）。 */
export function twitchEmoteUrl(id: string, scale: "1.0" | "2.0" | "3.0" = "2.0"): string {
  return `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/${scale}`;
}

export type ChatSegment =
  | { type: "text"; text: string }
  | { type: "emote"; text: string; id: string };

/**
 * 依表情位置把訊息切成文字與表情片段。
 * 重疊或超出範圍的片段直接跳過（寧可顯示原文，也不要切出半個字）。
 */
export function splitChatMessage(text: string, emotes: ChatEmote[]): ChatSegment[] {
  const source = String(text ?? "");
  const segments: ChatSegment[] = [];
  let cursor = 0;
  for (const e of [...emotes].sort((a, b) => a.start - b.start)) {
    if (e.start < cursor || e.end >= source.length) continue;
    if (e.start > cursor) segments.push({ type: "text", text: source.slice(cursor, e.start) });
    segments.push({ type: "emote", text: source.slice(e.start, e.end + 1), id: e.id });
    cursor = e.end + 1;
  }
  if (cursor < source.length) segments.push({ type: "text", text: source.slice(cursor) });
  return segments;
}

/** 徽章 id 只留安全字元，當 CSS class 用。 */
export function chatBadgeClass(id: string): string {
  const safe = String(id ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
  return `ovl-badge${safe ? ` ovl-badge-${safe}` : ""}`;
}
