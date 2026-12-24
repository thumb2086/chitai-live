// YouTube 聊天：Data API v3 liveChat/messages。
//
// 需要的 OAuth scope：
//   · liveBroadcasts.list(mine=true) → youtube.readonly 以上
//   · liveChat/messages             → youtube.force-ssl（或 youtube）
// 現有連線只有 youtube.readonly，所以 liveChat 會 403；
// 這裡記錄原因後跳過，不讓 cron 失敗。

import type { Env } from './env';
import { log } from './log';
import { ensureYouTubeToken, forceRefresh, type PlatformConnection } from './tokens';
import { insertMessages, resolveImportTarget, saveImportCursor } from './store';
import type { ChatBadge, ChatMessage, ChatRole, ConnectionResult } from './types';

interface TokenState {
  token: string;
}

/** Google API 的錯誤訊息（不會含 token），截短避免日誌爆掉。 */
async function googleError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string; status?: string } };
    const message = data.error?.message || data.error?.status || '';
    return message ? `：${message.slice(0, 200)}` : '';
  } catch {
    return '';
  }
}

/** 401 時更新一次 token 再重試（token_expires_at 可能是空的）。 */
async function googleFetch(
  env: Env,
  conn: PlatformConnection,
  state: TokenState,
  url: string,
): Promise<Response> {
  const call = () =>
    fetch(url, { headers: { Authorization: `Bearer ${state.token}` } });

  let res = await call();
  if (res.status !== 401) return res;

  const refreshed = await forceRefresh(env, conn, 'youtube');
  if (!refreshed.accessToken) return res;
  state.token = refreshed.accessToken;
  res = await call();
  return res;
}

export async function importYouTube(
  env: Env,
  conn: PlatformConnection,
  opts: { maxMessages: number },
): Promise<ConnectionResult> {
  const channel = conn.channel_name || String(conn.channel_id || conn.id);
  const base = { platform: 'youtube' as const, channel };

  const token = await ensureYouTubeToken(env, conn);
  if (!token.accessToken) {
    return { ...base, status: 'skipped', collected: 0, inserted: 0, reason: token.reason };
  }
  const state: TokenState = { token: token.accessToken };

  // 1. 找這個頻道進行中的直播。沒有就跳過（不是錯誤）。
  const broadcastUrl =
    'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&mine=true';
  const broadcastRes = await googleFetch(env, conn, state, broadcastUrl);
  if (!broadcastRes.ok) {
    const detail = await googleError(broadcastRes);
    return {
      ...base,
      status: 'error',
      collected: 0,
      inserted: 0,
      reason: `liveBroadcasts 讀取失敗（HTTP ${broadcastRes.status}${detail}）`,
    };
  }
  const broadcastJson = (await broadcastRes.json()) as {
    items?: Array<{ snippet?: { liveChatId?: string } }>;
  };
  const chatId = broadcastJson.items?.[0]?.snippet?.liveChatId;
  if (!chatId) {
    return { ...base, status: 'skipped', collected: 0, inserted: 0, reason: '目前沒有進行中的直播' };
  }

  const target = await resolveImportTarget(env, 'youtube', channel, conn.user_id);

  // 2. 抓一頁聊天（最多 200 則）。續傳點存回 D1，否則每分鐘都拿到同一頁。
  const url = new URL('https://www.googleapis.com/youtube/v3/liveChat/messages');
  url.searchParams.set('liveChatId', chatId);
  url.searchParams.set('part', 'snippet,authorDetails');
  url.searchParams.set('maxResults', '200');
  if (target.last_chat_id === chatId && target.last_cursor) {
    url.searchParams.set('pageToken', target.last_cursor);
  }

  const res = await googleFetch(env, conn, state, url.toString());
  if (!res.ok) {
    const detail = await googleError(res);
    // 聊天已結束：清掉續傳點，下一輪重新找直播。
    if (res.status === 403 || res.status === 404) {
      await saveImportCursor(env, 'youtube', channel, null, null);
    }
    return {
      ...base,
      status: 'error',
      collected: 0,
      inserted: 0,
      reason: `liveChat/messages 失敗（HTTP ${res.status}${detail}）`,
    };
  }

  const data = (await res.json()) as {
    items?: Array<{
      id?: string;
      snippet?: { displayMessage?: string; publishedAt?: string };
      authorDetails?: {
        displayName?: string;
        isChatOwner?: boolean;
        isChatModerator?: boolean;
        isChatSponsor?: boolean;
        isChatVerified?: boolean;
      };
    }>;
    nextPageToken?: string;
    offlinedAt?: string;
  };

  const messages: ChatMessage[] = [];
  for (const item of data.items ?? []) {
    const text = item.snippet?.displayMessage;
    if (!item.id || !text) continue;
    // YouTube 沒有表情圖片（emoji 本來就在文字裡），但身分組在 authorDetails。
    const author = item.authorDetails;
    const badges: ChatBadge[] = [];
    if (author?.isChatOwner) badges.push({ id: 'owner', label: '主播' });
    if (author?.isChatModerator) badges.push({ id: 'moderator', label: '管理' });
    if (author?.isChatSponsor) badges.push({ id: 'member', label: '會員' });
    if (author?.isChatVerified) badges.push({ id: 'verified', label: '認證' });
    const role: ChatRole = author?.isChatOwner
      ? 'owner'
      : author?.isChatModerator
        ? 'moderator'
        : author?.isChatSponsor
          ? 'member'
          : 'viewer';
    messages.push({
      id: item.id,
      user: author?.displayName || '未知觀眾',
      text,
      at: item.snippet?.publishedAt || new Date().toISOString(),
      role,
      badges,
    });
  }

  const inserted = await insertMessages(env, target.stream_id, conn.user_id, 'youtube', channel, messages, opts.maxMessages);
  await saveImportCursor(env, 'youtube', channel, chatId, data.nextPageToken ?? null);
  log('youtube_page', { connection: conn.id, collected: messages.length, inserted });

  return {
    ...base,
    status: 'ok',
    collected: messages.length,
    inserted,
    reason: messages.length === 0 ? '沒有新訊息' : undefined,
  };
}
