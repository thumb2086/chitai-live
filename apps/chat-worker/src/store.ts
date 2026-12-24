// D1 寫入：匯入目標（streams 對照）與聊天訊息。

import type { Env } from './env';
import type { ChatMessage } from './types';

export interface ImportTarget {
  stream_id: number;
  last_chat_id: string | null;
  last_cursor: string | null;
}

/**
 * 外部聊天沒有站內直播間，但 chat_messages.stream_id 是 NOT NULL + 外鍵。
 * 所以每個平台頻道配一間「匯入用」的 streams 列：
 *   1. 使用者有進行中的直播 → 直接掛在那間。
 *   2. 沒有 → 建一間私有、已結束的佔位列，只在資料庫裡存在。
 * 對照記在 chat_import_targets，之後不再重找。
 */
export async function resolveImportTarget(
  env: Env,
  platform: string,
  channel: string,
  userId: number,
): Promise<ImportTarget> {
  const existing = await env.DB.prepare(
    'SELECT stream_id, last_chat_id, last_cursor FROM chat_import_targets WHERE platform = ? AND channel_name = ?',
  )
    .bind(platform, channel)
    .first<ImportTarget>();
  if (existing) return existing;

  let streamId: number | null = null;
  const live = await env.DB.prepare(
    "SELECT id FROM streams WHERE user_id = ? AND status = 'live' ORDER BY id DESC LIMIT 1",
  )
    .bind(userId)
    .first<{ id: number }>();
  if (live) streamId = live.id;

  if (streamId == null) {
    const created = await env.DB.prepare(
      `INSERT INTO streams (user_id, title, status, is_private, started_at)
       VALUES (?, ?, 'ended', 1, datetime('now')) RETURNING id`,
    )
      .bind(userId, `[聊天匯入] ${platform}/${channel}`)
      .first<{ id: number }>();
    streamId = created?.id ?? null;
  }
  if (streamId == null) throw new Error('無法建立匯入用的 stream');

  // cron 與手動 /run 可能同時跑：只留第一筆。
  await env.DB.prepare(
    'INSERT OR IGNORE INTO chat_import_targets (platform, channel_name, user_id, stream_id) VALUES (?, ?, ?, ?)',
  )
    .bind(platform, channel, userId, streamId)
    .run();

  const row = await env.DB.prepare(
    'SELECT stream_id, last_chat_id, last_cursor FROM chat_import_targets WHERE platform = ? AND channel_name = ?',
  )
    .bind(platform, channel)
    .first<ImportTarget>();
  if (!row) throw new Error('chat_import_targets 寫入後讀不到');
  return row;
}

export async function saveImportCursor(
  env: Env,
  platform: string,
  channel: string,
  chatId: string | null,
  cursor: string | null,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE chat_import_targets
        SET last_chat_id = ?, last_cursor = ?, updated_at = datetime('now')
      WHERE platform = ? AND channel_name = ?`,
  )
    .bind(chatId, cursor, platform, channel)
    .run();
}

/** ISO 時間 → D1 既有的 "YYYY-MM-DD HH:MM:SS"（UTC）格式。 */
export function toSqliteTime(iso: string): string {
  const d = new Date(iso);
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  return safe.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * 批次寫入 chat_messages。
 * 同一則訊息（platform + source_message_id）靠唯一索引只會寫一次，
 * 所以回傳的是「真的新增」的列數，而不是嘗試數。
 */
export async function insertMessages(
  env: Env,
  streamId: number,
  userId: number,
  platform: string,
  channel: string,
  messages: ChatMessage[],
  max: number,
): Promise<number> {
  const list = messages.filter((m) => m.text && m.id).slice(0, max);
  if (list.length === 0) return 0;

  const stmt = env.DB.prepare(
    `INSERT OR IGNORE INTO chat_messages
       (stream_id, user_id, content, type, metadata, platform, channel_name,
        source_user_name, source_message_id, created_at)
     VALUES (?, ?, ?, 'text', ?, ?, ?, ?, ?, ?)`,
  );
  const statements = list.map((m) =>
    stmt.bind(
      streamId,
      userId,
      m.text.slice(0, 2000),
      JSON.stringify({
        platform,
        channel,
        user: m.user,
        message_id: m.id,
        // 聊天室疊加層要用的資訊：身分組、名字顏色、徽章、表情位置。
        // 存在既有 metadata 欄位，不必再開一張表。
        role: m.role ?? 'viewer',
        color: m.color ?? '',
        badges: (m.badges ?? []).slice(0, 6),
        emotes: (m.emotes ?? []).slice(0, 30),
      }),
      platform,
      channel,
      m.user,
      m.id,
      toSqliteTime(m.at),
    ),
  );

  let inserted = 0;
  // 一次 25 句，避免單一 batch 太大；D1 免費額度以「列」計，不是以 batch 計。
  for (let i = 0; i < statements.length; i += 25) {
    const results = await env.DB.batch(statements.slice(i, i + 25));
    for (const r of results) inserted += r.meta?.changes ?? 0;
  }
  return inserted;
}
