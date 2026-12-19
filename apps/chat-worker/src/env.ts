// Cloudflare Workers 的最小類型宣告。
// 這個 Worker 沒有執行期套件，型別只需要 D1 與 Env 這一小段，
// 所以刻意不依賴 @cloudflare/workers-types。

export interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  meta?: {
    changes?: number;
    rows_read?: number;
    rows_written?: number;
    duration?: number;
  };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface Env {
  DB: D1Database;
  /** HTTP 入口的驗證金鑰（wrangler secret）。cron 不需要。 */
  CHAT_WORKER_KEY?: string;
  /** Twitch OAuth app，只用來更新 refresh token。 */
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  /** Google OAuth app，只用來更新 YouTube token。 */
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
  /** Twitch IRC 收集視窗（秒），預設 45。 */
  TWITCH_WINDOW_SECONDS?: string;
  /** 每輪最多寫入的訊息數，預設 50。 */
  MAX_MESSAGES_PER_RUN?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ScheduledControllerLike {
  cron?: string;
  scheduledTime?: number;
}
