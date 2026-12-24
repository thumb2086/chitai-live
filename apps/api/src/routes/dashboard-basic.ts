// dashboard-basic.ts — dashboard 的「基本功能」後端（D1）
//
// 這些路由原本是 index.ts 尾端的 stub（讀取回空資料、寫入回 501），
// 所以 UI 看起來有頁面，但「已連線」「已儲存」全是假的。
//
// 這裡實作的基本功能：
//   · /connections  平台連線（OAuth 寫回、中斷、重新抓頻道資訊）
//   · /chat         聊天室設定；/chat/messages 真實讀寫（含指令觸發）
//   · /donations    斗內目標 CRUD、模擬斗內、統計
//   · /commands     直播指令 CRUD
//   · /giveaways    抽獎 CRUD、報名、伺服器端抽獎
//   · /obs          OBS 疊加層 token（ensure / reissue / toggle）
//   · /overlay-data/<key>?token=  OBS 疊加層真正要讀的資料
//
// 原本 src/lib/*-http.ts 的語意有沿用（所有權一律帶 user_id、
// 抽獎隨機只在伺服器端、donationTotal 不因模擬斗內而增加），
// 但那批檔案是 Neon/Postgres 版且依賴已刪除的 db-http.ts，
// 所以是在這裡用 D1 重接，而不是直接 import。
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { slowModeDecision } from '../slow-mode';

// ========== 型別 ==========
interface BasicEnv {
  DB: D1Database;
  KV: KVNamespace;
  JWT_SECRET: string;
  ENVIRONMENT: string;
  CHAT_WORKER_KEY?: string;
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

interface BasicUser {
  id: number;
  email: string;
  name: string;
  role: string;
}

type D1 = D1Database;

// ========== 疊加層目錄 ==========
// 與 src/lib/overlays.ts 保持一致（Worker 是獨立套件，不能 import 前端）。
const OVERLAY_DEFS: Record<string, { name: string; path: string }> = {
  chat: { name: '聊天室', path: 'chat' },
  captions: { name: '即時字幕', path: 'subtitles' },
  'donation-goal': { name: '斗內進度條', path: 'donations' },
  'donation-alert': { name: '斗內通知', path: 'alerts' },
  'channel-stats': { name: '頻道數據', path: 'stats' },
  'live-viewers': { name: '同時觀看人數', path: 'live-viewers' },
  scoreboard: { name: '即時比分板', path: 'scoreboard' },
  'follower-alert': { name: '追隨與訂閱提醒', path: 'follower-alert' },
  'donation-ticker': { name: '斗內跑馬燈', path: 'donation-ticker' },
  'donation-cards': { name: '斗內卡牌', path: 'donation-cards' },
  'donation-video': { name: '斗內影片', path: 'donation-video' },
};

const WEB_ORIGIN = 'https://www.zixilive.dpdns.org';

// ========== 小工具 ==========
const me = (c: any): BasicUser => c.get('user') as BasicUser;

const ok = (c: any, data: any) => c.json({ success: true, data });

function newToken(): string {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
}

function int(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, max = 1000): string {
  return String(v ?? '').slice(0, max);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return (v && typeof v === 'object' ? v : fallback) as T;
  } catch {
    return fallback;
  }
}

async function readBody(c: any): Promise<any> {
  return await c.req.json().catch(() => ({}));
}

// ========== 使用者設定 ==========
interface UserSettings {
  donation_min_amount: number;
  donation_sound: string;
  chat_settings: string;
}

async function getUserSettings(db: D1, userId: number): Promise<UserSettings> {
  const row = await db
    .prepare('SELECT donation_min_amount, donation_sound, chat_settings FROM user_settings WHERE user_id = ?')
    .bind(userId)
    .first<UserSettings>();
  return row ?? { donation_min_amount: 0, donation_sound: '', chat_settings: '{}' };
}

async function saveUserSettings(db: D1, userId: number, patch: Partial<UserSettings>): Promise<void> {
  const cur = await getUserSettings(db, userId);
  const next: UserSettings = {
    donation_min_amount: patch.donation_min_amount ?? cur.donation_min_amount,
    donation_sound: patch.donation_sound ?? cur.donation_sound,
    chat_settings: patch.chat_settings ?? cur.chat_settings,
  };
  await db
    .prepare(
      `INSERT INTO user_settings (user_id, donation_min_amount, donation_sound, chat_settings, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         donation_min_amount = excluded.donation_min_amount,
         donation_sound       = excluded.donation_sound,
         chat_settings        = excluded.chat_settings,
         updated_at           = datetime('now')`,
    )
    .bind(userId, next.donation_min_amount, next.donation_sound, next.chat_settings)
    .run();
}

const DEFAULT_CHAT_SETTINGS = {
  enabled: true,
  theme: 'dark',
  maxMessages: '最近 50 則',
  fontSize: '中',
  // T-27：聊天室疊加層
  // slowModeSeconds 由後端真的限流（POST /chat/messages 與站內直播聊天），
  // 不是只顯示提示；0 = 關閉。
  slowModeSeconds: 0,
  showBadges: true,
  showEmotes: true,
  showRoleColors: true,
};

/** 慢速模式上限（秒）：避免設定成一個永遠不能講話的值。 */
const MAX_SLOW_MODE_SECONDS = 300;

/**
 * 讀取某個使用者的慢速模式秒數。
 * 給 chat_log 與站內直播聊天（index.ts）共用，兩邊規則才不會不一致。
 */
export async function slowModeSeconds(db: D1, userId: number): Promise<number> {
  const row = await db
    .prepare('SELECT chat_settings FROM user_settings WHERE user_id = ?')
    .bind(userId)
    .first<{ chat_settings: string }>();
  const saved = parseJson<any>(row?.chat_settings, {});
  return Math.min(MAX_SLOW_MODE_SECONDS, Math.max(0, int(saved.slowModeSeconds)));
}

// ========== 平台連線 ==========
async function listConnections(db: D1, userId: number): Promise<any> {
  const rows = await db
    .prepare(
      `SELECT platform, channel_id, channel_name, channel_avatar, connected, followers, live_viewers
         FROM platform_connections WHERE user_id = ? ORDER BY platform`,
    )
    .bind(userId)
    .all<any>();

  const data: any = {
    twitch: { connected: false, channelName: null, channelAvatar: null },
    youtube: { connected: false, channelName: null, channelAvatar: null },
    channels: [],
    total: 0,
  };
  for (const r of rows.results ?? []) {
    data[r.platform] = {
      connected: !!r.connected,
      channelName: r.channel_name ?? null,
      channelAvatar: r.channel_avatar ?? null,
      channelId: r.channel_id ?? null,
      followers: r.followers ?? null,
    };
    if (r.connected) {
      data.channels.push({ platform: r.platform, channelName: r.channel_name, channelAvatar: r.channel_avatar });
    }
  }
  data.total = data.channels.length;
  return data;
}

async function refreshPlatform(env: BasicEnv, userId: number, platform: string): Promise<void> {
  const row = await env.DB
    .prepare('SELECT * FROM platform_connections WHERE user_id = ? AND platform = ?')
    .bind(userId, platform)
    .first<any>();
  if (!row?.access_token) {
    throw new HTTPException(400, { message: '尚未取得授權。請先按「連線」完成平台授權。' });
  }

  let accessToken: string = row.access_token;
  let refreshToken: string | null = row.refresh_token ?? null;
  let expiresAt: string | null = row.token_expires_at ?? null;
  const expired = !expiresAt || new Date(expiresAt).getTime() < Date.now() + 60_000;

  if (expired && refreshToken) {
    const isTwitch = platform === 'twitch';
    const clientId = isTwitch ? env.TWITCH_CLIENT_ID : env.YOUTUBE_CLIENT_ID || env.GOOGLE_CLIENT_ID;
    const clientSecret = isTwitch ? env.TWITCH_CLIENT_SECRET : env.YOUTUBE_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new HTTPException(400, { message: '伺服器缺少 OAuth 憑證，無法自動更新授權。' });
    }
    const tokenRes = isTwitch
      ? await fetch('https://id.twitch.tv/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
          }).toString(),
        })
      : await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
          }).toString(),
        });
    const tj = (await tokenRes.json().catch(() => ({}))) as any;
    if (!tokenRes.ok || !tj.access_token) {
      throw new HTTPException(400, { message: `授權更新失敗（${tokenRes.status}），請重新連線。` });
    }
    accessToken = tj.access_token;
    refreshToken = tj.refresh_token || refreshToken;
    expiresAt = tj.expires_in ? new Date(Date.now() + Number(tj.expires_in) * 1000).toISOString() : expiresAt;
  }

  let channelId: string | null = row.channel_id ?? null;
  let channelName: string | null = row.channel_name ?? null;
  let channelAvatar: string | null = row.channel_avatar ?? null;
  let followers: number | null = row.followers ?? null;

  if (platform === 'twitch') {
    if (!env.TWITCH_CLIENT_ID) throw new HTTPException(400, { message: '伺服器缺少 TWITCH_CLIENT_ID。' });
    const res = await fetch('https://api.twitch.tv/helix/users', {
      headers: { 'Client-Id': env.TWITCH_CLIENT_ID, Authorization: `Bearer ${accessToken}` },
    });
    const j = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new HTTPException(400, { message: `Twitch 頻道資訊讀取失敗（${res.status}）。` });
    const u = j?.data?.[0];
    if (u) {
      channelId = u.id ?? channelId;
      channelName = u.display_name ?? u.login ?? channelName;
      channelAvatar = u.profile_image_url ?? channelAvatar;
    }
  } else {
    const res = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const j = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new HTTPException(400, { message: `YouTube 頻道資訊讀取失敗（${res.status}）。` });
    const ch = j?.items?.[0];
    if (ch) {
      channelId = ch.id ?? channelId;
      channelName = ch.snippet?.title ?? channelName;
      channelAvatar = ch.snippet?.thumbnails?.default?.url ?? channelAvatar;
      const subs = int(ch.statistics?.subscriberCount, -1);
      followers = subs >= 0 ? subs : followers;
    }
  }

  await env.DB
    .prepare(
      `UPDATE platform_connections
          SET channel_id = ?, channel_name = ?, channel_avatar = ?, followers = ?,
              access_token = ?, refresh_token = COALESCE(?, refresh_token),
              token_expires_at = ?, connected = 1, updated_at = datetime('now')
        WHERE user_id = ? AND platform = ?`,
    )
    .bind(channelId, channelName, channelAvatar, followers, accessToken, refreshToken, expiresAt, userId, platform)
    .run();
}

// ========== 聊天室 ==========
interface ChatLogRow {
  id: string;
  platform: string;
  user_name: string;
  message: string;
  avatar_url: string;
  is_owner: number;
  created_at: string;
  // T-27：身分組／徽章／表情／名字顏色（010_chat_features.sql 加的欄位）
  role?: string;
  badges?: string;
  emotes?: string;
  color?: string;
}

const CHAT_ROLES = ['owner', 'moderator', 'vip', 'subscriber', 'member', 'viewer'];

/** 陣列欄位可能是 JSON 字串（D1）或已經是陣列（既有列／前端傳入）。 */
function chatList(raw: unknown): any[] {
  const v = typeof raw === 'string' ? parseJson<any>(raw, []) : raw;
  return Array.isArray(v) ? v : [];
}

function normalizeBadges(raw: unknown): { id: string; label: string }[] {
  return chatList(raw)
    .map((b: any) => ({
      id: str(b?.id, 30),
      label: str(b?.label, 20) || str(b?.id, 30),
    }))
    .filter((b) => b.id)
    .slice(0, 6);
}

function normalizeEmotes(raw: unknown): { id: string; name: string; start: number; end: number }[] {
  return chatList(raw)
    .map((e: any) => ({
      id: str(e?.id, 40),
      name: str(e?.name, 60),
      start: int(e?.start, -1),
      end: int(e?.end, -1),
    }))
    .filter((e) => e.id && e.start >= 0 && e.end >= e.start)
    .sort((a, b) => a.start - b.start)
    .slice(0, 30);
}

function rowToChat(r: ChatLogRow) {
  return {
    id: r.id,
    platform: r.platform,
    userName: r.user_name,
    message: r.message,
    avatarUrl: r.avatar_url,
    isOwner: !!r.is_owner,
    role: CHAT_ROLES.includes(String(r.role)) ? String(r.role) : r.is_owner ? 'owner' : 'viewer',
    badges: normalizeBadges(r.badges),
    emotes: normalizeEmotes(r.emotes),
    color: /^#[0-9a-fA-F]{6}$/.test(String(r.color || '')) ? String(r.color) : '',
    createdAt: r.created_at,
  };
}

async function insertChat(
  db: D1,
  userId: number,
  data: {
    platform: string;
    userName: string;
    message: string;
    avatarUrl?: string;
    isOwner?: boolean;
    role?: string;
    badges?: unknown;
    emotes?: unknown;
    color?: string;
  },
): Promise<ChatLogRow | null> {
  const id = crypto.randomUUID();
  const role = data.isOwner
    ? 'owner'
    : CHAT_ROLES.includes(String(data.role))
      ? String(data.role)
      : 'viewer';
  await db
    .prepare(
      `INSERT INTO chat_log (id, user_id, platform, user_name, message, avatar_url, is_owner, role, badges, emotes, color)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      userId,
      data.platform,
      data.userName,
      data.message,
      data.avatarUrl ?? '',
      data.isOwner ? 1 : 0,
      role,
      JSON.stringify(normalizeBadges(data.badges)),
      JSON.stringify(normalizeEmotes(data.emotes)),
      /^#[0-9a-fA-F]{6}$/.test(String(data.color || '')) ? String(data.color) : '',
    )
    .run();
  return await db.prepare('SELECT * FROM chat_log WHERE id = ?').bind(id).first<ChatLogRow>();
}

// 指令冷卻：每個 isolate 一份。Workers 可能在多個 isolate 上跑，
// 所以這是「盡力而為」而不是全域保證；要全域就得每次觸發都寫 KV，
// 而 KV 每日只有 1K 次寫入，聊天量一大就會把額度吃光。
const COMMAND_COOLDOWN_MS = 10_000;
const commandCooldown = new Map<string, number>();

async function fireCommand(
  db: D1,
  userId: number,
  ownerName: string,
  message: string,
): Promise<{ command: string | null; reply: string | null }> {
  const text = String(message ?? '').trim();
  const token = text.split(/\s+/)[0] || '';
  if (!token.startsWith('!')) return { command: null, reply: null };

  // 前綴重疊時取最長 trigger（!firsttwo 勝過 !first），同長度才看 sort_order。
  const row = await db
    .prepare(
      `SELECT id, trigger, response FROM live_commands
        WHERE user_id = ? AND enabled = 1
          AND (trigger = ? OR substr(?, 1, length(trigger) + 1) = trigger || ' ')
        ORDER BY length(trigger) DESC, sort_order ASC
        LIMIT 1`,
    )
    .bind(userId, token, text)
    .first<{ id: string; trigger: string; response: string }>();
  if (!row) return { command: null, reply: null };

  const last = commandCooldown.get(row.id) ?? 0;
  if (Date.now() - last < COMMAND_COOLDOWN_MS) return { command: null, reply: null };
  commandCooldown.set(row.id, Date.now());

  await insertChat(db, userId, {
    platform: 'system',
    userName: ownerName,
    message: row.response,
    isOwner: true,
  });
  return { command: row.trigger, reply: row.response };
}

// ========== 斗內 ==========
async function listGoals(db: D1, userId: number): Promise<any[]> {
  const rows = await db
    .prepare(
      `SELECT id, title, emoji, current, goal, sort_order, video_url
         FROM donation_goals WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC`,
    )
    .bind(userId)
    .all<any>();
  return (rows.results ?? []).map((r) => ({
    id: r.id,
    title: r.title,
    emoji: r.emoji,
    current: int(r.current),
    goal: int(r.goal),
    sortOrder: int(r.sort_order),
    videoUrl: r.video_url ?? '',
  }));
}

async function donationState(db: D1, userId: number): Promise<any> {
  const goals = await listGoals(db, userId);
  const totals = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(DISTINCT donor_name) AS donors
         FROM donation_records
        WHERE user_id = ? AND status = 'confirmed' AND COALESCE(tx_hash, '') <> 'TEST'`,
    )
    .bind(userId)
    .first<{ total: number; donors: number }>();
  const settings = await getUserSettings(db, userId);
  return {
    goals,
    items: goals,
    totalReceived: int(totals?.total),
    donorCount: int(totals?.donors),
    minAmount: int(settings.donation_min_amount),
    soundEffect: settings.donation_sound || '',
  };
}

// ========== 抽獎 ==========
async function listGiveaways(db: D1, userId: number): Promise<any[]> {
  const gs = await db
    .prepare(
      `SELECT id, title, keyword, enabled, winner, created_at
         FROM giveaways WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<any>();
  const list = gs.results ?? [];
  if (!list.length) return [];

  const placeholders = list.map(() => '?').join(',');
  const es = await db
    .prepare(
      `SELECT id, giveaway_id, name, created_at FROM giveaway_entrants
        WHERE giveaway_id IN (${placeholders}) ORDER BY created_at ASC`,
    )
    .bind(...list.map((g) => g.id))
    .all<any>();

  const byGiveaway = new Map<string, any[]>();
  for (const e of es.results ?? []) {
    const arr = byGiveaway.get(e.giveaway_id) ?? [];
    arr.push({ id: e.id, name: e.name, createdAt: e.created_at });
    byGiveaway.set(e.giveaway_id, arr);
  }

  return list.map((g) => ({
    id: g.id,
    title: g.title,
    keyword: g.keyword,
    enabled: !!g.enabled,
    winner: g.winner ?? '',
    createdAt: g.created_at,
    // 沿用原本的 200 人上限（避免爆量抽獎把回應撐爆）。
    entrants: (byGiveaway.get(g.id) ?? []).slice(0, 200),
  }));
}

/** crypto 的隨機整數（0 <= n < max），抽獎用。 */
function randomIndex(max: number): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] % max;
}

// ========== OBS 疊加層 ==========
interface ObsSourceRow {
  id: string;
  user_id: number;
  source_key: string;
  name: string;
  token: string;
  enabled: number;
}

function rowToSource(r: ObsSourceRow) {
  const def = OVERLAY_DEFS[r.source_key] ?? { name: r.name, path: r.source_key };
  return {
    id: r.id,
    key: r.source_key,
    sourceKey: r.source_key,
    name: r.name,
    token: r.token,
    enabled: !!r.enabled,
    hasRoute: !!OVERLAY_DEFS[r.source_key],
    url: `${WEB_ORIGIN}/overlay/${def.path}/${r.token}`,
  };
}

async function ensureSource(db: D1, userId: number, key: string): Promise<ObsSourceRow> {
  const def = OVERLAY_DEFS[key];
  if (!def) throw new HTTPException(400, { message: `未知的疊加層類型：${key}` });
  await db
    .prepare(
      `INSERT INTO obs_sources (id, user_id, source_key, name, token, enabled)
       VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT(user_id, source_key) DO NOTHING`,
    )
    .bind(crypto.randomUUID(), userId, key, def.name, newToken())
    .run();
  const row = await db
    .prepare('SELECT * FROM obs_sources WHERE user_id = ? AND source_key = ?')
    .bind(userId, key)
    .first<ObsSourceRow>();
  return row!;
}

async function listSources(db: D1, userId: number): Promise<any[]> {
  const rows = await db
    .prepare('SELECT * FROM obs_sources WHERE user_id = ? ORDER BY source_key')
    .bind(userId)
    .all<ObsSourceRow>();
  return (rows.results ?? []).map(rowToSource);
}

// ========== 字幕片段 ==========
// 每個 final 片段一列。只保留每位使用者最近 500 段，避免長期直播把表養大。
const CAPTION_KEEP = 500;
/** 疊加層一次讀取的最大段數。 */
const CAPTION_OVERLAY_LIMIT = 30;

async function sourceByToken(db: D1, token: string): Promise<ObsSourceRow | null> {
  return db
    .prepare('SELECT * FROM obs_sources WHERE token = ? LIMIT 1')
    .bind(token)
    .first<ObsSourceRow>();
}

/** OBS 字幕疊加層要讀的內容：最近 30 段 final 字幕（新的在前）。 */
async function captionOverlayData(db: D1, userId: number): Promise<any> {
  const rows = await db
    .prepare(
      `SELECT id, text, is_final, started_at, created_at FROM caption_segments
        WHERE user_id = ? AND is_final = 1
        ORDER BY rowid DESC LIMIT ?`,
    )
    .bind(userId, CAPTION_OVERLAY_LIMIT)
    .all<any>();
  const segments = (rows.results ?? []).map((r) => ({
    id: r.id,
    text: r.text,
    isFinal: !!r.is_final,
    status: 'final',
    startedAt: r.started_at,
    createdAt: r.created_at,
  }));
  return { enabled: true, segments, items: segments };
}

/** 以 token 授權的公開讀取（OBS 瀏覽器沒有登入狀態）。 */
async function readCaptionOverlay(c: any): Promise<any> {
  const token = c.req.query('token');
  if (!token) throw new HTTPException(401, { message: '缺少 token。' });
  const db: D1 = c.env.DB;
  const src = await sourceByToken(db, token);
  if (!src) throw new HTTPException(401, { message: 'token 無效。' });
  if (src.source_key !== 'captions') {
    throw new HTTPException(404, { message: '此 token 不屬於字幕疊加層。' });
  }
  c.header('Cache-Control', 'no-store');
  if (!src.enabled) return { enabled: false };
  return captionOverlayData(db, src.user_id);
}

// ========== 註冊路由 ==========
export function registerBasicRoutes(app: any, authMiddleware: any): void {
  const dash = new Hono<{ Bindings: BasicEnv; Variables: { user: BasicUser } }>();
  dash.use('*', authMiddleware);
  dash.onError((err: Error, c: any) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error('dashboard route error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  });

  // ---------- 平台連線 ----------
  dash.get('/connections', async (c) => {
    return ok(c, await listConnections(c.env.DB, me(c).id));
  });

  dash.post('/connections', async (c) => {
    const user = me(c);
    const body = await readBody(c);
    const platform = str(body.platform, 20).toLowerCase();
    if (platform !== 'twitch' && platform !== 'youtube') {
      throw new HTTPException(400, { message: '只支援 twitch / youtube。' });
    }
    const meta = str(body._meta, 30);

    if (meta === 'toggle') {
      if (body.connected) {
        const row = await c.env.DB
          .prepare('SELECT access_token FROM platform_connections WHERE user_id = ? AND platform = ?')
          .bind(user.id, platform)
          .first<any>();
        if (!row?.access_token) {
          throw new HTTPException(400, { message: '尚未授權。請先按「連線」完成平台授權。' });
        }
        await c.env.DB
          .prepare(`UPDATE platform_connections SET connected = 1, updated_at = datetime('now') WHERE user_id = ? AND platform = ?`)
          .bind(user.id, platform)
          .run();
      } else {
        // 中斷連線同時清掉 token：留著等於「已中斷」卻還能被拿去呼叫平台。
        await c.env.DB
          .prepare(
            `UPDATE platform_connections
                SET connected = 0, access_token = NULL, refresh_token = NULL,
                    token_expires_at = NULL, updated_at = datetime('now')
              WHERE user_id = ? AND platform = ?`,
          )
          .bind(user.id, platform)
          .run();
      }
    } else if (meta === 'refresh') {
      await refreshPlatform(c.env as BasicEnv, user.id, platform);
    } else {
      throw new HTTPException(400, { message: `未知的操作：${meta || '(空)'}` });
    }

    return ok(c, await listConnections(c.env.DB, user.id));
  });

  // ---------- 聊天室設定 ----------
  dash.get('/chat', async (c) => {
    const s = await getUserSettings(c.env.DB, me(c).id);
    return ok(c, { ...DEFAULT_CHAT_SETTINGS, ...parseJson(s.chat_settings, {}) });
  });

  dash.put('/chat', async (c) => {
    const body = await readBody(c);
    const oneOf = (v: unknown, list: string[], fb: string) => {
      const s = str(v, 30);
      return list.includes(s) ? s : fb;
    };
    // 已知欄位一律收斂成合法值；未知欄位保留（給還沒實作的 UI 選項）。
    const next = {
      ...(body ?? {}),
      enabled: body?.enabled !== false,
      theme: oneOf(body?.theme, ['dark', 'light', 'transparent'], 'dark'),
      maxMessages: str(body?.maxMessages, 30) || DEFAULT_CHAT_SETTINGS.maxMessages,
      fontSize: oneOf(body?.fontSize, ['小', '中', '大'], '中'),
      // 慢速模式的唯一來源：POST /chat/messages 與站內直播聊天都讀這個值。
      slowModeSeconds: Math.min(MAX_SLOW_MODE_SECONDS, Math.max(0, int(body?.slowModeSeconds))),
      showBadges: body?.showBadges !== false,
      showEmotes: body?.showEmotes !== false,
      showRoleColors: body?.showRoleColors !== false,
    };
    await saveUserSettings(c.env.DB, me(c).id, { chat_settings: JSON.stringify(next) });
    return ok(c, next);
  });

  // ---------- 聊天訊息（真實讀寫）----------
  dash.get('/chat/messages', async (c) => {
    const user = me(c);
    const take = Math.min(Math.max(int(c.req.query('take'), 100), 1), 200);
    const since = c.req.query('since');
    const rows = since
      ? await c.env.DB
          .prepare(
            `SELECT * FROM chat_log WHERE user_id = ? AND created_at > ?
              ORDER BY created_at ASC LIMIT ?`,
          )
          .bind(user.id, since, take)
          .all<ChatLogRow>()
      : await c.env.DB
          .prepare(`SELECT * FROM chat_log WHERE user_id = ? ORDER BY created_at ASC LIMIT ?`)
          .bind(user.id, take)
          .all<ChatLogRow>();
    return ok(c, { messages: (rows.results ?? []).map(rowToChat) });
  });

  dash.post('/chat/messages', async (c) => {
    const body = await readBody(c);
    const message = str(body.message, 1000).trim();
    if (!message) throw new HTTPException(400, { message: '訊息不可為空。' });

    // 兩種呼叫者：
    //   1. 已登入的 dashboard（Bearer）
    //   2. 聊天轉發器（apiKey + channelName），對應原本的 twitch-worker
    //      apiKey 必須等於 Worker 的 CHAT_WORKER_KEY，且頻道必須有平台連線。
    let userId: number;
    let ownerName: string;
    const authHeader = c.req.header('Authorization');
    const bearer = authHeader?.startsWith('Bearer ') ?? false;
    if (bearer) {
      const user = me(c);
      userId = user.id;
      ownerName = user.name;
    } else {
      const configured = (c.env as BasicEnv).CHAT_WORKER_KEY;
      const given = str(body.apiKey, 200);
      const channelName = str(body.channelName, 200);
      if (!configured || !given || given !== configured || !channelName) {
        throw new HTTPException(401, { message: '需要登入授權或有效的 apiKey/channelName。' });
      }
      const conn = await c.env.DB
        .prepare('SELECT user_id FROM platform_connections WHERE platform = ? AND channel_name = ? LIMIT 1')
        .bind(str(body.platform, 20) || 'twitch', channelName)
        .first<{ user_id: number }>();
      if (!conn) throw new HTTPException(404, { message: '找不到對應的平台連線。' });
      userId = conn.user_id;
      const u = await c.env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(userId).first<{ name: string }>();
      ownerName = u?.name ?? channelName;
    }

    const isOwner = !!body.isOwner;
    const platform = str(body.platform, 20) || 'dashboard';
    const userName = str(body.userName, 100) || '觀眾';

    // 慢速模式：後端真的擋，不是只顯示提示。
    // 只有明確標記 isOwner（主播／管理員轉發）不受限；其他人同平台同名稱共用一組額度。
    const slow = await slowModeSeconds(c.env.DB, userId);
    if (slow > 0 && !isOwner) {
      const last = await c.env.DB
        .prepare(
          `SELECT CAST(strftime('%s','now') AS INTEGER) - CAST(strftime('%s', created_at) AS INTEGER) AS age
             FROM chat_log WHERE user_id = ? AND platform = ? AND user_name = ?
            ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(userId, platform, userName)
        .first<{ age: number }>();
      const decision = slowModeDecision(slow, last?.age);
      if (decision.blocked) {
        c.header('Retry-After', String(decision.retryAfter));
        return c.json(
          { success: false, error: decision.message, retryAfter: decision.retryAfter },
          429,
        );
      }
    }

    const row = await insertChat(c.env.DB, userId, {
      platform,
      userName,
      message,
      avatarUrl: str(body.avatarUrl, 500),
      isOwner,
      role: str(body.role, 20),
      badges: body.badges,
      emotes: body.emotes,
      color: str(body.color, 7),
    });

    // 觀眾的訊息才觸發指令；指令回覆本身是 owner 訊息，不能再觸發（避免遞迴）。
    const fired = isOwner
      ? { command: null, reply: null }
      : await fireCommand(c.env.DB, userId, ownerName, message);

    return c.json({ success: true, command: fired.command, reply: fired.reply, data: { message: row ? rowToChat(row) : null } });
  });

  dash.delete('/chat/messages', async (c) => {
    const user = me(c);
    const r = await c.env.DB.prepare('DELETE FROM chat_log WHERE user_id = ?').bind(user.id).run();
    return ok(c, { deleted: r.meta?.changes ?? 0 });
  });

  // ---------- 斗內目標／通知 ----------
  dash.get('/donations', async (c) => {
    return ok(c, await donationState(c.env.DB, me(c).id));
  });

  dash.post('/donations', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const body = await readBody(c);
    const meta = str(body._meta, 30);

    if (meta === 'addGoal') {
      const title = str(body.title, 100).trim();
      const goal = int(body.goal);
      if (!title) throw new HTTPException(400, { message: '目標名稱不可為空。' });
      if (goal <= 0) throw new HTTPException(400, { message: '目標金額必須大於 0。' });
      const max = await db
        .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM donation_goals WHERE user_id = ?')
        .bind(user.id)
        .first<{ m: number }>();
      await db
        .prepare(
          `INSERT INTO donation_goals (id, user_id, title, emoji, current, goal, sort_order)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
        )
        .bind(crypto.randomUUID(), user.id, title, str(body.emoji, 16) || '🎯', goal, int(max?.m, -1) + 1)
        .run();
    } else if (meta === 'updateGoal') {
      const id = str(body.id, 64);
      if (!id) throw new HTTPException(400, { message: '缺少目標 id。' });
      const sets: string[] = [];
      const params: unknown[] = [];
      if (body.title !== undefined) {
        const title = str(body.title, 100).trim();
        if (!title) throw new HTTPException(400, { message: '目標名稱不可為空。' });
        sets.push('title = ?'); params.push(title);
      }
      if (body.goal !== undefined) {
        const goal = int(body.goal);
        if (goal <= 0) throw new HTTPException(400, { message: '目標金額必須大於 0。' });
        sets.push('goal = ?'); params.push(goal);
      }
      if (body.emoji !== undefined) { sets.push('emoji = ?'); params.push(str(body.emoji, 16)); }
      if (body.current !== undefined) { sets.push('current = ?'); params.push(Math.max(0, int(body.current))); }
      if (!sets.length) throw new HTTPException(400, { message: '沒有可更新的欄位。' });
      // 所有權：where 一律帶 user_id，不能只帶 id。
      await db
        .prepare(`UPDATE donation_goals SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
        .bind(...params, id, user.id)
        .run();
    } else if (meta === 'deleteGoal') {
      const id = str(body.id, 64);
      if (!id) throw new HTTPException(400, { message: '缺少目標 id。' });
      await db.prepare('DELETE FROM donation_goals WHERE id = ? AND user_id = ?').bind(id, user.id).run();
    } else if (meta === 'updateUser') {
      const patch: Partial<UserSettings> = {};
      if (body.minAmount !== undefined || body.donationMinAmount !== undefined) {
        patch.donation_min_amount = Math.max(0, int(body.minAmount ?? body.donationMinAmount));
      }
      if (body.donationSound !== undefined) patch.donation_sound = str(body.donationSound, 200);
      await saveUserSettings(db, user.id, patch);
    } else if (meta === 'simulate') {
      const amount = int(body.amount);
      if (amount <= 0) throw new HTTPException(400, { message: '模擬金額必須大於 0。' });
      // 與 2026-12 稽核後的語意一致：txHash = TEST 的紀錄可辨識，
      // 且不計入 donationTotal / donorCount（那兩個只算 confirmed 非 TEST）。
      await db
        .prepare(
          `INSERT INTO donation_records (id, user_id, donor_name, amount, token, message, tx_hash, status)
           VALUES (?, ?, '測試贊助者', ?, 'ZXC', '這是一筆測試紀錄，可在斗內紀錄中辨識', 'TEST', 'confirmed')`,
        )
        .bind(crypto.randomUUID(), user.id, amount)
        .run();
      const goal = await db
        .prepare('SELECT id FROM donation_goals WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1')
        .bind(user.id)
        .first<{ id: string }>();
      if (goal) {
        await db
          .prepare('UPDATE donation_goals SET current = MIN(goal, current + ?) WHERE id = ? AND user_id = ?')
          .bind(amount, goal.id, user.id)
          .run();
      }
    } else {
      throw new HTTPException(400, { message: `未知的操作：${meta || '(空)'}` });
    }

    return ok(c, await donationState(db, user.id));
  });

  // ---------- 斗內通知自訂編輯器 ----------
  // 使用 feature_settings 表，feature_key = 'donation_alert'
  // ⚠️ 這份預設值要與 src/lib/donation-alert.ts 的 DEFAULT_DONATION_ALERT_SETTINGS 一致
  //    （Worker 是獨立套件，不能 import 前端程式；overlay 端仍會再 normalize 一次）。
  //
  // minAmount 不在這裡：它存在 user_settings.donation_min_amount，
  // 斗內頁與通知編輯器編輯的是同一個值，讀取時才合併進來（避免兩份真值）。
  const DEFAULT_DONATION_ALERT_SETTINGS = {
    position: 'top-center',        // 'top-center' | 'bottom-center' | 'top-right' | 'top-left'
    duration: 6,                   // 秒
    animation: 'slide',            // 'slide' | 'fade' | 'pop' | 'bounce'
    backgroundColor: '#1a1a2e',    // 背景色
    textColor: '#ffffff',          // 文字色
    accentColor: '#fcc025',        // 強調色（金額）
    fontSize: 'medium',            // 'small' | 'medium' | 'large'
    fontFamily: 'system',          // 'system' | 'rounded' | 'mono'
    showAvatar: true,
    showAmount: true,
    showMessage: true,
    soundEnabled: true,
    soundUrl: '',                  // 自訂音效 URL
    borderRadius: 12,
    shadowEnabled: true,
    // T-26：金額顯示與訊息樣板
    amountType: 'fixed',           // 'fixed' | 'percentage' | 'custom'
    messageTemplate: '{message}',  // 可用 {donor} {amount} {token} {message} {pct}
    customAmountText: '{amount} {token}',
    testMessage: '這是一則測試通知',
  };

  /** 通知設定 + 唯一一份最低金額（user_settings）。 */
  async function donationAlertSettings(db: D1, userId: number): Promise<any> {
    const row = await db
      .prepare(`SELECT settings FROM feature_settings WHERE user_id = ? AND feature_key = 'donation_alert'`)
      .bind(userId)
      .first<{ settings: string }>();
    const userSettings = await getUserSettings(db, userId);
    return {
      ...DEFAULT_DONATION_ALERT_SETTINGS,
      ...parseJson<any>(row?.settings, {}),
      minAmount: Math.max(0, int(userSettings.donation_min_amount)),
    };
  }

  dash.get('/donations/alert-settings', async (c) => {
    const user = me(c);
    return ok(c, await donationAlertSettings(c.env.DB, user.id));
  });

  dash.post('/donations/alert-settings', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const body = await readBody(c);
    const oneOf = (v: unknown, list: string[], fb: string) => {
      const s = str(v, 30);
      return list.includes(s) ? s : fb;
    };
    const settings = {
      position: oneOf(body.position, ['top-center', 'bottom-center', 'top-right', 'top-left'], DEFAULT_DONATION_ALERT_SETTINGS.position),
      duration: Math.max(1, Math.min(30, int(body.duration) || DEFAULT_DONATION_ALERT_SETTINGS.duration)),
      animation: oneOf(body.animation, ['slide', 'fade', 'pop', 'bounce'], DEFAULT_DONATION_ALERT_SETTINGS.animation),
      backgroundColor: str(body.backgroundColor, 20) || DEFAULT_DONATION_ALERT_SETTINGS.backgroundColor,
      textColor: str(body.textColor, 20) || DEFAULT_DONATION_ALERT_SETTINGS.textColor,
      accentColor: str(body.accentColor, 20) || DEFAULT_DONATION_ALERT_SETTINGS.accentColor,
      fontSize: oneOf(body.fontSize, ['small', 'medium', 'large'], DEFAULT_DONATION_ALERT_SETTINGS.fontSize),
      fontFamily: oneOf(body.fontFamily, ['system', 'rounded', 'mono'], DEFAULT_DONATION_ALERT_SETTINGS.fontFamily),
      showAvatar: body.showAvatar !== false,
      showAmount: body.showAmount !== false,
      showMessage: body.showMessage !== false,
      soundEnabled: body.soundEnabled !== false,
      soundUrl: /^https?:\/\//i.test(str(body.soundUrl, 500)) ? str(body.soundUrl, 500) : '',
      borderRadius: Math.max(0, Math.min(50, int(body.borderRadius))),
      shadowEnabled: body.shadowEnabled !== false,
      amountType: oneOf(body.amountType, ['fixed', 'percentage', 'custom'], DEFAULT_DONATION_ALERT_SETTINGS.amountType),
      messageTemplate: str(body.messageTemplate, 300),
      customAmountText: str(body.customAmountText, 120) || DEFAULT_DONATION_ALERT_SETTINGS.customAmountText,
      testMessage: str(body.testMessage, 200) || DEFAULT_DONATION_ALERT_SETTINGS.testMessage,
    };
    await db
      .prepare(
        `INSERT INTO feature_settings (user_id, feature_key, settings, updated_at)
         VALUES (?, 'donation_alert', ?, datetime('now'))
         ON CONFLICT(user_id, feature_key) DO UPDATE SET
           settings = excluded.settings,
           updated_at = excluded.updated_at`
      )
      .bind(user.id, JSON.stringify(settings))
      .run();
    // 最低金額寫回 user_settings（斗內頁顯示的是同一個欄位）。
    if (body.minAmount !== undefined) {
      await saveUserSettings(db, user.id, { donation_min_amount: Math.max(0, int(body.minAmount)) });
    }
    return ok(c, await donationAlertSettings(db, user.id));
  });

  // 「測試通知」按鈕：只寫一個時間戳，OBS 疊加層輪詢時看到新的 timestamp 就彈一則測試通知。
  // 刻意不寫 donation_records —— 那會污染斗內紀錄與排行榜，先前的前端改打 /zixi-donations
  // 其實是回空資料的 stub，按了完全沒反應。
  dash.post('/donations/alert-test', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const at = Date.now();
    await db
      .prepare(
        `INSERT INTO feature_settings (user_id, feature_key, settings, updated_at)
         VALUES (?, 'donation_alert_test', ?, datetime('now'))
         ON CONFLICT(user_id, feature_key) DO UPDATE SET
           settings = excluded.settings,
           updated_at = excluded.updated_at`
      )
      .bind(user.id, JSON.stringify({ at }))
      .run();
    return ok(c, { at });
  });

  // ---------- 直播指令 ----------
  dash.get('/commands', async (c) => {
    const rows = await c.env.DB
      .prepare('SELECT * FROM live_commands WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC')
      .bind(me(c).id)
      .all<any>();
    return ok(c, { commands: rows.results ?? [] });
  });

  dash.post('/commands', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const body = await readBody(c);
    const meta = str(body._meta, 30);

    if (meta === 'add' || meta === 'update') {
      const trigger = str(body.trigger, 32).trim();
      const response = str(body.response, 500).trim();
      if (!/^![A-Za-z0-9_]{1,30}$/.test(trigger)) {
        throw new HTTPException(400, { message: '指令需為 ! 開頭，後接英數字或底線（例如 !help）。' });
      }
      if (!response) throw new HTTPException(400, { message: '回覆內容不可為空。' });
      if (meta === 'add') {
        const max = await db
          .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM live_commands WHERE user_id = ?')
          .bind(user.id)
          .first<{ m: number }>();
        await db
          .prepare(
            `INSERT INTO live_commands (id, user_id, trigger, response, enabled, sort_order)
             VALUES (?, ?, ?, ?, 1, ?)`,
          )
          .bind(crypto.randomUUID(), user.id, trigger, response, int(max?.m, -1) + 1)
          .run();
      } else {
        const id = str(body.id, 64);
        if (!id) throw new HTTPException(400, { message: '缺少指令 id。' });
        await db
          .prepare('UPDATE live_commands SET trigger = ?, response = ? WHERE id = ? AND user_id = ?')
          .bind(trigger, response, id, user.id)
          .run();
      }
    } else if (meta === 'toggle') {
      const id = str(body.id, 64);
      await db
        .prepare('UPDATE live_commands SET enabled = ? WHERE id = ? AND user_id = ?')
        .bind(body.enabled ? 1 : 0, id, user.id)
        .run();
    } else if (meta === 'delete') {
      const id = str(body.id, 64);
      await db.prepare('DELETE FROM live_commands WHERE id = ? AND user_id = ?').bind(id, user.id).run();
    } else {
      throw new HTTPException(400, { message: `未知的操作：${meta || '(空)'}` });
    }

    const rows = await db
      .prepare('SELECT * FROM live_commands WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC')
      .bind(user.id)
      .all<any>();
    return ok(c, { commands: rows.results ?? [] });
  });

  // ---------- 抽獎 ----------
  dash.get('/giveaways', async (c) => {
    return ok(c, { giveaways: await listGiveaways(c.env.DB, me(c).id) });
  });

  dash.post('/giveaways', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const body = await readBody(c);
    const meta = str(body._meta, 30);
    const id = str(body.id, 64);

    if (meta === 'add') {
      const title = str(body.title, 80).trim();
      if (!title) throw new HTTPException(400, { message: '抽獎名稱不可為空。' });
      await db
        .prepare('INSERT INTO giveaways (id, user_id, title, keyword) VALUES (?, ?, ?, ?)')
        .bind(crypto.randomUUID(), user.id, title, str(body.keyword, 40).trim())
        .run();
    } else if (meta === 'toggle') {
      await db
        .prepare('UPDATE giveaways SET enabled = ? WHERE id = ? AND user_id = ?')
        .bind(body.enabled ? 1 : 0, id, user.id)
        .run();
    } else if (meta === 'delete') {
      await db.prepare('DELETE FROM giveaway_entrants WHERE giveaway_id = ?').bind(id).run();
      await db.prepare('DELETE FROM giveaways WHERE id = ? AND user_id = ?').bind(id, user.id).run();
    } else if (meta === 'join') {
      const name = str(body.name, 40).trim();
      if (!name) throw new HTTPException(400, { message: '名稱不可為空。' });
      const g = await db
        .prepare('SELECT enabled FROM giveaways WHERE id = ? AND user_id = ?')
        .bind(id, user.id)
        .first<{ enabled: number }>();
      if (!g) throw new HTTPException(404, { message: '找不到抽獎。' });
      if (!g.enabled) throw new HTTPException(400, { message: '抽獎已停用。' });
      await db
        .prepare(
          `INSERT INTO giveaway_entrants (id, giveaway_id, name)
           VALUES (?, ?, ?) ON CONFLICT(giveaway_id, name) DO NOTHING`,
        )
        .bind(crypto.randomUUID(), id, name)
        .run();
    } else if (meta === 'draw') {
      // 所有權先檢查，再讀名單（不要先讀別人的資料）。
      const g = await db
        .prepare('SELECT id FROM giveaways WHERE id = ? AND user_id = ?')
        .bind(id, user.id)
        .first();
      if (!g) throw new HTTPException(404, { message: '找不到抽獎。' });
      const es = await db
        .prepare('SELECT name FROM giveaway_entrants WHERE giveaway_id = ? ORDER BY created_at ASC LIMIT 200')
        .bind(id)
        .all<{ name: string }>();
      const names = es.results ?? [];
      if (!names.length) throw new HTTPException(400, { message: '沒有參與者，無法抽獎。' });
      const winner = names[randomIndex(names.length)].name;
      await db.prepare('UPDATE giveaways SET winner = ? WHERE id = ? AND user_id = ?').bind(winner, id, user.id).run();
    } else if (meta === 'clear') {
      const g = await db
        .prepare('SELECT id FROM giveaways WHERE id = ? AND user_id = ?')
        .bind(id, user.id)
        .first();
      if (!g) throw new HTTPException(404, { message: '找不到抽獎。' });
      await db.prepare('DELETE FROM giveaway_entrants WHERE giveaway_id = ?').bind(id).run();
      await db.prepare(`UPDATE giveaways SET winner = '' WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
    } else {
      throw new HTTPException(400, { message: `未知的操作：${meta || '(空)'}` });
    }

    return ok(c, { giveaways: await listGiveaways(db, user.id) });
  });

  // ---------- 即時字幕 ----------
  // 舊版疊加層頁面打 GET /captions/segments?token=；新版改走
  // /overlay-data/subtitles，但 OBS 裡的網址可能還開著舊頁面，所以保留。
  const captionTokenHandler = async (c: any) =>
    c.json({ success: true, data: await readCaptionOverlay(c) });
  app.get('/api/v1/captions/segments', captionTokenHandler);
  app.get('/api/captions/segments', captionTokenHandler);

  // 字幕頁（登入後）把 final 片段寫進來。
  dash.post('/captions/segments', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const body = await readBody(c);
    const text = str(body.text, 2000).trim();
    if (!text) throw new HTTPException(400, { message: 'text 不可為空。' });
    // 舊版前端送 status:'final'；新版送 isFinal。
    const isFinal = body.isFinal === false || body.status === 'partial' ? 0 : 1;
    const startedAt = body.startedAt ? str(body.startedAt, 40) : null;
    const channel = str(body.channel, 100);
    const id = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO caption_segments (id, user_id, channel, text, is_final, started_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, user.id, channel, text, isFinal, startedAt)
      .run();
    // 只留最近 500 段：以 rowid 排序（同一秒內多段也穩定）。
    const pruned = await db
      .prepare(
        `DELETE FROM caption_segments
          WHERE user_id = ?
            AND rowid NOT IN (
              SELECT rowid FROM caption_segments WHERE user_id = ? ORDER BY rowid DESC LIMIT ?
            )`,
      )
      .bind(user.id, user.id, CAPTION_KEEP)
      .run();
    return ok(c, { id, isFinal: !!isFinal, startedAt, pruned: pruned.meta?.changes ?? 0 });
  });

  // ---------- OBS 疊加層 token ----------
  dash.get('/obs', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    // 一次讀出現有來源，只補缺少的 key。
    // 舊版對 11 個 OVERLAY_DEFS 逐一 await ensureSource()（每個 = INSERT + SELECT），
    // 等於每次開 OBS 頁都序列打 22 次 D1 查詢（實測 API 約 1.3–1.6 秒）。
    const existing = await db
      .prepare('SELECT source_key FROM obs_sources WHERE user_id = ?')
      .bind(user.id)
      .all<{ source_key: string }>();
    const have = new Set((existing.results ?? []).map((r) => r.source_key));
    const missing = Object.entries(OVERLAY_DEFS).filter(([key]) => !have.has(key));
    if (missing.length > 0) {
      // 第一次載入時把缺少的疊加層來源補齊；一次 batch 送完，
      // ON CONFLICT DO NOTHING 與舊版行為相同（併發時不會重複建立）。
      await db.batch(
        missing.map(([key, def]) =>
          db
            .prepare(
              `INSERT INTO obs_sources (id, user_id, source_key, name, token, enabled)
               VALUES (?, ?, ?, ?, ?, 1)
               ON CONFLICT(user_id, source_key) DO NOTHING`,
            )
            .bind(crypto.randomUUID(), user.id, key, def.name, newToken()),
        ),
      );
    }
    return ok(c, { sources: await listSources(db, user.id) });
  });

  dash.post('/obs', async (c) => {
    const user = me(c);
    const db = c.env.DB;
    const body = await readBody(c);
    const meta = str(body._meta, 30);

    if (meta === 'ensure') {
      const row = await ensureSource(db, user.id, str(body.key, 40));
      // 前端 useOverlayToken 直接讀 data.source（沒有經過 api.ts 的 unwrap），
      // 所以 source 必須在頂層；data.sources 則給其他呼叫端。
      return c.json({ success: true, source: rowToSource(row), data: { sources: await listSources(db, user.id) } });
    }

    if (meta === 'reissue' || meta === 'regenerate') {
      const id = str(body.id, 64);
      const r = await db
        .prepare('UPDATE obs_sources SET token = ? WHERE id = ? AND user_id = ?')
        .bind(newToken(), id, user.id)
        .run();
      if (!(r.meta?.changes ?? 0)) throw new HTTPException(404, { message: '找不到疊加層來源。' });
      return ok(c, { sources: await listSources(db, user.id) });
    }

    if (meta === 'toggle') {
      const id = str(body.id, 64);
      await db
        .prepare('UPDATE obs_sources SET enabled = ? WHERE id = ? AND user_id = ?')
        .bind(body.enabled ? 1 : 0, id, user.id)
        .run();
      return ok(c, { sources: await listSources(db, user.id) });
    }

    throw new HTTPException(400, { message: `未知的操作：${meta || '(空)'}` });
  });

  // ---------- 疊加層資料（公開，以 token 授權）----------
  const overlayHandler = async (c: any) => {
    const token = c.req.query('token');
    if (!token) throw new HTTPException(401, { message: '缺少 token。' });
    const db: D1 = c.env.DB;
    const src = await db
      .prepare('SELECT * FROM obs_sources WHERE token = ? LIMIT 1')
      .bind(token)
      .first<ObsSourceRow>();
    if (!src) throw new HTTPException(401, { message: 'token 無效。' });

    // 疊加層目錄的 path（subtitles）與 source_key（captions）不同名；
    // 前端網址用 path，所以兩者都接受。
    const rawKey = c.req.param('key');
    const key = rawKey === 'subtitles' ? 'captions' : rawKey;
    if (key !== src.source_key) throw new HTTPException(404, { message: '此 token 不屬於這個疊加層。' });

    c.header('Cache-Control', 'no-store');
    if (!src.enabled) return c.json({ success: true, data: { enabled: false } });

    const userId = src.user_id;
    let payload: any = { enabled: true };

    if (key === 'chat') {
      const s = await getUserSettings(db, userId);
      const saved = parseJson<any>(s.chat_settings, {});
      const max = Math.min(
        Math.max(int(String(saved.maxMessages ?? '50').replace(/\D/g, ''), 50), 1),
        100,
      );
      // 010 migration 尚未套用時（新欄位不存在）退回舊欄位：
      // 沒有徽章／表情，但聊天室不會整個 500。
      let logRows: ChatLogRow[] = [];
      try {
        const rows = await db
          .prepare('SELECT * FROM chat_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
          .bind(userId, max)
          .all<ChatLogRow>();
        logRows = rows.results ?? [];
      } catch {
        const rows = await db
          .prepare(
            `SELECT id, platform, user_name, message, avatar_url, is_owner, created_at
               FROM chat_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
          )
          .bind(userId, max)
          .all<ChatLogRow>();
        logRows = rows.results ?? [];
      }

      // 平台匯入的聊天（chat worker 寫進 chat_messages）也要進同一個畫面，
      // 否則 Twitch／YouTube 的表情、徽章、身分組顏色永遠沒有東西可套。
      const imported = await db
        .prepare(
          `SELECT id, platform, source_user_name, content, metadata, created_at
             FROM chat_messages
            WHERE user_id = ? AND source_message_id IS NOT NULL AND channel_name IS NOT NULL
            ORDER BY created_at DESC LIMIT ?`,
        )
        .bind(userId, max)
        .all<any>();
      const importedItems = (imported.results ?? []).map((r) => {
        const m = parseJson<any>(r.metadata, {});
        return {
          id: `cm-${r.id}`,
          platform: r.platform,
          userName: r.source_user_name || m.user || '觀眾',
          message: r.content,
          avatarUrl: '',
          isOwner: false,
          role: CHAT_ROLES.includes(String(m.role)) ? String(m.role) : 'viewer',
          badges: normalizeBadges(m.badges),
          emotes: normalizeEmotes(m.emotes),
          color: /^#[0-9a-fA-F]{6}$/.test(String(m.color || '')) ? String(m.color) : '',
          createdAt: r.created_at,
        };
      });

      const items = [...logRows.map(rowToChat), ...importedItems]
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .slice(-max);

      payload = {
        enabled: true,
        items,
        messages: items,
        maxMessages: max,
        theme: saved.theme ?? 'dark',
        fontSize: saved.fontSize ?? '中',
        // 慢速模式是後端限流（不是只顯示）；這裡帶出去讓 overlay／dashboard 顯示目前值。
        slowModeSeconds: Math.min(MAX_SLOW_MODE_SECONDS, Math.max(0, int(saved.slowModeSeconds))),
        showBadges: saved.showBadges !== false,
        showEmotes: saved.showEmotes !== false,
        showRoleColors: saved.showRoleColors !== false,
      };
    } else if (key === 'donation-goal') {
      payload = { enabled: true, goals: await listGoals(db, userId) };
    } else if (key === 'donation-alert' || key === 'donation-ticker') {
      const rows = await db
        .prepare(
          `SELECT id, donor_name, amount, token, message, created_at FROM donation_records
            WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`,
        )
        .bind(userId)
        .all<any>();
      const items = (rows.results ?? []).map((r) => ({
        id: r.id,
        donorName: r.donor_name,
        name: r.donor_name,
        amount: r.amount,
        token: r.token,
        currency: r.token,
        message: r.message,
        createdAt: r.created_at,
      }));
      payload = { enabled: true, items, donations: items };
      if (key === 'donation-alert') {
        // 斗內通知編輯器的設定（與 dashboard 編輯器同一個來源）。
        // donationAlertSettings 會把 user_settings 的最低金額合併進來；
        // 疊加層要讀得到，否則編輯器的開關（顯示頭像／金額／顏色／動畫／樣板…）存了卻沒作用。
        payload.settings = await donationAlertSettings(db, userId);
        // 測試通知的時間戳（沒有就是 0）。訊息文字在 settings.testMessage。
        const trow = await db
          .prepare(`SELECT settings FROM feature_settings WHERE user_id = ? AND feature_key = 'donation_alert_test'`)
          .bind(userId)
          .first<{ settings: string }>();
        payload.testAt = int(parseJson<any>(trow?.settings, {}).at);
        // 百分比金額的分母：第一個斗內目標（與斗內頁顯示的進度一致）。
        const goal = await db
          .prepare('SELECT goal FROM donation_goals WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1')
          .bind(userId)
          .first<{ goal: number }>();
        payload.goalAmount = int(goal?.goal);
      }
    } else if (key === 'channel-stats') {
      const rows = await db
        .prepare('SELECT platform, channel_name, followers FROM platform_connections WHERE user_id = ? AND connected = 1')
        .bind(userId)
        .all<any>();
      const platforms = (rows.results ?? []).map((r) => ({
        name: r.channel_name || r.platform,
        platform: r.platform,
        followers: r.followers ?? null,
        color: r.platform === 'twitch' ? '#9146ff' : '#ff0033',
      }));
      payload = { enabled: true, platforms, followers: null };
    } else if (key === 'live-viewers') {
      const row = await db
        .prepare('SELECT SUM(live_viewers) AS total, COUNT(live_viewers) AS measured FROM platform_connections WHERE user_id = ?')
        .bind(userId)
        .first<{ total: number | null; measured: number }>();
      const known = int(row?.measured) > 0;
      payload = { enabled: true, viewers: known ? int(row?.total) : null, known, label: '觀看人數' };
    } else if (key === 'scoreboard') {
      const row = await db
        .prepare(`SELECT settings FROM feature_settings WHERE user_id = ? AND feature_key = 'scoreboard'`)
        .bind(userId)
        .first<{ settings: string }>();
      const saved = parseJson<any>(row?.settings, {});
      payload = { enabled: true, participants: Array.isArray(saved.participants) ? saved.participants : [] };
    } else if (key === 'follower-alert') {
      const rows = await db
        .prepare(
          `SELECT id, kind, name, tier, months, message, created_at FROM follower_events
            WHERE user_id = ? ORDER BY created_at DESC LIMIT 5`,
        )
        .bind(userId)
        .all<any>();
      payload = {
        enabled: true,
        events: (rows.results ?? []).map((r) => ({
          id: r.id, kind: r.kind, name: r.name, tier: r.tier, months: r.months,
          message: r.message, createdAt: r.created_at,
        })),
        duration: 6,
        followText: '感謝 {name} 追隨！',
        subText: '感謝 {name} 訂閱！',
      };
    } else if (key === 'donation-cards') {
      const rows = await db
        .prepare(
          `SELECT id, donor_name, amount, message, created_at FROM donation_records
            WHERE user_id = ? ORDER BY created_at DESC LIMIT 8`,
        )
        .bind(userId)
        .all<any>();
      const cards = (rows.results ?? []).map((r) => {
        const amt = int(r.amount);
        const rarity = amt >= 1000 ? 'UR' : amt >= 500 ? 'SSR' : amt >= 100 ? 'SR' : 'R';
        return {
          id: r.id,
          name: r.donor_name,
          emoji: rarity === 'UR' ? '👑' : rarity === 'SSR' ? '🌈' : rarity === 'SR' ? '🚀' : '❤️',
          rarity,
          multiplier: Math.max(1, Math.round(amt / 100)),
        };
      });
      payload = { enabled: true, cards };
    } else if (key === 'donation-video') {
      // 目前沒有寫入影片佇列的功能；回真實的空佇列而不是假資料。
      payload = { enabled: true, queue: [] };
    } else if (key === 'captions') {
      payload = await captionOverlayData(db, userId);
    }

    return c.json({ success: true, data: payload });
  };

  app.get('/api/v1/overlay-data/:key', overlayHandler);
  app.get('/api/overlay-data/:key', overlayHandler);

  // 同一份 dashboard 路由同時掛在 /api/v1 與 /api（前端新舊路徑都有）。
  // 必須在 overlay-data 之後掛載：dash 的登入中介層是 /api/v1/*，
  // 先掛的話會把公開的 /overlay-data 也擋成 401。
  app.route('/api/v1', dash);
  app.route('/api', dash);

  app.onError((err: Error, c: any) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error('overlay route error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  });
}
