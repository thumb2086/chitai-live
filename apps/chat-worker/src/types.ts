// 平台聊天的正規化型別。

export interface ChatMessage {
  /** 平台訊息 id（Twitch 的 tags.id、YouTube 的 item.id），用來去重。 */
  id: string;
  /** 平台上的顯示名稱。 */
  user: string;
  text: string;
  /** ISO 8601 時間。 */
  at: string;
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
