import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { SignJWT, jwtVerify } from 'jose';
import { HTTPException } from 'hono/http-exception';
import { registerCryptoRoutes } from './crypto-payments';
import chatRoutes from './routes/chat-completion';
import { registerBasicRoutes, slowModeSeconds } from './routes/dashboard-basic';
import { slowModeDecision } from './slow-mode';
import { registerDonateRoutes } from './donate-custody';
import { resolveZixiLocalUser, linkIdentity } from './zixi-identity';
// R31 型別債：User 介面與 auth.ts 完全相同（逐欄位比對），改 import 共用；
// auth.ts 的註解本就明言「只留型別」供各處 import，這裡一直留著自己的副本。
import type { User } from './auth';

// ========== 型別定義 ==========
interface Env {
  DB: D1Database;
  KV: KVNamespace;
  JWT_SECRET: string;
  ENVIRONMENT: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  // ZIXI SSO（zixi-earth 是唯一 auth provider，本服務是 client）
  ZIXI_EARTH_URL?: string;
  ZIXI_CLIENT_ID?: string;
  ZIXI_CLIENT_SECRET?: string;
  // 內部身分 API 的服務權杖（只在 Cloudflare secret，不進版控）
  ZIXI_INTERNAL_SERVICE_TOKEN?: string;
  // 斗內頁 custody 流程（R22）：donor session 的 cookie 簽名與 oat 加密金鑰推導
  DONOR_SESSION_SECRET?: string;
}

// ── ZIXI SSO 常數 ─────────────────────────────────────────────
// provider 的授權頁是 SPA 的 hash 路由（#/oauth），API 在 /api/oauth/*。
const ZIXI_EARTH_DEFAULT = 'https://zixiearth.dpdns.org';
// 必須與 zixi-earth oauth_clients.redirect_uris 註冊的值完全一致
// （provider 端比對 protocol + host + pathname，見 src/oauth.js）。
const ZIXI_REDIRECT_URI = 'https://api.zixilive.dpdns.org/api/auth/zixi/callback';

interface Session {
  user_id: number;
  token: string;
  expires_at: number;
}

type JWTPayload = {
  sub: string;
  email: string;
  role: string;
  iat: number;
  exp: number;
  iss: string;
  aud: string;
};

// ========== 常數 ==========
const JWT_ALG = 'HS256';
const TOKEN_EXPIRY = 7 * 24 * 60 * 60; // 7 天
const REFRESH_EXPIRY = 30 * 24 * 60 * 60; // 30 天

// ========== 工具函數 ==========
// 密碼雜湊：PBKDF2-SHA256（10 萬次迭代、per-user salt）。
// 格式：pbkdf2$<iters>$<saltHex>$<hashHex>。舊格式是無鹽 SHA-256（64 個 hex），
// verify 仍接受，且登入成功時會改寫成新格式（透明升級）。
const PBKDF2_ITERS = 100000;
async function pbkdf2(password: string, salt: Uint8Array, iters: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-256' }, key, 256);
  return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERS);
  const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2$${PBKDF2_ITERS}$${saltHex}$${hash}`;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (hash.startsWith('pbkdf2$')) {
    const [, iters, saltHex, expected] = hash.split('$');
    const salt = new Uint8Array(saltHex.match(/../g)!.map(h => parseInt(h, 16)));
    const got = await pbkdf2(password, salt, Number(iters));
    return timingSafeEqualStr(got, expected);
  }
  // 舊格式（無鹽 SHA-256）：相容驗證，登入成功後由呼叫端升級。
  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(password));
  const hashed = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqualStr(hashed, hash);
}

async function createJWT(user: User, env: Env): Promise<string> {
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  const now = Math.floor(Date.now() / 1000);
  
  return new SignJWT({
    sub: user.id.toString(),
    email: user.email,
    role: user.role,
  })
    .setProtectedHeader({ alg: JWT_ALG })
    .setIssuedAt(now)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(env.JWT_AUDIENCE)
    .setExpirationTime(now + TOKEN_EXPIRY)
    .sign(secret);
}

async function verifyJWT(token: string, env: Env): Promise<JWTPayload | null> {
  try {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret, {
      // 明確限制演算法：不寫的話 jose 接受 token 自己宣告的 alg，
      // 等於把「用什麼演算法驗」交給攻擊者（alg confusion）。
      algorithms: [JWT_ALG],
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    });
    return payload as unknown as JWTPayload;
  } catch {
    return null;
  }
}

async function getUserFromToken(authHeader: string | undefined, env: Env): Promise<User | null> {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7);
  const payload = await verifyJWT(token, env);
  if (!payload) return null;
  
  const user = await env.DB.prepare(
    'SELECT * FROM users WHERE id = ?'
  ).bind(payload.sub).first<User>();
  
  return user || null;
}

// ========== 驗證 Schema ==========
const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(2).max(50),
});

const refreshSchema = z.object({
  refresh_token: z.string(),
});

// ========== 建立 Hono 應用 ==========
const app = new Hono<{ Bindings: Env; Variables: { user: User } }>();

// 全域中介軟體
app.use('*', logger());
app.use('*', secureHeaders());
app.use('*', cors({
  origin: ['https://zixilive.dpdns.org', 'https://www.zixilive.dpdns.org', 'https://livestream-dashboard-cs8.pages.dev', 'https://master.livestream-dashboard-cs8.pages.dev', 'http://localhost:3000'],
  allowHeaders: ['Content-Type', 'Authorization'],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: true,
}));

// ========== 健康檢查 ==========
app.get('/health', (c) => c.json({ 
  ok: true, 
  service: 'chitai-live-api',
  timestamp: new Date().toISOString(),
  env: c.env.ENVIRONMENT,
}));

// ========== 認證路由 ==========
const auth = new Hono<{ Bindings: Env; Variables: { user: User } }>();

// 登入
auth.post('/login', zValidator('json', loginSchema), async (c) => {
  const { email, password } = c.req.valid('json');
  
  const user = await c.env.DB.prepare(
    'SELECT * FROM users WHERE email = ?'
  ).bind(email).first<User>();
  
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return c.json({ 
      success: false, 
      error: 'Invalid credentials' 
    }, 401);
  }

  // 舊格式（無鹽 SHA-256）登入成功時透明升級成 PBKDF2。
  if (!user.password_hash.startsWith('pbkdf2$')) {
    const upgraded = await hashPassword(password);
    await c.env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(upgraded, user.id).run();
  }
  
  const token = await createJWT(user, c.env);
  const refreshToken = crypto.randomUUID();
  
  // 儲存 refresh token 到 KV (7天過期)
  await c.env.KV.put(
    `refresh:${refreshToken}`,
    JSON.stringify({ user_id: user.id }),
    { expirationTtl: REFRESH_EXPIRY }
  );
  
  // 更新最後登入時間
  await c.env.DB.prepare(
    'UPDATE users SET updated_at = datetime("now") WHERE id = ?'
  ).bind(user.id).run();
  
  return c.json({
    success: true,
    data: {
      token,
      refresh_token: refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        credits: user.credits,
      }
    }
  });
});

// 註冊
auth.post('/register', zValidator('json', registerSchema), async (c) => {
  const { email, password, name } = c.req.valid('json');
  
  // 檢查 email 是否已存在
  const existing = await c.env.DB.prepare(
    'SELECT id FROM users WHERE email = ?'
  ).bind(email).first();
  
  if (existing) {
    return c.json({ 
      success: false, 
      error: 'Email already registered' 
    }, 409);
  }
  
  const passwordHash = await hashPassword(password);
  
  const result = await c.env.DB.prepare(
    'INSERT INTO users (email, password_hash, name, role, credits, created_at) VALUES (?, ?, ?, ?, ?, datetime("now")) RETURNING id'
  ).bind(email, passwordHash, name, 'user', 0).first<{ id: number }>();
  
  if (!result) {
    return c.json({ 
      success: false, 
      error: 'Registration failed' 
    }, 500);
  }
  
  const user = await c.env.DB.prepare(
    'SELECT * FROM users WHERE id = ?'
  ).bind(result.id).first<User>();
  
  const token = await createJWT(user!, c.env);
  const refreshToken = crypto.randomUUID();
  
  await c.env.KV.put(
    `refresh:${refreshToken}`,
    JSON.stringify({ user_id: user!.id }),
    { expirationTtl: REFRESH_EXPIRY }
  );
  
  return c.json({
    success: true,
    data: {
      token,
      refresh_token: refreshToken,
      user: {
        id: user!.id,
        email: user!.email,
        name: user!.name,
        role: user!.role,
        credits: user!.credits,
      }
    }
  }, 201);
});

// 刷新 Token
auth.post('/refresh', zValidator('json', refreshSchema), async (c) => {
  const { refresh_token } = c.req.valid('json');
  
  const sessionData = await c.env.KV.get(`refresh:${refresh_token}`);
  if (!sessionData) {
    return c.json({ success: false, error: 'Invalid refresh token' }, 401);
  }
  
  const { user_id } = JSON.parse(sessionData);
  const user = await c.env.DB.prepare(
    'SELECT * FROM users WHERE id = ?'
  ).bind(user_id).first<User>();
  
  if (!user) {
    return c.json({ success: false, error: 'User not found' }, 404);
  }
  
  // 刪除舊 refresh token，發新的
  await c.env.KV.delete(`refresh:${refresh_token}`);
  const newRefreshToken = crypto.randomUUID();
  
  await c.env.KV.put(
    `refresh:${newRefreshToken}`,
    JSON.stringify({ user_id: user.id }),
    { expirationTtl: REFRESH_EXPIRY }
  );
  
  const token = await createJWT(user, c.env);
  
  return c.json({
    success: true,
    data: {
      token,
      refresh_token: newRefreshToken,
    }
  });
});

// 登出
// ★ 2026-12-18 稽核修正：原本不驗 token、也不撤銷 refresh token，
//   所以「登出」只清前端，refresh token 仍可用滿 30 天。
//   現在：必須帶有效的 Authorization，並刪掉該使用者在 KV 裡的所有
//   refresh:<token>（值為 { user_id }）。
//   注意 access token 本身是無狀態 JWT，仍會存活到 7 天到期；
//   要即時作廢得另外做黑名單（見 TODO）。
auth.post('/logout', async (c) => {
  const user = await getUserFromToken(c.req.header('Authorization'), c.env);
  if (!user) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  // KV 沒有「依值刪除」，只能列舉 refresh: 前綴再逐一比對 user_id。
  let cursor: string | undefined;
  let removed = 0;
  do {
    const list = await c.env.KV.list({ prefix: 'refresh:', cursor });
    await Promise.all(list.keys.map(async (k) => {
      const raw = await c.env.KV.get(k.name);
      if (!raw) return;
      try {
        if (Number(JSON.parse(raw).user_id) === user.id) {
          await c.env.KV.delete(k.name);
          removed++;
        }
      } catch { /* 壞資料就留著，讓它自然過期 */ }
    }));
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);
  return c.json({ success: true, message: 'Logged out', revokedRefreshTokens: removed });
});

// 獲取當前用戶資訊
auth.get('/me', async (c) => {
  const user = await getUserFromToken(c.req.header('Authorization'), c.env);
  if (!user) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  
  return c.json({
    success: true,
    data: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      credits: user.credits,
      created_at: user.created_at,
    }
  });
});

// ========== OAuth provider stubs (Twitch / YouTube / Google / Discord) ==========
// �@
auth.get('/:provider{youtube|twitch|google|discord|zixi}', async (c) => {
  const provider = c.req.param('provider');
  const env = c.env as any;
  const supported = ['youtube', 'twitch', 'google', 'discord', 'zixi'];
  if (!supported.includes(provider)) {
    return c.json({ success: false, error: `Unknown OAuth provider: ${provider}` }, 404);
  }
  const clientIdVar = `${provider.toUpperCase()}_CLIENT_ID`;
  const clientId = env[clientIdVar];
  if (!clientId) {
    return c.json({
      success: false,
      error: `OAuth provider '${provider}' is not configured. Set ${clientIdVar} and ${provider.toUpperCase()}_CLIENT_SECRET secrets on the chitai-live-api Worker.`,
      hint: `npx wrangler secret put ${clientIdVar} --config wrangler.toml`,
    }, 503);
  }
  const redirectUri = provider === 'zixi'
    ? ZIXI_REDIRECT_URI
    : 'https://api.zixilive.dpdns.org/api/auth/callback';
  // CSRF：state 必須是隨機值並在 callback 驗證（原本 state 只是 provider 名稱，
  // callback 也不檢查 → login CSRF）。KV 存 10 分鐘。
  // next 是授權完成後要回去的相對路徑（例如從 /dashboard/connections 發起），
  // 只接受站內路徑，避免變成 open redirect。
  const nonce = crypto.randomUUID();
  const nextRaw = c.req.query('next') || '';
  const next = nextRaw.startsWith('/') && !nextRaw.startsWith('//') ? nextRaw : '/dashboard';
  await c.env.KV.put(`oauth_state:${nonce}`, JSON.stringify({ provider, next }), { expirationTtl: 600 });
  let oauthUrl: string;
  if (provider === 'zixi') {
    // ZIXI SSO：導向 zixi-earth 的授權頁（SPA hash 路由 #/oauth）。
    // 授權頁會顯示「允許「Chitai」使用你的 ZIXI 帳號？」。
    const zixiEarth = (env.ZIXI_EARTH_URL || ZIXI_EARTH_DEFAULT).replace(/\/+$/, '');
    oauthUrl = `${zixiEarth}/#/oauth?` + new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state: nonce,
    }).toString();
  } else if (provider === 'youtube' || provider === 'google') {
    // force-ssl 才能讀 liveChat（聊天匯入）；readonly 保留給頻道資訊。
    const scope = 'openid email profile https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl';
    oauthUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope, access_type: 'offline', prompt: 'consent', state: nonce }).toString();
  } else if (provider === 'twitch') {
    // chat:read 才能匯入聊天（chat-worker 用同一個 token）。
    oauthUrl = 'https://id.twitch.tv/oauth2/authorize?' + new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'user:read:email chat:read', state: nonce }).toString();
  } else {
    oauthUrl = 'https://discord.com/api/oauth2/authorize?' + new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'identify email', state: nonce }).toString();
  }
  return c.redirect(oauthUrl, 302);
});

auth.get('/callback', async (c) => {
  const code = c.req.query('code');
  const error = c.req.query('error');
  const state = c.req.query('state') || '';
  const env = c.env as any;
  if (error) return c.json({ success: false, error: `OAuth denied: ${error}` }, 400);
  if (!code) return c.json({ success: false, error: 'Missing OAuth authorization code.' }, 400);
  // state 一次性：查得到才繼續，並立刻刪除。
  const rawState = state ? await c.env.KV.get(`oauth_state:${state}`) : null;
  if (!rawState) return c.json({ success: false, error: 'Invalid or expired OAuth state. 請重新登入。' }, 400);
  await c.env.KV.delete(`oauth_state:${state}`);
  // 舊格式只存 provider 字串；新格式是 { provider, next }。
  let provider = rawState;
  let next = '/dashboard';
  if (rawState.startsWith('{')) {
    try {
      const s = JSON.parse(rawState);
      provider = String(s.provider || '');
      if (typeof s.next === 'string' && s.next.startsWith('/') && !s.next.startsWith('//')) next = s.next;
    } catch { /* 壞資料就當舊格式 */ }
  }
  if (!provider) return c.json({ success: false, error: 'Invalid OAuth state.' }, 400);

  const providerKey = provider.toUpperCase();
  const clientId = env[`${providerKey}_CLIENT_ID`];
  const clientSecret = env[`${providerKey}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) return c.json({ success: false, error: `OAuth provider '${provider}' is not configured.` }, 503);

  const redirectUri = 'https://api.zixilive.dpdns.org/api/auth/callback';
  let email: string | undefined, name: string | undefined, avatar: string | undefined;
  // 平台連線要寫回的資料（OAuth token + 頻道資訊）。
  let accessToken: string | null = null;
  let refreshToken: string | null = null;
  let expiresIn: number | null = null;
  let channelId: string | null = null;
  let channelName: string | null = null;
  let channelAvatar: string | null = null;
  let followerCount: number | null = null;
  try {
    if (provider === 'youtube' || provider === 'google') {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri }).toString(),
      });
      const tokenJson = await tokenRes.json() as any;
      if (!tokenRes.ok || !tokenJson.access_token) throw new Error(tokenJson?.error_description || 'Google token exchange failed');
      accessToken = tokenJson.access_token;
      refreshToken = tokenJson.refresh_token ?? null;
      expiresIn = Number(tokenJson.expires_in) || null;
      const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${tokenJson.access_token}` } });
      const info = await userRes.json() as any;
      email = info.email; name = info.name || info.given_name; avatar = info.picture;
      // 有 youtube.readonly 時順便拿頻道資訊；拿不到不影響登入。
      try {
        const chRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true', {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const chJson = await chRes.json() as any;
        const ch = chJson?.items?.[0];
        if (ch) {
          channelId = ch.id ?? null;
          channelName = ch.snippet?.title ?? null;
          channelAvatar = ch.snippet?.thumbnails?.default?.url ?? null;
          const subs = Number(ch.statistics?.subscriberCount);
          followerCount = Number.isFinite(subs) ? subs : null;
        }
      } catch { /* 頻道資訊是加分，不是登入必要條件 */ }
    } else if (provider === 'twitch') {
      const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri }).toString(),
      });
      const tokenJson = await tokenRes.json() as any;
      if (!tokenRes.ok || !tokenJson.access_token) throw new Error(tokenJson?.message || 'Twitch token exchange failed');
      accessToken = tokenJson.access_token;
      refreshToken = tokenJson.refresh_token ?? null;
      expiresIn = Number(tokenJson.expires_in) || null;
      const userRes = await fetch('https://api.twitch.tv/helix/users', { headers: { 'Client-Id': clientId, Authorization: `Bearer ${tokenJson.access_token}` } });
      const userJson = await userRes.json() as any;
      const u = userJson?.data?.[0] || {};
      email = u.email; name = u.display_name || u.login; avatar = u.profile_image_url;
      channelId = u.id ?? null;
      channelName = u.display_name || u.login || null;
      channelAvatar = u.profile_image_url ?? null;
    } else {
      return c.json({ success: false, error: `Unsupported provider: ${provider}` }, 400);
    }
  } catch (e: any) {
    return c.json({ success: false, error: e?.message || 'OAuth exchange failed' }, 500);
  }

  if (!email) return c.json({ success: false, error: 'Provider did not return an email (scope missing?).' }, 502);
  name = name || email.split('@')[0];

  // Find or create user
  let user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>();
  if (!user) {
    const fakeHash = await hashPassword(`oauth:${provider}:${email}`);
    await c.env.DB.prepare(
      'INSERT INTO users (email, password_hash, name, role, credits, avatar, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime("now"))'
    ).bind(email, fakeHash, name, 'user', 0, avatar || null).run();
    user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>();
  } else if (avatar && !user.avatar) {
    await c.env.DB.prepare('UPDATE users SET avatar = ?, updated_at = datetime("now") WHERE id = ?').bind(avatar, user.id).run();
    user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>();
  }

  const token = await createJWT(user!, c.env);
  const loginRefreshToken = crypto.randomUUID();
  await c.env.KV.put(`refresh:${loginRefreshToken}`, JSON.stringify({ user_id: user!.id }), { expirationTtl: REFRESH_EXPIRY });

  // 平台連線：OAuth 完成後把 token 與頻道資訊寫回 platform_connections，
  // dashboard 的「已連線」才是真的（而不是只有 UI 開關）。
  // 寫入失敗不讓登入整個失敗，但一定要留痕跡。
  let connectedPlatform: string | null = null;
  if (accessToken && (provider === 'twitch' || provider === 'youtube' || provider === 'google')) {
    const platform = provider === 'twitch' ? 'twitch' : 'youtube';
    const tokenExpiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;
    try {
      await c.env.DB.prepare(
        `INSERT INTO platform_connections
           (user_id, platform, channel_id, channel_name, channel_avatar, connected,
            access_token, refresh_token, token_expires_at, followers, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, platform) DO UPDATE SET
           channel_id       = excluded.channel_id,
           channel_name     = excluded.channel_name,
           channel_avatar   = excluded.channel_avatar,
           connected        = 1,
           access_token     = excluded.access_token,
           refresh_token    = COALESCE(excluded.refresh_token, platform_connections.refresh_token),
           token_expires_at = excluded.token_expires_at,
           followers        = COALESCE(excluded.followers, platform_connections.followers),
           updated_at       = datetime('now')`
      ).bind(user!.id, platform, channelId, channelName, channelAvatar, accessToken, refreshToken, tokenExpiresAt, followerCount).run();
      connectedPlatform = platform;
    } catch (e) {
      console.error('platform_connections upsert failed:', e);
    }
  }

  // ★ 2026-12-18 稽核修正：JWT 不再放進 query string（會留在瀏覽歷史／Referer）。
  //   改成一次性 code：KV 存 60 秒，前端用 POST /api/auth/oauth/exchange 換 token，
  //   換完立刻刪除（見下方 exchange 端點）。
  const oneTimeCode = crypto.randomUUID();
  await c.env.KV.put(
    `oauth_code:${oneTimeCode}`,
    JSON.stringify({ token, refresh_token: loginRefreshToken }),
    // 300 秒（原本 60）：KV 跨 colo 是最終一致，兌換請求偶爾會比 callback
    // 的寫入晚才看到資料；給久一點，代價只是「未兌換的 code 多留四分鐘」。
    { expirationTtl: 300 }
  );

  const dest = new URL(next, 'https://www.zixilive.dpdns.org');
  dest.searchParams.set('code', oneTimeCode);
  if (connectedPlatform) dest.searchParams.set('connected', connectedPlatform);
  return new Response(null, { status: 302, headers: { Location: dest.toString() } });
});

// ========== ZIXI SSO ==========
// 設計（2026-12-20，使用者裁決「方案 P」）：zixi-earth 是唯一 auth provider，
// 本站是 client。用 ZIXI 的 user id（userinfo 的 sub）當本地唯一鍵。
//
//   GET  /api/auth/zixi          登入（沒有本地 session 也能用）
//   POST /api/auth/zixi/start    已登入時「連結」ZIXI 身分到目前帳號
//   GET  /api/auth/zixi/callback provider 導回來（code 換 token → userinfo）
//
// 為什麼連結要另開 POST：GET 是瀏覽器導覽，帶不了 Authorization header；
// 把 JWT 放進 query string 會留在歷史與 Referer。POST 由前端帶 header，
// 拿回一次性 state 後再導覽。

function zixiEarthBase(env: any): string {
  return String(env.ZIXI_EARTH_URL || ZIXI_EARTH_DEFAULT).replace(/\/+$/, '');
}

function zixiAuthorizeUrl(env: any, clientId: string, state: string): string {
  return `${zixiEarthBase(env)}/#/oauth?` + new URLSearchParams({
    client_id: clientId,
    redirect_uri: ZIXI_REDIRECT_URI,
    response_type: 'code',
    state,
  }).toString();
}

auth.post('/zixi/start', async (c) => {
  const env = c.env as any;
  const me = await getUserFromToken(c.req.header('Authorization'), c.env);
  if (!me) return c.json({ success: false, error: 'Unauthorized' }, 401);
  if (!env.ZIXI_CLIENT_ID) return c.json({ success: false, error: 'ZIXI_CLIENT_ID 未設定' }, 503);
  const body = await c.req.json().catch(() => ({} as any));
  const nextRaw = typeof body?.next === 'string' ? body.next : '';
  const next = nextRaw.startsWith('/') && !nextRaw.startsWith('//') ? nextRaw : '/dashboard/zixi';
  const nonce = crypto.randomUUID();
  await c.env.KV.put(
    `oauth_state:${nonce}`,
    JSON.stringify({ provider: 'zixi', next, linkUserId: me.id }),
    { expirationTtl: 600 },
  );
  return c.json({ success: true, data: { url: zixiAuthorizeUrl(env, env.ZIXI_CLIENT_ID, nonce) } });
});

auth.get('/zixi/callback', async (c) => {
  const env = c.env as any;
  const web = 'https://www.zixilive.dpdns.org';
  const fail = (code: string) => {
    const dest = new URL('/dashboard/zixi', web);
    dest.searchParams.set('error', code);
    return c.redirect(dest.toString(), 302);
  };

  const code = c.req.query('code');
  const state = c.req.query('state') || '';
  if (c.req.query('error')) return fail('zixi_denied');
  if (!code) return fail('no_code');

  // state 一次性：查得到才繼續，並立刻刪除。
  const raw = state ? await c.env.KV.get(`oauth_state:${state}`) : null;
  if (!raw) return fail('invalid_state');
  await c.env.KV.delete(`oauth_state:${state}`);
  let st: any = {};
  try { st = JSON.parse(raw); } catch { return fail('invalid_state'); }
  if (st.provider !== 'zixi') return fail('invalid_state');

  const clientId = env.ZIXI_CLIENT_ID;
  const clientSecret = env.ZIXI_CLIENT_SECRET;
  if (!clientId || !clientSecret) return fail('missing_client_secret');

  // 1) code → access token（provider 的 /api/oauth/token，JSON 格式）
  const tokenRes = await fetch(`${zixiEarthBase(env)}/api/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: ZIXI_REDIRECT_URI }),
  });
  const tokenJson: any = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) return fail('token_exchange_failed');

  // 2) access token → 身分（sub = ZIXI users.id）
  const infoRes = await fetch(`${zixiEarthBase(env)}/api/oauth/userinfo`, {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
  });
  const info: any = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok || info?.sub === undefined || info?.sub === null) return fail('userinfo_failed');
  const zixiId = String(info.sub);
  const zixiName = String(info.username || '').slice(0, 60);

  // 3) 找本地用戶（順序見 zixi-identity.ts）：
  //    ① zixi_user_id ② 本次「連結」的帳號 ③ 子熙上的 chitai-live 連結。
  //    任何一步對上就不再建新帳號，避免同一個人兩個帳號。
  const resolved = await resolveZixiLocalUser(c.env.DB, env, {
    zixiId,
    zixiName,
    linkUserId: st.linkUserId ? Number(st.linkUserId) : null,
  });
  let local: User | null = resolved.ok ? (resolved.user as unknown as User) : null;
  if (!resolved.ok && resolved.code !== 'not_found') return fail(resolved.code);
  // 4) 首次 SSO 登入：建立本地帳號。ZIXI 沒有 email，用保留網域合成一個。
  if (!local) {
    const email = `zixi_${zixiId}@users.zixi.invalid`;
    const fakeHash = await hashPassword(`zixi-sso:${zixiId}:${crypto.randomUUID()}`);
    try {
      await c.env.DB.prepare(
        `INSERT INTO users (email, password_hash, name, username, role, credits, created_at, zixi_user_id, zixi_username, zixi_linked_at)
         VALUES (?, ?, ?, NULL, 'user', 0, datetime('now'), ?, ?, datetime('now'))`
      ).bind(email, fakeHash, zixiName || `zixi_${zixiId}`, zixiId, zixiName).run();
    } catch { /* 併發首次登入：unique index 擋下第二筆，下面重查就好 */ }
    local = await c.env.DB.prepare('SELECT * FROM users WHERE zixi_user_id = ?').bind(zixiId).first<User>();
  }
  if (!local) return fail('user_create_failed');

  // 5) 回寫子熙的身分連結（service=chitai-live）。
  //    best effort：人已經通過 ZIXI 驗證，不該因為連結服務暫時故障而登不進來；
  //    失敗一定留痕跡（下次仍可靠 users.zixi_user_id 對應）。
  const link = await linkIdentity(env, tokenJson.access_token, local);
  if (!link.ok && link.reason !== 'not_configured') {
    console.error('zixi identity link failed:', link.status, link.reason);
  }

  // 6) 發本站 JWT + refresh token，走既有的一次性 code 回前端。
  const token = await createJWT(local, c.env);
  const refresh = crypto.randomUUID();
  await c.env.KV.put(`refresh:${refresh}`, JSON.stringify({ user_id: local.id }), { expirationTtl: REFRESH_EXPIRY });
  const oneTimeCode = crypto.randomUUID();
  await c.env.KV.put(`oauth_code:${oneTimeCode}`, JSON.stringify({ token, refresh_token: refresh }), { expirationTtl: 300 });

  const dest = new URL(typeof st.next === 'string' ? st.next : '/dashboard', web);
  dest.searchParams.set('code', oneTimeCode);
  return c.redirect(dest.toString(), 302);
});

// 用一次性 code 換 token（OAuth callback 只帶 code，不再帶 JWT）
auth.post('/oauth/exchange', async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  const code = typeof body?.code === 'string' ? body.code : '';
  if (!code) return c.json({ success: false, error: 'Missing code' }, 400);
  const key = `oauth_code:${code}`;
  let raw = await c.env.KV.get(key);
  // KV 是跨 colo 最終一致：callback 剛寫入、兌換請求落到另一個 colo 時可能讀不到。
  // 短暫重試（5 × 300ms）比直接叫使用者重新登入好，也不會讓 code 變成可重複使用。
  for (let i = 0; !raw && i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    raw = await c.env.KV.get(key);
  }
  if (!raw) return c.json({ success: false, error: 'Invalid or expired code' }, 401);
  // 一次性：先刪再回，重放同一個 code 一定失敗。
  await c.env.KV.delete(key);
  let payload: { token?: string; refresh_token?: string } = {};
  try { payload = JSON.parse(raw); } catch { return c.json({ success: false, error: 'Invalid code payload' }, 500); }
  return c.json({ success: true, data: { token: payload.token, refresh_token: payload.refresh_token } });
});

app.route('/api/auth', auth);
app.route('/api/v1/auth', auth);

// ========== 受保護路由中介軟體 ==========
// ★ 2026-12-18 稽核修正：原本用 `c.req.path.includes('/by-username/')` 跳過驗證，
//   那只判斷「字串出現在路徑任何地方」—— /api/admin/by-username/x 之類也會被放行。
//   改成明確白名單：只有方法與完整路徑都符合才公開。
const PUBLIC_ROUTES: Array<{ method: string; pattern: RegExp }> = [
  // 公開個人頁（GET /api/v1/user/by-username/:username，/api/user/... 亦同）
  { method: 'GET', pattern: /^\/api\/(v1\/)?user\/by-username\/[^/]+$/ },
];
const isPublicRoute = (method: string, path: string) =>
  PUBLIC_ROUTES.some((r) => r.method === method && r.pattern.test(path));

const authMiddleware = async (c: any, next: any) => {
  if (isPublicRoute(c.req.method, c.req.path)) return await next();
  const user = await getUserFromToken(c.req.header('Authorization'), c.env);
  if (!user) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  c.set('user', user);
  await next();
};

// ========== 用戶資料路由 ==========

// Public profile lookup (no auth) — mounted at /api/v1/user/by-username/*
app.get('/api/v1/user/by-username/:username', async (c) => {
  const username = c.req.param('username');
  if (!username) return c.json({ success: false, error: 'Missing username' }, 400);
  const row = await c.env.DB.prepare(
    'SELECT id, email, name, username, avatar, role, credits FROM users WHERE username = ?'
  ).bind(username).first();
  if (!row) return c.json({ success: false, error: 'User not found' }, 404);
  const connections = await c.env.DB.prepare(
    'SELECT platform, channel_id, channel_name, channel_avatar, connected FROM platform_connections WHERE user_id = ?'
  ).bind((row as any).id).all();
  return c.json({ success: true, data: { ...(row as any), connections: connections.results || [] } });
});

const user = new Hono<{ Bindings: Env; Variables: { user: User } }>();
user.use('*', authMiddleware);
// Public profile lookup must be registered before auth middleware
user.get('/', async (c) => {
  const me = c.get('user') as any;
  // ★ 2026-12-18：補上 username。少了它，帳戶頁永遠顯示「未設定使用者名稱」，
  //   即使資料庫裡明明有值（005_users_username.sql 加的欄位）。
  // 2026-12-20：補上 ZIXI 身分狀態（只給布林值與顯示名稱，絕不回傳 token）。
  return c.json({ success: true, data: { id: me.id, email: me.email, name: me.name, username: me.username ?? null, role: me.role, credits: me.credits, avatar: me.avatar, created_at: me.created_at, zixiConnected: Boolean(me.zixi_user_id), zixiUsername: me.zixi_username ?? null } });
});

// 更新個人資料
user.put('/profile', zValidator('json', z.object({
  name: z.string().min(2).max(50).optional(),
  avatar: z.string().url().optional(),
})), async (c) => {
  const user = c.get('user');
  const { name, avatar } = c.req.valid('json');
  
  const updates = [];
  const params = [];
  
  if (name) { updates.push('name = ?'); params.push(name); }
  if (avatar) { updates.push('avatar = ?'); params.push(avatar); }
  
  if (updates.length === 0) {
    return c.json({ success: false, error: 'No fields to update' }, 400);
  }
  
  updates.push('updated_at = datetime("now")');
  params.push(user.id);
  
  await c.env.DB.prepare(
    `UPDATE users SET ${updates.join(', ')} WHERE id = ?`
  ).bind(...params).run();
  
  const updated = await c.env.DB.prepare(
    'SELECT id, email, name, role, credits, avatar FROM users WHERE id = ?'
  ).bind(user.id).first();
  
  return c.json({ success: true, data: updated });
});

// PATCH /user — frontend api.updateUser + account page save.
// Whitelist only: name/avatar are the columns this route accepts. Other keys
// sent by the dashboard (username, publicPage, demoMode, zixiWallet, …) are
// ignored rather than erroring — returning 404/400 here made every save look
// like a failure. username DOES exist as a column (005_users_username.sql) but
// renaming is rate-limited by product design, so it is deliberately not editable
// here. Never accept role/credits/email/password_hash from this route
// (privilege escalation).
user.patch('/', async (c) => {
  const me = c.get('user') as any;
  const body = await c.req.json().catch(() => ({} as any));
  const updates: string[] = [];
  const params: any[] = [];
  const applied: string[] = [];
  if (typeof body?.name === 'string' && body.name.trim().length > 0) {
    updates.push('name = ?'); params.push(body.name.trim().slice(0, 50)); applied.push('name');
  }
  if (typeof body?.avatar === 'string' && body.avatar.length > 0) {
    updates.push('avatar = ?'); params.push(body.avatar); applied.push('avatar');
  }
  if (updates.length > 0) {
    updates.push('updated_at = datetime("now")');
    params.push(me.id);
    await c.env.DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();
  }
  const updated = await c.env.DB.prepare(
    'SELECT id, email, name, username, role, credits, avatar, created_at FROM users WHERE id = ?'
  ).bind(me.id).first();
  // 誠實回報：哪些欄位真的寫進去了、哪些沒有對應欄位而被忽略。
  // 前端只對 applied 顯示「已儲存」，ignored 要明講尚未支援。
  const ignored = Object.keys(body || {}).filter(k => !applied.includes(k));
  return c.json({ success: true, data: updated, applied, ignored });
});

// 修改密碼
user.put('/password', zValidator('json', z.object({
  current_password: z.string(),
  new_password: z.string().min(8),
})), async (c) => {
  const user = c.get('user');
  const { current_password, new_password } = c.req.valid('json');
  
  if (!(await verifyPassword(current_password, user.password_hash))) {
    return c.json({ success: false, error: 'Current password incorrect' }, 401);
  }
  
  const newHash = await hashPassword(new_password);
  await c.env.DB.prepare(
    'UPDATE users SET password_hash = ?, updated_at = datetime("now") WHERE id = ?'
  ).bind(newHash, user.id).run();
  
  // 使所有 refresh token 失效
  // (實作時可掃描 KV 刪除該用戶的所有 refresh token)
  
  return c.json({ success: true, message: 'Password updated' });
});

app.route('/api/user', user);
app.route('/api/v1/user', user);

// ========== 直播相關路由 ==========
const streams = new Hono<{ Bindings: Env; Variables: { user: User } }>();

// 獲取直播列表
streams.get('/', async (c) => {
  const page = parseInt(c.req.query('page') || '1');
  const limit = Math.min(parseInt(c.req.query('limit') || '20'), 100);
  const status = c.req.query('status'); // live, upcoming, ended
  
  let query = 'SELECT * FROM streams';
  const params = [];
  
  if (status) {
    query += ' WHERE status = ?';
    params.push(status);
  }
  
  query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, (page - 1) * limit);
  
  const result = await c.env.DB.prepare(query).bind(...params).all();
  
  // 獲取總數
  let countQuery = 'SELECT COUNT(*) as total FROM streams';
  const countParams = [];
  if (status) {
    countQuery += ' WHERE status = ?';
    countParams.push(status);
  }
  const total = await c.env.DB.prepare(countQuery).bind(...countParams).first<{ total: number }>();
  
  return c.json({
    success: true,
    data: result.results,
    pagination: {
      page,
      limit,
      total: total?.total || 0,
      totalPages: Math.ceil((total?.total || 0) / limit),
    }
  });
});

// 獲取單一直播
streams.get('/:id', async (c) => {
  const id = c.req.param('id');
  const stream = await c.env.DB.prepare(
    'SELECT * FROM streams WHERE id = ?'
  ).bind(id).first();
  
  if (!stream) {
    return c.json({ success: false, error: 'Stream not found' }, 404);
  }
  
  return c.json({ success: true, data: stream });
});

// 建立直播 (需認證)
streams.post('/', authMiddleware, zValidator('json', z.object({
  title: z.string().min(1).max(200),
  description: z.string().optional(),
  scheduled_at: z.string().datetime().optional(),
  is_private: z.boolean().default(false),
})), async (c) => {
  const user = c.get('user');
  const { title, description, scheduled_at, is_private } = c.req.valid('json');
  
  const result = await c.env.DB.prepare(
    `INSERT INTO streams (user_id, title, description, scheduled_at, is_private, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime("now")) RETURNING id`
  ).bind(user.id, title, description || '', scheduled_at || null, is_private ? 1 : 0, scheduled_at ? 'upcoming' : 'live').first<{ id: number }>();
  
  const stream = await c.env.DB.prepare('SELECT * FROM streams WHERE id = ?').bind(result!.id).first();
  
  return c.json({ success: true, data: stream }, 201);
});

// 更新直播狀態
streams.patch('/:id/status', authMiddleware, zValidator('json', z.object({
  status: z.enum(['live', 'ended', 'upcoming']),
})), async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const { status } = c.req.valid('json');
  
  // 檢查擁有權
  const stream = await c.env.DB.prepare('SELECT user_id FROM streams WHERE id = ?').bind(id).first<{ user_id: number }>();
  if (!stream || stream.user_id !== user.id) {
    return c.json({ success: false, error: 'Not authorized' }, 403);
  }
  
  await c.env.DB.prepare('UPDATE streams SET status = ?, updated_at = datetime("now") WHERE id = ?')
    .bind(status, id).run();
  
  const updated = await c.env.DB.prepare('SELECT * FROM streams WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: updated });
});

app.route('/api/streams', streams);
app.route('/api/v1/streams', streams);

// ========== 聊天/訊息路由 ==========
const messages = new Hono<{ Bindings: Env; Variables: { user: User } }>();

// 獲取直播聊天訊息
messages.get('/stream/:streamId', async (c) => {
  const streamId = c.req.param('streamId');
  const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200);
  const before = c.req.query('before'); // timestamp
  
  let query = 'SELECT * FROM chat_messages WHERE stream_id = ?';
  const params: (string | number)[] = [streamId];
  
  if (before) {
    query += ' AND created_at < ?';
    params.push(before);
  }
  
  query += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  
  const result = await c.env.DB.prepare(query).bind(...params).all();
  
  return c.json({
    success: true,
    data: result.results.reverse(), // 由舊到新
  });
});

// 發送訊息 (需認證)
messages.post('/stream/:streamId', authMiddleware, zValidator('json', z.object({
  content: z.string().min(1).max(1000),
  type: z.enum(['text', 'emote', 'system']).default('text'),
})), async (c) => {
  const user = c.get('user');
  const streamId = c.req.param('streamId');
  const { content, type } = c.req.valid('json');
  
  // 檢查直播是否存在且正在直播
  const stream = await c.env.DB.prepare('SELECT status, user_id FROM streams WHERE id = ?').bind(streamId).first<{ status: string; user_id: number }>();
  if (!stream) {
    return c.json({ success: false, error: 'Stream not found' }, 404);
  }
  if (stream.status !== 'live') {
    return c.json({ success: false, error: 'Stream is not live' }, 400);
  }

  // 慢速模式：直播主在聊天室設定裡的值，後端在這裡真的擋。
  // 主播本人與管理員不受限；其他觀眾每 N 秒只能送一則。
  const sender = (c as any).get('user') as { id: number; role: string };
  if (sender.id !== stream.user_id && sender.role !== 'admin' && sender.role !== 'moderator') {
    const slow = await slowModeSeconds(c.env.DB, stream.user_id);
    if (slow > 0) {
      const last = await c.env.DB
        .prepare(
          `SELECT CAST(strftime('%s','now') AS INTEGER) - CAST(strftime('%s', created_at) AS INTEGER) AS age
             FROM chat_messages WHERE stream_id = ? AND user_id = ?
            ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(streamId, sender.id)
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
  }
  
  const result = await c.env.DB.prepare(
    `INSERT INTO chat_messages (stream_id, user_id, content, type, created_at)
     VALUES (?, ?, ?, ?, datetime("now")) RETURNING id`
  ).bind(streamId, user.id, content, type).first<{ id: number }>();
  
  const message = await c.env.DB.prepare('SELECT * FROM chat_messages WHERE id = ?').bind(result!.id).first();
  
  // 這裡可以加入 WebSocket 廣播邏輯 (使用 Durable Objects 或 Pusher 等)
  
  return c.json({ success: true, data: message }, 201);
});

app.route('/api/messages', messages);
app.route('/api/v1/messages', messages);

// ========== 管理員路由 ==========
const admin = new Hono<{ Bindings: Env; Variables: { user: User } }>();
admin.use('*', authMiddleware);
admin.use('*', async (c, next) => {
  const user = c.get('user');
  if (user.role !== 'admin' && user.role !== 'moderator') {
    return c.json({ success: false, error: 'Forbidden' }, 403);
  }
  await next();
});

// 獲取所有用戶
admin.get('/users', async (c) => {
  const page = parseInt(c.req.query('page') || '1');
  const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200);
  const search = c.req.query('search');
  
  let query = 'SELECT id, email, name, role, credits, created_at FROM users';
  const params = [];
  
  if (search) {
    query += ' WHERE email LIKE ? OR name LIKE ?';
    params.push(`%${search}%`, `%${search}%`);
  }
  
  query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, (page - 1) * limit);
  
  const result = await c.env.DB.prepare(query).bind(...params).all();
  
  return c.json({ success: true, data: result.results });
});

// 更新用戶點數
admin.patch('/users/:id/credits', zValidator('json', z.object({
  credits: z.number().int().min(0),
  reason: z.string().optional(),
})), async (c) => {
  const id = c.req.param('id');
  const { credits, reason } = c.req.valid('json');
  const actor = c.get('user') as any;
  const target = await c.env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(id).first<{ id: number; role: string }>();
  if (!target) return c.json({ success: false, error: 'User not found' }, 404);
  // Moderators must not adjust other admins' credits (IDOR / privilege guard).
  if (target.role === 'admin' && actor.role !== 'admin') {
    return c.json({ success: false, error: 'Forbidden' }, 403);
  }

  await c.env.DB.prepare(
    'UPDATE users SET credits = ?, updated_at = datetime("now") WHERE id = ?'
  ).bind(credits, id).run();
  
  // 記錄管理操作
  await c.env.DB.prepare(
    `INSERT INTO admin_logs (admin_id, action, target_id, details, created_at)
     VALUES (?, ?, ?, ?, datetime("now"))`
  ).bind(c.get('user').id, 'adjust_credits', id, JSON.stringify({ credits, reason })).run();
  
  return c.json({ success: true, message: 'Credits updated' });
});

// 封禁/解封用戶
admin.patch('/users/:id/ban', zValidator('json', z.object({
  banned: z.boolean(),
  reason: z.string().optional(),
})), async (c) => {
  const id = c.req.param('id');
  const { banned, reason } = c.req.valid('json');
  const actor = c.get('user') as any;
  if (Number(id) === actor.id) return c.json({ success: false, error: 'Cannot change your own role' }, 400);
  const target = await c.env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(id).first<{ id: number; role: string }>();
  if (!target) return c.json({ success: false, error: 'User not found' }, 404);
  if (target.role === 'admin' && actor.role !== 'admin') {
    return c.json({ success: false, error: 'Forbidden' }, 403);
  }

  await c.env.DB.prepare(
    'UPDATE users SET role = ?, updated_at = datetime("now") WHERE id = ?'
  ).bind(banned ? 'banned' : 'user', id).run();
  
  await c.env.DB.prepare(
    `INSERT INTO admin_logs (admin_id, action, target_id, details, created_at)
     VALUES (?, ?, ?, ?, datetime("now"))`
  ).bind(c.get('user').id, banned ? 'ban' : 'unban', id, JSON.stringify({ reason })).run();
  
  return c.json({ success: true, message: banned ? 'User banned' : 'User unbanned' });
});

app.route('/api/admin', admin);
app.route('/api/v1/admin', admin);
app.route('/api/v1', chatRoutes);

// ========== 斗內頁 custody 流程（R22）==========
// 觀眾用 ZIXI 帳號 OAuth 登入、餘額查詢與 internal p2p 扣款。
// ★ 必須掛在 registerBasicRoutes **之前**：dashboard-basic 的
//   dash.use('*', authMiddleware) 掛在 /api/v1 前綴下會攔整個子樹，
//   而 Hono 按註冊順序匹配——custody 路由先註冊才不會被 401。
//   （custody 用自己的 donor cookie session，不吃 dashboard 的 JWT。）
// ★ 也必須掛在尾端的 zixi-donations stub 之前（同理：POST 先註冊先贏）。
registerDonateRoutes(app);

// ========== 基本功能（平台連線／聊天室／斗內／指令／抽獎／OBS 疊加層）==========
// 取代原本尾端的 stub；詳見 routes/dashboard-basic.ts。
registerBasicRoutes(app, authMiddleware);

// ========== 錯誤處理 ==========
app.get('/.well-known/services.json', (c) => {
  return c.json({
    version: '1.0',
    services: {
      'zixi-earth': { name: 'zixi-earth', baseUrl: 'https://zixiearth.dpdns.org', health: '/health', capabilities: ['company-management', 'stock-trading', 'mining', 'casino-games', 'wallet'] },
      'groq-router': { name: 'groq-router', baseUrl: 'https://groq.zixilive.dpdns.org', health: '/health', capabilities: ['chat-completion', 'models-list', 'usage-tracking'] },
      'chitai-live-api': { name: 'chitai-live-api', baseUrl: 'https://api.zixilive.dpdns.org', health: '/health', capabilities: ['stream-management', 'chat', 'donations', 'user-management'] },
      'chitai-live-web': { name: 'chitai-live-web', baseUrl: 'https://www.zixilive.dpdns.org', health: '/', capabilities: ['stream-dashboard', 'chat-ui', 'donation-alerts'] },
    },
    shared: { jwt: { issuer: 'zixi-ecosystem', audience: 'zixi-services' } }
  }, 200, { 'Cache-Control': 'public, max-age=300, stale-while-revalidate=600' });
});

app.get('/.well-known/services/health', async (c) => {
  const services: { name: string; url: string | null }[] = [
    { name: 'groq-router', url: 'https://groq.zixilive.dpdns.org/health' },
    { name: 'chitai-live-api', url: null },
  ];
  const results = await Promise.allSettled(services.map(async (svc) => {
    if (!svc.url) return { name: svc.name, healthy: true, status: 200, self: true };
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(svc.url, { method: 'GET', signal: controller.signal, headers: { 'Accept': 'application/json' } });
      clearTimeout(timeout);
      const ok = res.status < 502;
      return { name: svc.name, healthy: ok, status: res.status };
    } catch (e: any) { return { name: svc.name, healthy: false, error: e.message }; }
  }));
  const health = results.map(r => r.status === 'fulfilled' ? r.value : { name: 'unknown', healthy: false });
  const overall = health.filter(h => h.name !== 'zixi-earth').every(h => h.healthy) ? 'healthy' : 'degraded';
  return c.json({ overall, services: health, timestamp: new Date().toISOString() });
});

app.onError((err, c) => {
  // 路由用 HTTPException 表達可預期的錯誤（400/401/404…），照它的狀態碼回。
  if (err instanceof HTTPException) return err.getResponse();
  console.error('API Error:', err);
  return c.json({
    success: false,
    error: 'Internal server error',
    message: c.env.ENVIRONMENT === 'production' ? undefined : err.message,
  }, 500);
});

// ========== Legacy dashboard module stubs (return empty state, not 404) ==========
// These keep the static-export dashboard quiet while the real modules are migrated.
// Real wallet summary (Sidebar member-points ribbon)
for (const base of ['/api/v1/zixi/proxy', '/api/zixi/proxy']) {
  app.post(base, authMiddleware, async (c) => {
    const user = c.get('user') as any;
    const body = await c.req.json().catch(() => ({}));
    if (body?.action === 'wallet-summary') {
      const u = await c.env.DB.prepare('SELECT id, email, name, credits, role FROM users WHERE id = ?').bind(user.id).first();
      return c.json({ success: true, data: { connected: true, balances: { ZXC: u ? Number((u as any).credits || 0) : 0, YJC: 0 }, email: user.email } });
    }
    return c.json({ success: true, data: { connected: false } });
  });
}

// zixi/check-tx + zixi-donations (dashboard pages fetch these; without a
// stub they 404 and spam the console even though the page renders empty).
// ★ zixi-donations 的 POST 已由 donate-custody（registerDonateRoutes，
//   掛在本檔更上方）接走；這裡只剩 GET/其他方法回空列表。
for (const base of ['/api/v1/zixi/check-tx', '/api/zixi/check-tx']) {
  app.post(base, (c) => c.json({ success: true, data: { checked: true, found: 0 } }));
}
for (const base of ['/api/v1/zixi-donations', '/api/zixi-donations']) {
  app.get(base, (c) => c.json({ success: true, data: { donations: [] } }));
  app.get(`${base}/*`, (c) => c.json({ success: true, data: { donations: [] } }));
  app.all(base, (c) => c.json({ success: true, data: { donations: [] } }));
  app.all(`${base}/*`, (c) => c.json({ success: true, data: { donations: [] } }));
}
// features/:key (useFeature in ui.tsx) — settings blob, empty by default.
for (const base of ['/api/v1/features', '/api/features']) {
  app.get(`${base}/*`, (c) => c.json({ success: true, data: { settings: {} } }));
  app.put(`${base}/*`, async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    return c.json({ success: true, data: { settings: body?.settings ?? {} } });
  });
  app.post(`${base}/*`, async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    return c.json({ success: true, data: { settings: body?.settings ?? {} } });
  });
}
// captions/transcribe + captions/segments (subtitles page probe + post).
for (const base of ['/api/v1/captions', '/api/captions']) {
  app.all(base, (c) => c.json({ success: true, data: { configured: false, provider: null, order: [], direct: false, router: false, routerHost: null } }));
  app.all(`${base}/*`, (c) => c.json({ success: true, data: { configured: false, provider: null, order: [], direct: false, router: false, routerHost: null, ok: true } }));
}
// live-viewers, replay-jobs, donation-records — empty lists, not 404.
for (const [base, data] of [
  ['live-viewers', { viewers: null, known: false, connections: [] }],
  ['replay-jobs', { jobs: [] }],
  ['donation-records', { records: [] }],
] as const) {
  for (const b of [`/api/v1/${base}`, `/api/${base}`]) {
    app.all(b, (c) => c.json({ success: true, data }));
    app.all(`${b}/*`, (c) => c.json({ success: true, data }));
  }
}
// rag / knowledge base — shape varies by action/query; empty results.
for (const base of ['/api/v1/rag', '/api/rag']) {
  app.all(base, async (c) => {
    const action = c.req.query('action');
    const body = await c.req.json().catch(() => ({} as any));
    const act = action || body?.action;
    if (act === 'feeds') return c.json({ success: true, data: { ok: true, feeds: [] } });
    if (act === 'episodes') return c.json({ success: true, data: { ok: true, episodes: [] } });
    if (act === 'search') return c.json({ success: true, data: { ok: true, results: [] } });
    if (act === 'ask') return c.json({ success: true, data: { ok: true, answer: '', grounded: false, sources: [] } });
    if (act === 'index') return c.json({ success: true, data: { ok: true, synced: 0, chunks: 0 } });
    if (act === 'podcast-subscribe') return c.json({ success: true, data: { ok: true, feedId: '', added: 0 } });
    if (act === 'podcast-ingest') return c.json({ success: true, data: { ok: true, segments: 0, chunks: 0, durationSec: null } });
    return c.json({ success: true, data: { ok: true, total: 0, byType: [], captionSegments: 0, captionIndexed: 0 } });
  });
}

const stubModules: Record<string, any> = {
  onboard: { completed: false, steps: [] },
  zixi: { wallet: null, transactions: [] },
  'zixi/proxy': null,  // special-cased below
  subtitles: {},
  stats: { sessions: [], total: 0, connections: [] },
  seed: { ok: true, userId: '1' },
  commerce: { products: [], items: [], total: 0 },
  'donation-videos': { items: [], videos: [], total: 0 },
  meetups: { items: [], meetups: [], total: 0 },
  membership: { members: [], items: [], total: 0 },
  'payment-settings': { providers: [], settings: {} },
  leaderboard: { entries: [], items: [], total: 0 },
  eventsub: { events: [], items: [] },
  captions: { items: [], segments: [], total: 0 },
  'features': {},
};
for (const prefix of Object.keys(stubModules)) {
  for (const base of [`/api/v1/${prefix}`, `/api/${prefix}`]) {
    // 讀取（GET/HEAD）回空資料；寫入一律 501，不要回 200 假成功。
    // 原本所有方法都回 {success:true}，UI 因此顯示「已儲存」但什麼都沒存。
    const read = (c: any) => c.json({ success: true, data: stubModules[prefix] });
    const write = (c: any) => c.json({ success: false, supported: false, error: '此功能尚未實作' }, 501);
    app.get(base, read);
    app.get(`${base}/*`, read);
    app.all(base, write);
    app.all(`${base}/*`, write);
  }
}

app.notFound((c) => c.json({ success: false, error: 'Not found' }, 404));

// Register crypto payment routes
// R31：型別層斷言——index 的 Env（擴充版）比 crypto 的 CryptoEnv（auth 精簡版）
// 多了 ZIXI_*/DONOR_* 欄位，結構上相容（runtime 同一個 worker env）；
// 統一 Env 介面是更大的重構，本輪不動行為。
registerCryptoRoutes(app as unknown as Hono<{ Bindings: import('./crypto-payments').CryptoEnv }>);

export default app;

