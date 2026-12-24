// 平台聊天的正規化型別。

/** 身分組（平台徽章 + 站內角色的最小共同表示）。 */
export type ChatRole = 'owner' | 'moderator' | 'vip' | 'subscriber' | 'member' | 'viewer';

/** 聊天室徽章：id 是穩定鍵（badge 顯示靠前端對照表），label 是後備文字。 */
export interface ChatBadge {
  id: string;
  label: string;
}

/**
 * 表情符號的位置（start/end 都是含頭含尾的字元索引，對齊 Twitch 的 emotes tag）。
 * 圖片由前端依平台組 URL，Worker 只存事實。
 */
export interface ChatEmote {
  id: string;
  name: string;
  start: number;
  end: number;
}

export interface ChatMessage {
  /** 平台訊息 id（Twitch 的 tags.id、YouTube 的 item.id），用來去重。 */
  id: string;
  /** 平台上的顯示名稱。 */
  user: string;
  text: string;
  /** ISO 8601 時間。 */
  at: string;
  /** 身分組；沒有就是一般觀眾。 */
  role?: ChatRole;
  /** 平台給的名字顏色（#RRGGBB）。沒設定就讓前端依身分組配色。 */
  color?: string;
  badges?: ChatBadge[];
  emotes?: ChatEmote[];
}

export interface ConnectionResult {
  platform: 'twitch' | 'youtube';
  channel: string;
  /** ok = 有讀取；skipped = 條件不足但正常跳過；error = 讀取失敗。 */
  status: 'ok' | 'skipped' | 'error';
  /** 收到幾則（含重複）。 */
  collected: number;
  /** 實際寫進 D1 幾則。 */
  inserted: number;
  reason?: string;
}

export interface ImportSummary {
  ok: boolean;
  trigger: 'cron' | 'http';
  startedAt: string;
  durationMs?: number;
  inserted: number;
  connections: ConnectionResult[];
  note?: string;
  error?: string;
}
