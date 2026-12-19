// 平台連線與 OAuth token 更新。
// 原則：任何路徑都不把 token 寫進 log、回應或例外訊息。

import type { Env } from './env';
import { log } from './log';

export interface PlatformConnection {
  id: number;
  user_id: number;
  platform: 'twitch' | 'youtube';
  channel_id: string | null;
  channel_name: string | null;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: string | null;
}

export interface TokenResult {
  accessToken: string | null;
  reason?: string;
}

// 提前 5 分鐘視為過期，避免拿到「剛好這一秒到期」的 token。
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

export function tokenExpired(iso: string | null): boolean {
  if (!iso) return false; // 不知道到期時間就先試，401 再更新
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return t - EXPIRY_SKEW_MS <= Date.now();
}

export async function loadConnections(env: Env): Promise<PlatformConnection[]> {
  // 不先過濾 access_token：沒有 token 的連線也要出現在摘要裡（skipped + 原因），
  // 不然「已連線但沒授權」會完全看不到。
  const rows = await env.DB.prepare(
    `SELECT id, user_id, platform, channel_id, channel_name,
            access_token, refresh_token, token_expires_at
       FROM platform_connections
      WHERE connected = 1
        AND platform IN ('twitch', 'youtube')
      ORDER BY platform, id
      LIMIT 20`,
  ).all<PlatformConnection>();
  return rows.results ?? [];
}

async function saveToken(
  env: Env,
  connectionId: number,
  accessToken: string,
  refreshToken: string | null,
  expiresInSec: number | null,
): Promise<void> {
  const expiresAt =
    expiresInSec && expiresInSec > 0 ? new Date(Date.now() + expiresInSec * 1000).toISOString() : null;
  await env.DB.prepare(
    `UPDATE platform_connections
        SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
            token_expires_at = ?, updated_at = datetime('now')
      WHERE id = ?`,
  )
    .bind(accessToken, refreshToken, expiresAt, connectionId)
    .run();
}

async function refreshToken(
  env: Env,
  conn: PlatformConnection,
  provider: 'twitch' | 'youtube',
): Promise<TokenResult> {
  if (!conn.refresh_token) return { accessToken: null, reason: '沒有 refresh token，需要重新授權' };

  let clientId: string | undefined;
  let clientSecret: string | undefined;
  let url: string;
  if (provider === 'twitch') {
    clientId = env.TWITCH_CLIENT_ID;
    clientSecret = env.TWITCH_CLIENT_SECRET;
    url = 'https://id.twitch.tv/oauth2/token';
  } else {
    clientId = env.YOUTUBE_CLIENT_ID;
    clientSecret = env.YOUTUBE_CLIENT_SECRET;
    url = 'https://oauth2.googleapis.com/token';
  }
  if (!clientId || !clientSecret) {
    return { accessToken: null, reason: `Worker 未設定 ${provider.toUpperCase()}_CLIENT_ID/SECRET，無法更新 token` };
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: conn.refresh_token,
      }).toString(),
    });
    if (!res.ok) {
      return { accessToken: null, reason: `${provider} token 更新失敗（HTTP ${res.status}）` };
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) return { accessToken: null, reason: `${provider} token 更新回應沒有 access_token` };
    await saveToken(env, conn.id, data.access_token, data.refresh_token ?? null, Number(data.expires_in) || null);
    log('token_refreshed', { platform: provider, connection: conn.id });
    return { accessToken: data.access_token };
  } catch (e) {
    return { accessToken: null, reason: `${provider} token 更新時網路錯誤` };
  }
}

export async function ensureTwitchToken(env: Env, conn: PlatformConnection): Promise<TokenResult> {
  if (!conn.access_token) return { accessToken: null, reason: '沒有 access token，需要重新授權' };
  if (!tokenExpired(conn.token_expires_at)) return { accessToken: conn.access_token };
  const refreshed = await refreshToken(env, conn, 'twitch');
  return refreshed.accessToken ? refreshed : { accessToken: null, reason: refreshed.reason };
}

export async function ensureYouTubeToken(env: Env, conn: PlatformConnection): Promise<TokenResult> {
  if (!conn.access_token) return { accessToken: null, reason: '沒有 access token，需要重新授權' };
  if (!tokenExpired(conn.token_expires_at)) return { accessToken: conn.access_token };
  const refreshed = await refreshToken(env, conn, 'youtube');
  return refreshed.accessToken ? refreshed : { accessToken: null, reason: refreshed.reason };
}

/** 401 時強制更新一次（token_expires_at 可能不準或為空）。 */
export async function forceRefresh(
  env: Env,
  conn: PlatformConnection,
  provider: 'twitch' | 'youtube',
): Promise<TokenResult> {
  return refreshToken(env, conn, provider);
}
