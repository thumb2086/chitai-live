// Twitch 聊天：IRC over WebSocket（cron 每次連線並收集一小段視窗）。
//
// 為什麼不是 Helix：Twitch 沒有公開的「讀聊天」REST 端點，
// IRC / EventSub 才是官方管道。這裡用 IRC，最少依賴。

import type { Env } from './env';
import { errorMessage, log } from './log';
import { ensureTwitchToken, type PlatformConnection } from './tokens';
import { insertMessages, resolveImportTarget } from './store';
import type { ChatBadge, ChatEmote, ChatMessage, ChatRole, ConnectionResult } from './types';

interface Tags {
  [key: string]: string;
}

/** Twitch 徽章 id → 顯示文字。沒列到的就顯示 id 本身（不要因此丟掉徽章）。 */
const TWITCH_BADGE_LABELS: Record<string, string> = {
  broadcaster: '主播',
  moderator: '管理',
  vip: 'VIP',
  subscriber: '訂閱',
  founder: '創始訂閱',
  premium: 'Prime',
  turbo: 'Turbo',
  partner: '夥伴',
  staff: '官方',
  bits: '小奇點',
  'bits-leader': '小奇點領袖',
  predictions: '預測',
  'glhf-pledge': '慈善',
};

export function twitchBadges(raw: string | undefined): ChatBadge[] {
  return String(raw || '')
    .split(',')
    .map((part) => part.split('/')[0])
    .filter(Boolean)
    .slice(0, 6)
    .map((id) => ({ id, label: TWITCH_BADGE_LABELS[id] ?? id }));
}

export function twitchRole(tags: Tags, badges: ChatBadge[]): ChatRole {
  const ids = new Set(badges.map((b) => b.id));
  // room-id === user-id 只在兩者都有值時才算主播；
  // 沒有 tags 時兩邊都是 undefined，直接比較會讓所有訊息變成 owner。
  if (ids.has('broadcaster') || (!!tags['room-id'] && tags['room-id'] === tags['user-id'])) return 'owner';
  if (ids.has('moderator') || tags.mod === '1') return 'moderator';
  if (ids.has('vip')) return 'vip';
  if (ids.has('subscriber') || ids.has('founder') || tags.subscriber === '1') return 'subscriber';
  return 'viewer';
}

/**
 * 解析 Twitch 的 emotes tag：`emoteId:start-end,start-end/otherId:...`
 * 索引是 UTF-16 code unit（與 JS 字串索引一致）。無效範圍直接跳過。
 */
export function twitchEmotes(raw: string | undefined, text: string): ChatEmote[] {
  const out: ChatEmote[] = [];
  for (const group of String(raw || '').split('/')) {
    const [id, ranges] = group.split(':');
    if (!id || !ranges) continue;
    for (const range of ranges.split(',')) {
      const [startRaw, endRaw] = range.split('-');
      const start = Number(startRaw);
      const end = Number(endRaw);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      if (start < 0 || end < start || end >= text.length) continue;
      out.push({ id, name: text.slice(start, end + 1), start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start).slice(0, 30);
}

/** 只需要 Workers 執行期提供的那幾個 WebSocket 方法。 */
interface WorkerWebSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, handler: (event: { data?: unknown }) => void): void;
}

/** 解析一行 IRC PRIVMSG（可能帶 @tags）。 */
export function parsePrivmsg(line: string): { channel: string; message: ChatMessage } | null {
  let rest = line;
  const tags: Tags = {};
  if (rest.startsWith('@')) {
    const space = rest.indexOf(' ');
    if (space < 0) return null;
    for (const pair of rest.slice(1, space).split(';')) {
      const eq = pair.indexOf('=');
      if (eq > 0) tags[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    rest = rest.slice(space + 1);
  }

  // :user!user@user.tmi.twitch.tv PRIVMSG #channel :message
  const marker = rest.indexOf(' PRIVMSG ');
  if (marker < 0) return null;
  const prefix = rest.slice(0, marker);
  const tail = rest.slice(marker + ' PRIVMSG '.length);
  const colon = tail.indexOf(' :');
  if (colon < 0) return null;

  const channel = tail.slice(0, colon).replace(/^#/, '').trim();
  const text = tail.slice(colon + 2);
  if (!channel || !text) return null;

  const login = prefix.replace(/^:/, '').split('!')[0] || 'unknown';
  const ts = Number(tags['tmi-sent-ts']);
  const at = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : new Date().toISOString();
  const badges = twitchBadges(tags.badges);
  const color = /^#[0-9a-fA-F]{6}$/.test(tags.color || '') ? tags.color : undefined;

  return {
    channel,
    message: {
      // tags.id 是 Twitch 的訊息 UUID；沒有 tags 時用組合鍵，至少能避免同一秒重複。
      id: tags.id || `twitch:${channel}:${login}:${ts || Date.now()}:${shortHash(text)}`,
      user: tags['display-name'] || login,
      text,
      at,
      role: twitchRole(tags, badges),
      color,
      badges,
      emotes: twitchEmotes(tags.emotes, text),
    },
  };
}

function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/**
 * 連上 IRC、收集 windowMs 內的訊息後關閉。
 * 任何錯誤都只回傳 reason，不丟例外（單一頻道失敗不能拖垮整輪 cron）。
 */
async function collect(
  token: string,
  login: string,
  windowMs: number,
  maxMessages: number,
): Promise<{ messages: ChatMessage[]; error?: string }> {
  const messages: ChatMessage[] = [];
  let error: string | undefined;

  let ws: WorkerWebSocket | undefined;
  try {
    // Workers 的對外 WebSocket 寫法：fetch + Upgrade 標頭，回應帶 webSocket。
    const res = await fetch('https://irc-ws.chat.twitch.tv:443', {
      headers: { Upgrade: 'websocket' },
    });
    ws = (res as unknown as { webSocket?: WorkerWebSocket }).webSocket;
    if (!ws) return { messages, error: `Twitch IRC 連線失敗（HTTP ${res.status}）` };
  } catch (e) {
    return { messages, error: `Twitch IRC 連線失敗：${errorMessage(e)}` };
  }

  const socket = ws;
  socket.accept();

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* 已關閉 */
      }
      resolve();
    };
    const timer = setTimeout(finish, windowMs);

    socket.addEventListener('message', (event) => {
      const data = typeof event.data === 'string' ? event.data : '';
      for (const line of data.split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) {
          socket.send('PONG :tmi.twitch.tv');
          continue;
        }
        const lower = line.toLowerCase();
        if (
          lower.includes('login authentication failed') ||
          lower.includes('login unsuccessful') ||
          lower.includes('improperly formatted auth')
        ) {
          error = 'Twitch IRC 登入失敗：token 無效或缺少 chat:read 權限';
          finish();
          return;
        }
        const parsed = parsePrivmsg(line);
        if (!parsed) continue;
        messages.push(parsed.message);
        if (messages.length >= maxMessages) {
          finish();
          return;
        }
      }
    });
    socket.addEventListener('close', finish);
    socket.addEventListener('error', () => {
      if (!error) error = 'Twitch IRC 連線錯誤';
      finish();
    });

    // tags 才有訊息 id 與顯示名稱；commands 才有清楚的錯誤 NOTICE。
    socket.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
    socket.send(`PASS oauth:${token}`);
    socket.send(`NICK ${login}`);
    socket.send(`JOIN #${login}`);
  });

  return { messages, error };
}

/**
 * 用 Helix /users 取得真正的登入名稱。
 * channel_name 是顯示名稱（可能是中文），而 IRC 的 NICK / JOIN 只吃登入名稱，
 * 所以拿不到時寧可跳過，也不要拿中文名稱去 JOIN。
 */
async function resolveLogin(env: Env, conn: PlatformConnection, token: string): Promise<string | null> {
  const fallback = (conn.channel_name || '').trim().toLowerCase();
  const asciiFallback = /^[a-z0-9_]+$/.test(fallback) ? fallback : null;

  if (!env.TWITCH_CLIENT_ID) return asciiFallback;
  try {
    const res = await fetch('https://api.twitch.tv/helix/users', {
      headers: { 'Client-Id': env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      log('twitch_user_lookup_failed', { connection: conn.id, status: res.status });
      return asciiFallback;
    }
    const data = (await res.json()) as { data?: Array<{ login?: string }> };
    return data.data?.[0]?.login || asciiFallback;
  } catch (e) {
    log('twitch_user_lookup_error', { connection: conn.id, error: errorMessage(e) });
    return asciiFallback;
  }
}

export async function importTwitch(
  env: Env,
  conn: PlatformConnection,
  opts: { windowMs: number; maxMessages: number },
): Promise<ConnectionResult> {
  const channel = conn.channel_name || String(conn.channel_id || conn.id);
  const base = { platform: 'twitch' as const, channel };

  const token = await ensureTwitchToken(env, conn);
  if (!token.accessToken) {
    return { ...base, status: 'skipped', collected: 0, inserted: 0, reason: token.reason };
  }

  const login = await resolveLogin(env, conn, token.accessToken);
  if (!login) {
    return { ...base, status: 'skipped', collected: 0, inserted: 0, reason: '缺少頻道登入名稱（channel_name 不是可用的 login）' };
  }
  // 登入名稱是公開頻道名，不是秘密；記錄下來才分得清「JOIN 錯頻道」與「沒人講話」。
  log('twitch_join', { connection: conn.id, channel, login });

  const collected = await collect(token.accessToken, login, opts.windowMs, opts.maxMessages);

  let inserted = 0;
  if (collected.messages.length > 0) {
    const target = await resolveImportTarget(env, 'twitch', channel, conn.user_id);
    inserted = await insertMessages(env, target.stream_id, conn.user_id, 'twitch', channel, collected.messages, opts.maxMessages);
  }

  if (collected.error) {
    return { ...base, status: 'error', collected: collected.messages.length, inserted, reason: collected.error };
  }
  return {
    ...base,
    status: 'ok',
    collected: collected.messages.length,
    inserted,
    reason: collected.messages.length === 0 ? '這段時間沒有聊天訊息' : undefined,
  };
}
